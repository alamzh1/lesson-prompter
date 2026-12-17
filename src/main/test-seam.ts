import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, globalShortcut, nativeImage } from 'electron';
import { FRAME_SAMPLES, SAMPLE_RATE, type AudioSource } from '../shared/audio';
import type { AudioDeps, AudioService } from './audio/audio-service';
import { readWav } from './audio/pcm';
import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR } from '../shared/check-colors';
import type { CheckResult, InterviewState, NotesState } from '../shared/ipc';
import type { CostState, SessionState } from '../shared/session';
import type { GigaamSource } from '../shared/gigaam';
import type { SttEvent, SttState } from '../shared/stt';
import type { GigaamEngine } from './stt/gigaam-engine';
import type { InterviewService } from './interview/interview-service';
import type { VoiceEvent } from './audio/audio-service';
import type { SttService } from './stt/stt-service';
import type { TranscriptStore } from './stt/transcript-store';
import type { NotesService } from './notes/notes-service';
import type { ScreenDeps } from './screen-service';
import { captureDisplay, requestScreenPermissionOnce, screenPermission } from './invisibility/capture';
import { toFrameRect, type PixelRect, type Rgb } from './invisibility/analyze';
import { createCheckService, type CheckDeps, type CheckDisplay, type CheckFrame, type CheckService } from './invisibility/check-service';
import type { CostMeter } from './session/cost-meter';
import type { SessionController } from './session/session-controller';
import type { SettingsService } from './settings';
import type { TrayItem } from './tray';
import type { WindowManager } from './window-manager';
import type { Journal } from './journal';
import type { ChatgptAuth } from './chatgpt/auth';
import type { ChatgptAuthView } from '../shared/answer-source';

type LessonChoice = 'save' | 'discard' | 'cancel';

/** Подставной кадр самопроверки в тестах: чёрный, без настоящего захвата экрана. Вердикт — «не удалось проверить». */
let blackFrames = 0;

export function blackFrame(): Promise<CheckFrame> {
  blackFrames++;
  const width = 64;
  const height = 40;
  const bitmap = new Uint8Array(width * height * 4);
  for (let i = 3; i < bitmap.length; i += 4) bitmap[i] = 255;
  return Promise.resolve({ bitmap, width, height, order: 'bgra', toPreview: () => 'data:image/jpeg;base64,' });
}

export type SyntheticFrame = 'black' | 'caught' | 'clean' | 'throw';
/** denied — нет разрешения; failed — захват падает; hung — зависает до предела; synthetic — подставной кадр; real — настоящий захват. */
export type ScreenMode = 'real' | 'denied' | 'failed' | 'hung' | 'synthetic';

export interface TrayItemView { label: string; checked: boolean }

