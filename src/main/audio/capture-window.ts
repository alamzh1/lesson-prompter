import { join } from 'node:path';
import { BrowserWindow, desktopCapturer, ipcMain, session, type IpcMainEvent } from 'electron';
import { captureErrorCode, CaptureChannel, type AudioDevice, type AudioSource, type CaptureCommand, type CaptureReply } from '../../shared/audio';
import { lockDownSession } from '../security';
import { CaptureError, type CaptureBackend } from './audio-service';
import { capturePermissions, loopbackResponse, systemRoute } from './system-route';

const COMMAND_TIMEOUT_MS = 15_000;
// Сессия без «persist:» живёт только в памяти: у окна захвата нет дискового кэша и своего хранилища.
const CAPTURE_PARTITION = 'lp-audio-capture';
// Окно с его процессом занимает десятки мегабайт, а нужно только пока идёт запись. Небольшая задержка: смена источников на ходу не пересоздаёт его.
const IDLE_CLOSE_MS = 2000;

type CommandBody = CaptureCommand extends infer C ? (C extends unknown ? Omit<C, 'id'> : never) : never;

function prepareSession(platform: string): Electron.Session {
  const ses = session.fromPartition(CAPTURE_PARTITION);
  lockDownSession(ses, capturePermissions(platform));
  if (systemRoute(platform) === 'loopback') {
    ses.setDisplayMediaRequestHandler((_request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then(
        (sources) => callback(loopbackResponse(sources)),
        () => callback(null),
      );
    });
  }
  return ses;
}

/** Скрытое окно с AudioWorklet: защищено от захвата, не показывается никогда, создаётся при первой надобности и закрывается, когда больше не нужно. */
export function createCaptureWindow(deps: { platform: string; preloadPath: string; rendererDir: string }): CaptureBackend {
  let win: BrowserWindow | null = null;
  let loaded: Promise<void> | null = null;
  let nextId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let preparedSession: Electron.Session | null = null;
  const pending = new Map<number, { resolve(reply: CaptureReply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  const active = new Set<AudioSource>();
  let onPcm: (source: AudioSource, pcm: Int16Array) => void = () => undefined;
  let onEnded: (source: AudioSource) => void = () => undefined;

  const isSource = (value: unknown): value is AudioSource => value === 'teacher' || value === 'student';
  const fromCapture = (event: IpcMainEvent) => win !== null && !win.isDestroyed() && event.sender === win.webContents;

  const rejectAll = (message: string) => {
    for (const [id, call] of pending) {
      clearTimeout(call.timer);
      pending.delete(id);
      call.reject(new Error(message));
    }
  };

  ipcMain.on(CaptureChannel.reply, (event, reply: CaptureReply) => {
    if (!fromCapture(event)) return;
    const call = pending.get(reply?.id);
    if (!call) return;
    clearTimeout(call.timer);
    pending.delete(reply.id);
    call.resolve(reply);
  });
  ipcMain.on(CaptureChannel.pcm, (event, source: unknown, buffer: unknown) => {
    if (fromCapture(event) && isSource(source) && buffer instanceof ArrayBuffer) onPcm(source, new Int16Array(buffer));
  });
  ipcMain.on(CaptureChannel.ended, (event, source: unknown) => {
    if (fromCapture(event) && isSource(source)) {
      active.delete(source);
      onEnded(source);
      if (active.size === 0) closeWhenIdle();
    }
  });

  const cancelIdleClose = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const destroy = () => {
    cancelIdleClose();
    const old = win;
    win = null;
    loaded = null;
    if (old && !old.isDestroyed()) old.destroy();
  };

  /** Источников нет: окно закрывается, если за это время его снова не попросили. */
  const closeWhenIdle = () => {
    cancelIdleClose();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (active.size === 0 && pending.size === 0) destroy();
    }, IDLE_CLOSE_MS);
  };

  const ensure = async (): Promise<BrowserWindow> => {
    cancelIdleClose();
    if (!win || win.isDestroyed()) {
      const created = new BrowserWindow({
        show: false,
        focusable: false,
        skipTaskbar: true,
        width: 1,
        height: 1,
        frame: false,
        webPreferences: {
          preload: deps.preloadPath,
          session: (preparedSession ??= prepareSession(deps.platform)),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          backgroundThrottling: false,
          autoplayPolicy: 'no-user-gesture-required',
        },
      });
      // Защита — раньше всего, как у остальных окон приложения, даже если окно никогда не покажется.
      created.setContentProtection(true);
      created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      created.webContents.on('will-navigate', (event) => event.preventDefault());
      created.webContents.on('render-process-gone', () => {
        // Окно пересоздаётся: позднее событие прежнего не должно снять новое.
        if (win !== created) return;
        rejectAll('Окно захвата упало');
        const lost = [...active];
        active.clear();
        destroy();
        lost.forEach((source) => onEnded(source));
      });
      win = created;
      loaded = created.loadFile(join(deps.rendererDir, 'capture.html'));
    }
    await loaded;
    return win;
  };

  const send = async (body: CommandBody): Promise<CaptureReply> => {
    const target = await ensure();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Окно захвата не ответило'));
      }, COMMAND_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      target.webContents.send(CaptureChannel.command, { ...body, id });
    });
  };

  const startWith = async (source: AudioSource, kind: 'device' | 'loopback', body: CommandBody): Promise<void> => {
    const fail = (name: string) => new CaptureError(captureErrorCode(source, kind, name));
    let reply: CaptureReply;
    try {
      reply = await send(body);
    } catch (error) {
      console.error('Окно захвата не запустило источник', error);
      closeWhenIdle();
      throw fail('Error');
    }
    if (reply.errorName) {
      closeWhenIdle();
      throw fail(reply.errorName);
    }
    active.add(source);
  };

  return {
    listDevices: async (): Promise<AudioDevice[]> => {
      try {
        return (await send({ type: 'list' })).devices ?? [];
      } finally {
        closeWhenIdle();
      }
    },
    startDevice: (source, deviceId) => startWith(source, 'device', { type: 'start-device', source, ...(deviceId === undefined ? {} : { deviceId }) }),
    startLoopback: (source) => startWith(source, 'loopback', { type: 'start-loopback', source }),
    stop: async () => {
      active.clear();
      if (!win || win.isDestroyed()) return;
      try {
        await send({ type: 'stop' });
      } finally {
        closeWhenIdle();
      }
    },
    onPcm: (cb) => {
      onPcm = cb;
    },
    onEnded: (cb) => {
      onEnded = cb;
    },
    dispose: () => {
      rejectAll('Приложение закрывается');
      active.clear();
      destroy();
    },
  };
}
