import { FRAME_SAMPLES, type AudioDevice, type AudioErrorCode, type AudioLevel, type AudioPhase, type AudioSource, type AudioSourceState, type AudioStartOptions, type AudioState } from '../../shared/audio';
import { createGainControl, type GainControl } from './gain';
import { createFrameAssembler, levelFromPcm } from './pcm';
import { micPlan, systemRoute } from './system-route';
import type { Vad } from './vad';

export interface AudioFrame { source: AudioSource; pcm: Int16Array; ts: number }
/** Переход речь↔тишина по гистерезису детектора; ts — часы main в момент перехода. */
export interface VoiceEvent { source: AudioSource; speaking: boolean; ts: number }
export class CaptureError extends Error {
  constructor(readonly code: AudioErrorCode) {
    super(code);
  }
}
export interface CaptureBackend {
  listDevices(): Promise<AudioDevice[]>;
  startDevice(source: AudioSource, deviceId?: string): Promise<void>;
  startLoopback(source: AudioSource): Promise<void>;
  stop(): Promise<void>;
  onPcm(cb: (source: AudioSource, pcm: Int16Array) => void): void;
  onEnded(cb: (source: AudioSource) => void): void;
  dispose(): void;
}
export interface SystemAudioSource {
  start(onPcm: (pcm: Int16Array) => void, onError: (code: AudioErrorCode) => void): Promise<void>;
  stop(): void;
}
export interface AudioDeps {
  platform: string;
  capture: CaptureBackend;
  systemAudio(): SystemAudioSource | null;
  permission(kind: 'microphone' | 'screen'): string;
  askMicrophone(): Promise<boolean>;
  createVad(): Promise<Vad>;
  /** Выравнивание громкости перед детектором, своё на источник. null — звук идёт как есть. */
  createGain?(): GainControl | null;
  now?(): number;
}
export interface AudioService {
  listDevices(): Promise<AudioDevice[]>;
  start(options: AudioStartOptions): Promise<void>;
  stop(): Promise<void>;
  state(): AudioState;
  setReconnecting(on: boolean): void;
  onFrame(cb: (frame: AudioFrame) => void): () => void;
  onLevel(cb: (level: AudioLevel) => void): () => void;
  /** Только смены речь↔тишина; при остановке или падении источника посреди речи — speaking:false. */
  onVoice(cb: (e: VoiceEvent) => void): () => void;
  onState(cb: (state: AudioState) => void): () => void;
  dispose(): void;
}
// Уровень для индикатора: около 10 раз в секунду, чаще глаз не заметит, а IPC лишний раз не нагружается.
const LEVEL_EVERY_FRAMES = 3;
// 96 мс перед началом речи: детектор срабатывает с опозданием, а первый слог нужен распознаванию.
const PREROLL_FRAMES = 3;
const SOURCES: AudioSource[] = ['teacher', 'student'];

interface Pipeline {
  push(pcm: Int16Array): void;
}