export interface TestSeam {
  toggle(): void;
  toggleClickThrough(): void;
  isVisible(): boolean;
  lifecycle(): string[];
  isControlWindowOpen(): boolean;
  startupCheck(): Promise<CheckResult>;
  runCheck(): Promise<CheckResult>;
  /** Настоящий desktopCapturer мимо проверки разрешения: как вердикт ведёт себя на реальном отказе. */
  runCheckIgnoringPermission(): Promise<CheckResult>;
  /** Сколько раз самопроверка просила кадр у подставного захвата: так видно, что параллельный вызов не запускает вторую проверку. */
  stubCaptureCount(): number;
  /** Включает настоящий захват экрана для тестов самого захвата. По умолчанию в тестах кадр подставной. */
  setRealCapture(on: boolean): void;
  /** Настоящие окна и заливка, подставной кадр. Заодно снимает состояние окон в момент захвата. */
  runSyntheticCheck(kind: SyntheticFrame): Promise<{ result: CheckResult; atCapture: CaptureSnapshot }>;
  measureToggle(): Promise<number>;
  trayItems(): TrayItemView[];
  /** Настоящее меню значка, каким его видит пользователь. */
  trayMenu(): TrayItemView[];
  trayClick(label: string): void;
  /** Повторная регистрация: занятые этим же процессом комбинации — настоящий отказ globalShortcut. */
  registerHotkeysAgain(): void;
  /** То же действие, что выполняет настоящее нажатие комбинации. */
  hotkey(accelerator: string): void;
  hotkeyNames(): string[];
  /** Снимок: настоящий конвейер уменьшения и JPEG на подставном экране, отказ в разрешении или сбой. По умолчанию denied: тест сам настоящий экран не снимет. */
  setScreenMode(mode: ScreenMode): void;
  /** Сколько раз подставной режим просил кадр: ответ без «Снимка к ответу» и запрос без ключа не должны просить. */
  screenCaptureCount(): number;
  isSettingsOpen(): boolean;
  /** Что «выберет» пользователь в следующем диалоге открытия. null — отмена. Настоящий диалог не появляется. */
  setNotesPick(path: string | null): void;
  /** Какую папку «выберет» пользователь в диалоге экспорта. null — отмена. Настоящий диалог не появляется. */
  setExportPick(path: string | null): void;
  /** Комбинацию занимает «другая программа» (в этом же процессе): наша регистрация получит отказ. */
  occupyAccelerator(accelerator: string): boolean;
  releaseAccelerator(accelerator: string): void;
  /** Окно скрывается/показывается мимо наших методов, как это сделала бы система. */
  hideWindowDirectly(): void;
  showWindowDirectly(): void;
  notesState(): NotesState;
  notesExcerpt(limit?: number): string;
  crashRenderer(): void;
  /** Что вернёт система о разрешениях. Настоящих запросов в тестах нет: askMicrophone подменён. */
  setAudioPermissions(p: { microphone: string; screen: string }): void;
  audioAskCount(): number;
  /** Подставной системный звук: образец из e2e/fixtures идёт кадрами в реальном времени. */
  setSystemAudioFile(name: string, intervalMs?: number): void;
  /** 'pass' пропускает всё мимо детектора: так проверяется сам захват. 'burst' — короткая фраза, потом тишина. */
  setAudioVad(mode: 'pass' | 'real' | 'burst'): void;
  sttState(): SttState;
  transcript(): SttEvent[];
  /** Столько секунд тишины разом в буфер расшифровки: переполнение без минутного ожидания. */
  sttPushSilence(source: AudioSource, seconds: number): void;
  sessionState(): SessionState;
  /** Настройка bounds: то, что останется после падения. */
  savedBounds(): PixelRect | undefined;
  /** Финальная реплика тем же путём, что от распознавания: расшифровка, интерфейс, менеджер диалога. */
  injectFinal(event: SttEvent): void;
  /** Переход речь↔тишина тем же путём, что от детектора речи: в менеджер диалога. */
  injectVoice(source: AudioSource, speaking: boolean): void;
  interviewState(): InterviewState;
  /** Что «скопировано» в буфер обмена. Настоящий буфер в тестах не трогается. null — ничего. */
  clipboardText(): string | null;
  cost(): CostState;
  escapeRegistered(): boolean;
  /** То же действие, что выполняет настоящее нажатие глобального Esc. */
  pressGlobalEscape(): void;
  /** Копить ли кадры в памяти для audioRecorded. Нагрузочный прогон выключает: сам шов не должен давать рост памяти. */
  setAudioRecording(on: boolean): void;
  /** Сколько кадров источника прошло, независимо от записи. */
  audioFrameCount(source: AudioSource): number;
  audioRecorded(source: AudioSource): { frames: number; sizes: number[]; firstTs: number; lastTs: number; base64: string };
  /** Сколько раз прочитаны настройки с запуска: settings.get каждый раз идёт в файл. */
  settingsReadCount(): number;
  /** Откуда качать модель GigaAM: только адрес на 127.0.0.1 тестового сервера. */
  setGigaamSource(source: GigaamSource): void;
  gigaamRunning(): boolean;
  gigaamPid(): number | undefined;
  /** Самая долгая задержка цикла событий main за время замера, мс: блокирует ли распознавание хоткеи. */
  mainLagStart(): void;
  mainLagStop(): number;
  /** Что «ответит» пользователь на вопрос при выходе с несохранённым уроком. По умолчанию «Не сохранять»: настоящий диалог в тестах не появляется. */
  setQuitChoice(choice: LessonChoice): void;
  /** Сколько раз при выходе спросили о несохранённом уроке. */
  quitPromptCount(): number;
  /** Куда «сохранит» пользователь отчёт об ошибке. null — отмена (по умолчанию). Настоящий диалог не появляется. */
  setReportPick(path: string | null): void;
  /** Дописать журнал на диск сейчас, не дожидаясь таймера. */
  journalFlush(): Promise<void>;
  lessonUnsaved(): boolean;
  /** Окно получит устаревший ответ «урок сохранён»: так воспроизводится гонка между проверкой и стартом сеанса. */
  setStaleLessonCheck(on: boolean): void;
  /** Вместо системного браузера: адреса, которые main открыл бы (после проверки адреса). Настоящий браузер в тестах не открывается. */
  setBrowserSink(cb: ((url: string) => void) | null): void;
  lastBrowserUrl(): string | null;
  browserUrls(): string[];
  chatgptView(): ChatgptAuthView;
}

export interface CaptureSnapshot {
  fill: boolean;
  controlOpen: boolean;
  controlBounds: PixelRect | null;
}

// Около секунды речи.
/** Основное окно: index.html без hash (у настроек hash есть, у окна захвата другой файл). */
const overlayWindow = () => BrowserWindow.getAllWindows().find((w) => /index\.html$/.test(w.webContents.getURL()));

const BURST_FRAMES = 30;

function paintFrame(display: CheckDisplay, paints: { rect: PixelRect; color: Rgb }[]): CheckFrame {
  const scale = display.scaleFactor ?? 1;
  const width = Math.round(display.bounds.width * scale);
  const height = Math.round(display.bounds.height * scale);
  const bitmap = new Uint8Array(width * height * 4);
  for (let i = 3; i < bitmap.length; i += 4) bitmap[i] = 255;
  for (const { rect, color } of paints) {
    const r = toFrameRect(rect, display.bounds, width, height);
    for (let y = Math.max(0, r.y); y < Math.min(height, r.y + r.height); y++) {
      for (let x = Math.max(0, r.x); x < Math.min(width, r.x + r.width); x++) {
        const i = (y * width + x) * 4;
        bitmap[i] = color.b;
        bitmap[i + 1] = color.g;
        bitmap[i + 2] = color.r;
      }
    }
  }
  const image = nativeImage.createFromBitmap(Buffer.from(bitmap), { width, height });
  return {
    bitmap,
    width,
    height,
    order: 'bgra',
    toPreview: () => `data:image/jpeg;base64,${image.resize({ width: 320 }).toJPEG(60).toString('base64')}`,
  };
}