export function createAudioService(deps: AudioDeps): AudioService {
  const { capture, platform } = deps;
  const now = deps.now ?? (() => Date.now());
  const frameListeners = new Set<(frame: AudioFrame) => void>();
  const levelListeners = new Set<(level: AudioLevel) => void>();
  const stateListeners = new Set<(state: AudioState) => void>();
  const voiceListeners = new Set<(e: VoiceEvent) => void>();
  const speaking: Record<AudioSource, boolean> = { teacher: false, student: false };
  const sources: Record<AudioSource, AudioSourceState> = { teacher: { status: 'off' }, student: { status: 'off' } };
  const vads = new Map<AudioSource, Vad>();
  let pipelines = new Map<AudioSource, Pipeline>();
  let reconnecting = false;
  let activeSystem: SystemAudioSource | null = null;
  let operations: Promise<unknown> = Promise.resolve();

  const phase = (): AudioPhase => {
    const statuses = SOURCES.map((source) => sources[source].status);
    if (statuses.includes('starting')) return 'starting';
    if (statuses.includes('listening')) return reconnecting ? 'reconnecting' : 'listening';
    return statuses.includes('error') ? 'error' : 'off';
  };
  const state = (): AudioState => ({ phase: phase(), teacher: { ...sources.teacher }, student: { ...sources.student } });
  const notifyState = () => stateListeners.forEach((listener) => listener(state()));
  const setSource = (source: AudioSource, next: AudioSourceState) => {
    sources[source] = next;
    notifyState();
  };
  const sendLevel = (source: AudioSource, level: number) => levelListeners.forEach((listener) => listener({ source, level }));
  const setSpeaking = (source: AudioSource, on: boolean) => {
    if (speaking[source] === on) return;
    speaking[source] = on;
    const event: VoiceEvent = { source, speaking: on, ts: now() };
    voiceListeners.forEach((listener) => listener(event));
  };

  /** Источник упал во время работы: остальной конвейер продолжает идти. */
  const failSource = (source: AudioSource, error: AudioErrorCode) => {
    if (sources[source].status === 'off') return;
    pipelines.delete(source);
    // Менеджер диалога ждёт конца речи: без него реплика упавшего источника висела бы открытой.
    setSpeaking(source, false);
    setSource(source, { status: 'error', error });
    sendLevel(source, 0);
  };

  const createPipeline = (source: AudioSource, vad: Vad): Pipeline => {
    let queue: Promise<void> = Promise.resolve();
    let framesSinceLevel = 0;
    let preroll: Int16Array[] = [];
    const gain = deps.createGain ? deps.createGain() : createGainControl();
    const emit = (pcm: Int16Array) => frameListeners.forEach((listener) => listener({ source, pcm, ts: now() }));
    const self: Pipeline = {
      push: createFrameAssembler(FRAME_SAMPLES, (raw) => {
        framesSinceLevel++;
        if (framesSinceLevel >= LEVEL_EVERY_FRAMES) {
          framesSinceLevel = 0;
          // Индикатор и проверка звука показывают настоящий уровень: тихий микрофон должен быть виден тихим.
          sendLevel(source, levelFromPcm(raw));
        }
        const frame = gain ? gain.process(raw) : raw;
        // Детектор хранит состояние, поэтому кадры идут через него строго по одному.
        queue = queue.then(async () => {
          let speech: boolean;
          try {
            speech = await vad.process(frame);
          } catch (error) {
            console.error('Детектор речи не смог обработать кадр', error);
            if (pipelines.get(source) === self) failSource(source, 'vad-failed');
            return;
          }
          if (pipelines.get(source) !== self) return;
          setSpeaking(source, speech);
          if (!speech) {
            preroll.push(frame);
            if (preroll.length > PREROLL_FRAMES) preroll.shift();
            return;
          }
          preroll.forEach(emit);
          preroll = [];
          emit(frame);
        });
      }),
    };
    return self;
  };

  const startTeacher = async (micId: string | undefined): Promise<void> => {
    const plan = micPlan(platform, deps.permission('microphone'));
    if (plan === 'denied' || (plan === 'ask' && !(await deps.askMicrophone()))) {
      failSource('teacher', 'mic-denied');
      return;
    }
    await capture.startDevice('teacher', micId);
    setSource('teacher', { status: 'listening' });
  };

  const startStudent = async (options: AudioStartOptions): Promise<void> => {
    if (options.systemDeviceId !== undefined) await capture.startDevice('student', options.systemDeviceId);
    else {
      const route = systemRoute(platform);
      if (route === 'unsupported') return failSource('student', 'system-unavailable');
      if (route === 'loopback') await capture.startLoopback('student');
      else {
        // Без разрешения ScreenCaptureKit сам вызвал бы системное окно: только подсказка и честное состояние.
        if (deps.permission('screen') !== 'granted') return failSource('student', 'screen-denied');
        const native = deps.systemAudio();
        if (!native) return failSource('student', 'system-unavailable');
        activeSystem = native;
        await native.start(
          (pcm) => pipelines.get('student')?.push(pcm),
          (code) => failSource('student', code),
        );
      }
    }
    setSource('student', { status: 'listening' });
  };

  const guarded = async (source: AudioSource, fallback: AudioErrorCode, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (!(error instanceof CaptureError)) console.error('Источник звука не запустился', error);
      failSource(source, error instanceof CaptureError ? error.code : fallback);
    }
  };

  const loadVad = async (source: AudioSource): Promise<Vad> => {
    const ready = vads.get(source);
    if (ready) return ready;
    const vad = await deps.createVad();
    vads.set(source, vad);
    return vad;
  };

  const stopNow = async (): Promise<void> => {
    pipelines = new Map();
    SOURCES.forEach((source) => setSpeaking(source, false));
    activeSystem?.stop();
    activeSystem = null;
    await capture.stop().catch((error: unknown) => console.error('Окно захвата не остановилось', error));
    vads.forEach((vad) => vad.reset());
    for (const source of SOURCES) {
      if (sources[source].status !== 'off') sendLevel(source, 0);
      sources[source] = { status: 'off' };
    }
    notifyState();
  };

  const startNow = async (options: AudioStartOptions): Promise<void> => {
    await stopNow();
    const wanted: AudioSource[] = options.system ? ['teacher', 'student'] : ['teacher'];
    wanted.forEach((source) => {
      sources[source] = { status: 'starting' };
    });
    notifyState();
    try {
      const next = new Map<AudioSource, Pipeline>();
      for (const source of wanted) next.set(source, createPipeline(source, await loadVad(source)));
      pipelines = next;
    } catch (error) {
      console.error('Детектор речи не загрузился', error);
      wanted.forEach((source) => failSource(source, 'vad-failed'));
      return;
    }
    await Promise.all([
      guarded('teacher', 'mic-failed', () => startTeacher(options.micId)),
      options.system ? guarded('student', 'system-failed', () => startStudent(options)) : Promise.resolve(),
    ]);
  };

  /** Запуск и остановка не пересекаются: иначе можно получить два захвата одного устройства. */
  const serial = (run: () => Promise<void>): Promise<void> => {
    const result = operations.then(run, run);
    operations = result.catch(() => undefined);
    return result;
  };

  capture.onPcm((source, pcm) => pipelines.get(source)?.push(pcm));
  capture.onEnded((source) => {
    if (pipelines.has(source)) failSource(source, source === 'teacher' ? 'mic-lost' : 'system-failed');
  });

  const subscribe = <T>(listeners: Set<T>, cb: T) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };

  return {
    listDevices: () => capture.listDevices(),
    start: (options) => serial(() => startNow(options)),
    stop: () => serial(stopNow),
    state,
    setReconnecting: (on) => {
      reconnecting = on;
      notifyState();
    },
    onFrame: (cb) => subscribe(frameListeners, cb),
    onLevel: (cb) => subscribe(levelListeners, cb),
    onVoice: (cb) => subscribe(voiceListeners, cb),
    onState: (cb) => subscribe(stateListeners, cb),
    dispose: () => {
      pipelines = new Map();
      activeSystem?.stop();
      activeSystem = null;
      capture.dispose();
    },
  };
}