/** Только при LP_E2E=1. В обычном запуске этого объекта нет. */
export function installTestSeam(ctx: {
  windows: WindowManager;
  check: CheckService;
  checkDeps: CheckDeps;
  startupCheck: Promise<CheckResult>;
  registerHotkeys(): void;
  trayItems(): TrayItem[];
  trayMenu(): TrayItemView[];
  hotkeys: Record<string, () => void>;
  screenDeps: ScreenDeps;
  notes: NotesService;
  notesPicker: { pick(): Promise<string | null> };
  exportPicker: { pick(): Promise<string | null> };
  audio: AudioService;
  audioDeps: AudioDeps;
  stt: SttService;
  transcript: TranscriptStore;
  session: SessionController;
  meter: CostMeter;
  settings: SettingsService;
  injectFinal(event: SttEvent): void;
  injectVoice(event: VoiceEvent): void;
  interview: InterviewService;
  clipboardSink: { write(text: string): void };
  closeAnswer(): void;
  gigaamEngine: GigaamEngine;
  setGigaamSource(source: GigaamSource): void;
  quitPrompt: { ask(): Promise<LessonChoice>; exportFailed(error: 'empty' | 'write-failed'): Promise<void> };
  reportPicker: { pick(name: string): Promise<string | null> };
  journal: Journal;
  lessonUnsaved(): boolean;
  lessonCheck: { unsaved(): boolean };
  browser: { open(url: string): Promise<void> };
  chatgptAuth: ChatgptAuth;
}): TestSeam {
  const { exportPicker, session, meter, settings, injectFinal, closeAnswer, windows, check, checkDeps, startupCheck, registerHotkeys, trayItems, hotkeys, screenDeps, notes, notesPicker, audio, audioDeps, stt, transcript } = ctx;
  const realCreateVad = audioDeps.createVad;
  // Настоящие системные диалоги в тестах не появляются: выход — «Не сохранять», отчёт — отмена, пока тест не скажет иначе.
  let quitChoice: LessonChoice = 'discard';
  let quitPrompts = 0;
  ctx.quitPrompt.ask = () => {
    quitPrompts++;
    return Promise.resolve(quitChoice);
  };
  ctx.quitPrompt.exportFailed = () => Promise.resolve();
  ctx.reportPicker.pick = () => Promise.resolve(null);
  let clipboardText: string | null = null;
  ctx.clipboardSink.write = (text) => {
    clipboardText = text;
  };
  // Системный браузер в тестах не открывается никогда: адрес только запоминается.
  const browserUrls: string[] = [];
  let browserSink: ((url: string) => void) | null = null;
  ctx.browser.open = async (url) => {
    browserUrls.push(url);
    browserSink?.(url);
  };
  let settingsReads = 0;
  const readSettings = settings.get;
  settings.get = () => {
    settingsReads++;
    return readSettings();
  };
  let audioAsks = 0;
  const recorded: Record<AudioSource, { frames: Int16Array[]; firstTs: number; lastTs: number }> = {
    teacher: { frames: [], firstTs: 0, lastTs: 0 },
    student: { frames: [], firstTs: 0, lastTs: 0 },
  };
  let recording = true;
  const counts: Record<AudioSource, number> = { teacher: 0, student: 0 };
  audio.onFrame(({ source, pcm, ts }) => {
    counts[source]++;
    if (!recording) return;
    const r = recorded[source];
    if (r.frames.length === 0) r.firstTs = ts;
    r.lastTs = ts;
    r.frames.push(pcm);
  });
  // Страховка: тест без подставного устройства не может открыть настоящий микрофон или вызвать системное окно.
  audioDeps.askMicrophone = async () => {
    audioAsks++;
    return false;
  };
  audioDeps.permission = (kind) => (kind === 'microphone' ? 'denied' : 'not-determined');
  if (!app.commandLine.hasSwitch('use-fake-device-for-media-stream')) audioDeps.capture.listDevices = async () => [];
  const realScreen = { ...screenDeps };
  let screenCaptures = 0;
  // «Снимок к ответу» включает тест: без этой строки такой тест снимал бы настоящий экран.
  screenDeps.permission = () => 'denied';
  let lagTimer: ReturnType<typeof setInterval> | null = null;
  let lagMax = 0;
  const seam: TestSeam = {
    toggle: () => windows.toggle(),
    toggleClickThrough: () => windows.toggleClickThrough(),
    isVisible: () => windows.isVisible(),
    lifecycle: () => [...windows.lifecycle],
    isControlWindowOpen: () => windows.isControlWindowOpen(),
    startupCheck: () => startupCheck,
    runCheck: () => check.run(),
    runCheckIgnoringPermission: () => createCheckService({ ...checkDeps, permission: () => 'granted', requestPermission: undefined, capture: captureDisplay }).run(),
    stubCaptureCount: () => blackFrames,
    setRealCapture: (on) => {
      if (on) Object.assign(checkDeps, { permission: screenPermission, requestPermission: requestScreenPermissionOnce, capture: captureDisplay });
      else Object.assign(checkDeps, { permission: () => 'granted', requestPermission: undefined, capture: blackFrame });
    },
    runSyntheticCheck: async (kind) => {
      let atCapture: CaptureSnapshot = { fill: false, controlOpen: false, controlBounds: null };
      const capture = async (display: CheckDisplay): Promise<CheckFrame> => {
        const controlBounds = windows.controlBounds();
        atCapture = { fill: windows.getState().checkFill, controlOpen: windows.isControlWindowOpen(), controlBounds };
        if (kind === 'throw') throw new Error('подставной сбой захвата');
        const paints: { rect: PixelRect; color: Rgb }[] = [];
        if (kind !== 'black' && controlBounds) paints.push({ rect: controlBounds, color: CHECK_CONTROL_COLOR });
        if (kind === 'caught') paints.push({ rect: windows.getBounds(), color: CHECK_FILL_COLOR });
        return paintFrame(display, paints);
      };
      const result = await createCheckService({ ...checkDeps, permission: () => 'granted', requestPermission: undefined, capture }).run();
      return { result, atCapture };
    },
    measureToggle: async () => {
      const started = performance.now();
      const before = windows.isVisible();
      windows.toggle();
      while (windows.isVisible() === before) await new Promise((resolve) => setImmediate(resolve));
      return performance.now() - started;
    },
    trayMenu: () => ctx.trayMenu(),
    trayItems: () => trayItems().filter((i) => i.type !== 'separator').map((i) => ({ label: i.label, checked: i.checked ?? false })),
    trayClick: (label) => trayItems().find((i) => i.label === label)?.click?.(),
    registerHotkeysAgain: () => registerHotkeys(),
    hotkey: (accelerator) => hotkeys[accelerator]?.(),
    hotkeyNames: () => Object.keys(hotkeys),
    setScreenMode: (mode) => {
      if (mode === 'real') Object.assign(screenDeps, realScreen);
      else if (mode === 'denied') screenDeps.permission = () => 'denied';
      else if (mode === 'failed') {
        screenDeps.permission = () => 'granted';
        screenDeps.getSources = async () => {
          screenCaptures++;
          throw new Error('подставной сбой захвата');
        };
      } else if (mode === 'hung') {
        screenDeps.permission = () => 'granted';
        screenDeps.getSources = () => new Promise(() => undefined);
      } else {
        screenDeps.permission = () => 'granted';
        screenDeps.getSources = async () => {
          screenCaptures++;
          const width = 3200;
          const height = 2000;
          const bitmap = Buffer.alloc(width * height * 4, 0x80);
          return [{ display_id: String(screenDeps.primaryDisplay().id), thumbnail: nativeImage.createFromBitmap(bitmap, { width, height }) }];
        };
      }
    },
    screenCaptureCount: () => screenCaptures,
    isSettingsOpen: () => windows.isSettingsOpen(),
    setNotesPick: (path) => {
      notesPicker.pick = () => Promise.resolve(path);
    },
    setExportPick: (path) => {
      exportPicker.pick = () => Promise.resolve(path);
    },
    occupyAccelerator: (accelerator) => globalShortcut.register(accelerator, () => undefined),
    releaseAccelerator: (accelerator) => globalShortcut.unregister(accelerator),
    hideWindowDirectly: () => overlayWindow()?.hide(),
    showWindowDirectly: () => overlayWindow()?.showInactive(),
    notesState: () => notes.state(),
    notesExcerpt: (limit) => notes.excerpt(limit === undefined ? {} : { limit }),
    crashRenderer: () => windows.crashRenderer(),
    setAudioPermissions: ({ microphone, screen }) => {
      audioDeps.permission = (kind) => (kind === 'microphone' ? microphone : screen);
    },
    audioAskCount: () => audioAsks,
    setSystemAudioFile: (name, intervalMs = 32) => {
      const { pcm } = readWav(readFileSync(join(app.getAppPath(), 'e2e', 'fixtures', name)));
      const FRAME = 512;
      let timer: ReturnType<typeof setInterval> | null = null;
      audioDeps.systemAudio = () => ({
        start: async (onPcm) => {
          let at = 0;
          timer = setInterval(() => {
            onPcm(pcm.slice(at, at + FRAME));
            at = at + FRAME >= pcm.length ? 0 : at + FRAME;
          }, intervalMs);
        },
        stop: () => {
          if (timer) clearInterval(timer);
        },
      });
    },
    setAudioVad: (mode) => {
      if (mode === 'real') audioDeps.createVad = realCreateVad;
      else if (mode === 'pass') audioDeps.createVad = async () => ({ process: async () => true, reset: () => undefined });
      else {
        audioDeps.createVad = async () => {
          let frames = 0;
          return { process: async () => ++frames <= BURST_FRAMES, reset: () => undefined };
        };
      }
    },
    sttState: () => stt.state(),
    transcript: () => transcript.all(),
    sttPushSilence: (source, seconds) => {
      const frames = Math.ceil((seconds * SAMPLE_RATE) / FRAME_SAMPLES);
      for (let i = 0; i < frames; i++) stt.push(source, { pcm: new Int16Array(FRAME_SAMPLES), ts: Date.now() });
    },
    sessionState: () => session.state(),
    savedBounds: () => settings.get().bounds,
    injectFinal: (event) => injectFinal(event),
    injectVoice: (source, speaking) => ctx.injectVoice({ source, speaking, ts: Date.now() }),
    interviewState: () => ctx.interview.state(),
    clipboardText: () => clipboardText,
    cost: () => meter.state(),
    escapeRegistered: () => globalShortcut.isRegistered('Escape'),
    pressGlobalEscape: () => closeAnswer(),
    setAudioRecording: (on) => {
      recording = on;
    },
    audioFrameCount: (source) => counts[source],
    audioRecorded: (source) => {
      const r = recorded[source];
      const bytes = Buffer.concat(r.frames.map((f) => Buffer.from(f.buffer, f.byteOffset, f.byteLength)));
      return { frames: r.frames.length, sizes: [...new Set(r.frames.map((f) => f.length))], firstTs: r.firstTs, lastTs: r.lastTs, base64: bytes.toString('base64') };
    },
    settingsReadCount: () => settingsReads,
    setGigaamSource: (source) => ctx.setGigaamSource(source),
    gigaamRunning: () => ctx.gigaamEngine.running(),
    gigaamPid: () => ctx.gigaamEngine.pid(),
    mainLagStart: () => {
      lagMax = 0;
      let last = performance.now();
      lagTimer = setInterval(() => {
        const at = performance.now();
        lagMax = Math.max(lagMax, at - last - 5);
        last = at;
      }, 5);
    },
    mainLagStop: () => {
      if (lagTimer) clearInterval(lagTimer);
      lagTimer = null;
      return Math.round(lagMax);
    },
    setQuitChoice: (choice) => {
      quitChoice = choice;
    },
    quitPromptCount: () => quitPrompts,
    setReportPick: (path) => {
      ctx.reportPicker.pick = () => Promise.resolve(path);
    },
    journalFlush: () => ctx.journal.flush(),
    lessonUnsaved: () => ctx.lessonUnsaved(),
    setStaleLessonCheck: (on) => {
      ctx.lessonCheck.unsaved = on ? () => false : () => ctx.lessonUnsaved();
    },
    setBrowserSink: (cb) => {
      browserSink = cb;
    },
    lastBrowserUrl: () => browserUrls.at(-1) ?? null,
    browserUrls: () => [...browserUrls],
    chatgptView: () => ctx.chatgptAuth.view(),
  };
  (globalThis as { __lpTest?: TestSeam }).__lpTest = seam;
  return seam;
}
