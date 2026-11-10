import { describe, expect, it, vi } from 'vitest';
import { FRAME_SAMPLES, type AudioErrorCode, type AudioLevel, type AudioSource, type AudioState } from '../../shared/audio';
import { levelFromPcm } from './pcm';
import { CaptureError, createAudioService, type AudioDeps, type AudioFrame, type CaptureBackend, type SystemAudioSource, type VoiceEvent } from './audio-service';

const loud = (n = FRAME_SAMPLES) => new Int16Array(n).fill(8000);
const quiet = (n = FRAME_SAMPLES) => new Int16Array(n);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeCapture() {
  let pcm: (s: AudioSource, f: Int16Array) => void = () => undefined;
  let ended: (s: AudioSource) => void = () => undefined;
  const backend = {
    listDevices: vi.fn(async () => [{ id: 'a', label: 'Встроенный' }]),
    startDevice: vi.fn(async (_s: AudioSource, _id?: string) => undefined),
    startLoopback: vi.fn(async (_s: AudioSource) => undefined),
    stop: vi.fn(async () => undefined),
    onPcm: (cb: typeof pcm) => {
      pcm = cb;
    },
    onEnded: (cb: typeof ended) => {
      ended = cb;
    },
    dispose: vi.fn(),
  } satisfies CaptureBackend;
  return { backend, push: (s: AudioSource, f: Int16Array) => pcm(s, f), end: (s: AudioSource) => ended(s) };
}

function fakeSystem() {
  let onPcm: (f: Int16Array) => void = () => undefined;
  let onError: (c: AudioErrorCode) => void = () => undefined;
  const source = {
    start: vi.fn(async (p: typeof onPcm, e: typeof onError) => {
      onPcm = p;
      onError = e;
    }),
    stop: vi.fn(),
  } satisfies SystemAudioSource;
  return { source, push: (f: Int16Array) => onPcm(f), fail: (c: AudioErrorCode) => onError(c) };
}

/** Подставной детектор: речь — всё, что не тишина. Настоящий Silero проверяется на образцах в vad.test.ts. */
const fakeVad = async () => ({ process: async (pcm: Int16Array) => pcm.some((v) => v !== 0), reset: vi.fn() });

function setup(over: Partial<AudioDeps> = {}) {
  const capture = fakeCapture();
  const system = fakeSystem();
  const ask = vi.fn(async () => true);
  const deps: AudioDeps = {
    platform: 'darwin',
    capture: capture.backend,
    systemAudio: () => system.source,
    permission: () => 'granted',
    askMicrophone: ask,
    createVad: fakeVad,
    // Выравнивание громкости проверяет свой тест ниже и gain.test.ts: здесь важны сами кадры.
    createGain: () => null,
    ...over,
  };
  const service = createAudioService(deps);
  const frames: AudioFrame[] = [];
  const levels: AudioLevel[] = [];
  const states: AudioState[] = [];
  service.onFrame((f) => frames.push(f));
  service.onLevel((l) => levels.push(l));
  service.onState((s) => states.push(s));
  return { service, capture, system, ask, frames, levels, states };
}

describe('AudioService: источники', () => {
  it('два источника разом: у каждого кадра своя метка, 512 отсчётов', async () => {
    const t = setup();
    await t.service.start({ micId: 'a', system: true });
    expect(t.capture.backend.startDevice).toHaveBeenCalledWith('teacher', 'a');
    expect(t.system.source.start).toHaveBeenCalled();
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'listening' } });
    t.capture.push('teacher', loud());
    // Система отдаёт куски другой длины: кадр всё равно ровно 512.
    t.system.push(loud(300));
    t.system.push(loud(300));
    await tick();
    expect(t.frames.map((f) => [f.source, f.pcm.length])).toEqual([
      ['teacher', FRAME_SAMPLES],
      ['student', FRAME_SAMPLES],
    ]);
  });

  it('системный звук выключен: работает только микрофон, системный источник не трогается', async () => {
    const t = setup();
    await t.service.start({ system: false });
    expect(t.system.source.start).not.toHaveBeenCalled();
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'off' } });
  });

  it('запасной путь: устройство вместо системного захвата, разрешение на запись экрана не нужно', async () => {
    const t = setup({ permission: (k) => (k === 'screen' ? 'denied' : 'granted') });
    await t.service.start({ system: true, systemDeviceId: 'blackhole' });
    expect(t.capture.backend.startDevice).toHaveBeenCalledWith('student', 'blackhole');
    expect(t.system.source.start).not.toHaveBeenCalled();
    expect(t.service.state().student.status).toBe('listening');
  });

  it('Windows: системный звук идёт через loopback окна захвата, нативный модуль не нужен', async () => {
    const t = setup({ platform: 'win32', systemAudio: () => null });
    await t.service.start({ system: true });
    expect(t.capture.backend.startLoopback).toHaveBeenCalledWith('student');
    expect(t.service.state().student.status).toBe('listening');
  });

  it('список устройств отдаёт окно захвата', async () => {
    expect(await setup().service.listDevices()).toEqual([{ id: 'a', label: 'Встроенный' }]);
  });
});

describe('AudioService: тишина и уровень', () => {
  it('тишина не выходит кадрами, но уровень идёт', async () => {
    const t = setup();
    await t.service.start({ system: false });
    for (let i = 0; i < 6; i++) t.capture.push('teacher', quiet());
    await tick();
    expect(t.frames).toEqual([]);
    expect(t.levels.length).toBeGreaterThan(0);
    expect(t.levels.every((l) => l.source === 'teacher' && l.level === 0)).toBe(true);
  });

  it('начало фразы не теряется: кадры перед речью выходят вместе с ней и по порядку', async () => {
    const t = setup();
    await t.service.start({ system: false });
    for (let i = 0; i < 10; i++) t.capture.push('teacher', quiet());
    t.capture.push('teacher', loud());
    await tick();
    expect(t.frames.length).toBe(4);
    expect(t.frames.map((f) => f.pcm[0])).toEqual([0, 0, 0, 8000]);
  });

  it('уровень не чаще раза в 3 кадра на источник и в пределах 0–1', async () => {
    const t = setup();
    await t.service.start({ system: false });
    for (let i = 0; i < 9; i++) t.capture.push('teacher', loud());
    await tick();
    expect(t.levels.length).toBe(3);
    for (const { level } of t.levels) {
      expect(level).toBeGreaterThan(0);
      expect(level).toBeLessThanOrEqual(1);
    }
  });

  it('после stop кадры не выходят, уровень обнулён, детектор сброшен', async () => {
    const reset = vi.fn();
    const t = setup({ createVad: async () => ({ process: async () => true, reset }) });
    await t.service.start({ system: true });
    await t.service.stop();
    t.capture.push('teacher', loud());
    await tick();
    expect(t.frames).toEqual([]);
    expect(t.levels.at(-1)?.level).toBe(0);
    expect(reset).toHaveBeenCalled();
    expect(t.capture.backend.stop).toHaveBeenCalled();
    expect(t.system.source.stop).toHaveBeenCalled();
    expect(t.service.state().phase).toBe('off');
  });

  it('детектор не загрузился: понятная ошибка, звук никуда не идёт', async () => {
    const t = setup({ createVad: () => Promise.reject(new Error('нет модели')) });
    await t.service.start({ system: true });
    expect(t.service.state()).toMatchObject({ phase: 'error', teacher: { error: 'vad-failed' }, student: { error: 'vad-failed' } });
    expect(t.capture.backend.startDevice).not.toHaveBeenCalled();
    expect(t.system.source.start).not.toHaveBeenCalled();
  });
});

describe('AudioService: разрешения и отказы', () => {
  it('микрофон запрещён: устройство не открывается, код ошибки; системный звук работает', async () => {
    const t = setup({ permission: (k) => (k === 'microphone' ? 'denied' : 'granted') });
    await t.service.start({ system: true });
    expect(t.capture.backend.startDevice).not.toHaveBeenCalled();
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'error', error: 'mic-denied' }, student: { status: 'listening' } });
  });

  it('macOS: микрофон не спрашивали — запрос только по start; отказ — mic-denied', async () => {
    const ask = vi.fn(async () => false);
    const t = setup({ permission: (k) => (k === 'microphone' ? 'not-determined' : 'granted'), askMicrophone: ask });
    expect(ask).not.toHaveBeenCalled();
    await t.service.start({ system: false });
    expect(ask).toHaveBeenCalledOnce();
    expect(t.capture.backend.startDevice).not.toHaveBeenCalled();
    expect(t.service.state()).toMatchObject({ phase: 'error', teacher: { error: 'mic-denied' } });
  });

  it('нет «Записи экрана»: системный захват не запускается (он вызвал бы системное окно), микрофон работает', async () => {
    const t = setup({ permission: (k) => (k === 'screen' ? 'not-determined' : 'granted') });
    await t.service.start({ system: true });
    expect(t.system.source.start).not.toHaveBeenCalled();
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'error', error: 'screen-denied' } });
  });

  it('нативного модуля нет: честное состояние, микрофон работает', async () => {
    const t = setup({ systemAudio: () => null });
    await t.service.start({ system: true });
    expect(t.service.state()).toMatchObject({ phase: 'listening', student: { status: 'error', error: 'system-unavailable' } });
  });

  it('выбранного микрофона нет: сообщение, не падает', async () => {
    const t = setup();
    t.capture.backend.startDevice.mockRejectedValueOnce(new CaptureError('mic-missing'));
    await t.service.start({ micId: 'пропал', system: false });
    expect(t.service.state()).toMatchObject({ phase: 'error', teacher: { status: 'error', error: 'mic-missing' } });
  });

  it('микрофон пропал во время записи: сообщение, системный звук продолжает идти', async () => {
    const t = setup();
    await t.service.start({ system: true });
    t.capture.end('teacher');
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'error', error: 'mic-lost' }, student: { status: 'listening' } });
    t.system.push(loud());
    await tick();
    expect(t.frames.map((f) => f.source)).toEqual(['student']);
  });

  it('системный захват оборвался: код ошибки, микрофон продолжает идти', async () => {
    const t = setup();
    await t.service.start({ system: true });
    t.system.fail('system-failed');
    expect(t.service.state()).toMatchObject({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'error', error: 'system-failed' } });
  });

  it('системный запуск отказал кодом: состояние с этим кодом', async () => {
    const t = setup();
    t.system.source.start.mockRejectedValueOnce(new CaptureError('screen-denied'));
    await t.service.start({ system: true });
    expect(t.service.state().student).toEqual({ status: 'error', error: 'screen-denied' });
  });

  it('переподключение: жёлтая фаза только пока слушаем', async () => {
    const t = setup();
    t.service.setReconnecting(true);
    expect(t.service.state().phase).toBe('off');
    await t.service.start({ system: false });
    expect(t.service.state().phase).toBe('reconnecting');
    t.service.setReconnecting(false);
    expect(t.service.state().phase).toBe('listening');
  });

  it('состояние проходит через starting и сообщается подписчикам', async () => {
    const t = setup();
    await t.service.start({ system: false });
    expect(t.states.map((s) => s.phase)).toContain('starting');
    expect(t.states.at(-1)?.phase).toBe('listening');
  });

  it('новый start во время прежнего не оставляет двух захватов', async () => {
    const t = setup();
    await Promise.all([t.service.start({ system: false }), t.service.start({ micId: 'b', system: false })]);
    expect(t.capture.backend.startDevice).toHaveBeenLastCalledWith('teacher', 'b');
    expect(t.capture.backend.stop).toHaveBeenCalled();
    expect(t.service.state().phase).toBe('listening');
  });
});

describe('AudioService: переходы речь и тишина', () => {
  function withVoice(over: Partial<AudioDeps> = {}) {
    let clock = 1000;
    const t = setup({ now: () => clock, ...over });
    const voices: VoiceEvent[] = [];
    t.service.onVoice((e) => voices.push(e));
    return { ...t, voices, at: (ms: number) => (clock = ms) };
  }

  it('событие только на смене: речь три кадра, тишина два — два события со временем перехода', async () => {
    const t = withVoice();
    await t.service.start({ system: false });
    t.at(2000);
    for (let i = 0; i < 3; i++) t.capture.push('teacher', loud());
    await tick();
    t.at(3000);
    for (let i = 0; i < 2; i++) t.capture.push('teacher', quiet());
    await tick();
    expect(t.voices).toEqual([
      { source: 'teacher', speaking: true, ts: 2000 },
      { source: 'teacher', speaking: false, ts: 3000 },
    ]);
  });

  it('тишина с самого начала событий не даёт', async () => {
    const t = withVoice();
    await t.service.start({ system: false });
    for (let i = 0; i < 4; i++) t.capture.push('teacher', quiet());
    await tick();
    expect(t.voices).toEqual([]);
  });

  it('у источников свои переходы', async () => {
    const t = withVoice();
    await t.service.start({ system: true });
    t.capture.push('teacher', loud());
    t.system.push(loud());
    await tick();
    t.capture.push('teacher', quiet());
    await tick();
    expect(t.voices.map((v) => [v.source, v.speaking])).toEqual([
      ['teacher', true],
      ['student', true],
      ['teacher', false],
    ]);
  });

  it('остановка посреди речи: speaking:false у говорившего источника, у молчавшего — ничего', async () => {
    const t = withVoice();
    await t.service.start({ system: true });
    t.system.push(loud());
    await tick();
    t.at(5000);
    await t.service.stop();
    expect(t.voices).toEqual([
      { source: 'student', speaking: true, ts: 1000 },
      { source: 'student', speaking: false, ts: 5000 },
    ]);
  });

  it('источник упал посреди речи: speaking:false', async () => {
    const t = withVoice();
    await t.service.start({ system: true });
    t.capture.push('teacher', loud());
    await tick();
    t.capture.end('teacher');
    expect(t.voices.map((v) => [v.source, v.speaking])).toEqual([
      ['teacher', true],
      ['teacher', false],
    ]);
  });

  it('после отписки событий нет', async () => {
    const t = setup();
    const voices: VoiceEvent[] = [];
    const off = t.service.onVoice((e) => voices.push(e));
    off();
    await t.service.start({ system: false });
    t.capture.push('teacher', loud());
    await tick();
    expect(voices).toEqual([]);
  });
});

describe('AudioService: громкость выравнивается до детектора', () => {
  it('детектор и распознавание получают усиленный кадр, индикатор — настоящий уровень; у каждого источника свой усилитель', async () => {
    const heard: number[] = [];
    const made: string[] = [];
    const vad = async () => ({
      process: async (pcm: Int16Array) => {
        heard.push(pcm[0]!);
        return true;
      },
      reset: vi.fn(),
    });
    const t = setup({
      createVad: vad,
      createGain: () => {
        made.push('gain');
        return { process: (pcm: Int16Array) => pcm.map((v) => v * 2), gain: () => 2, reset: () => undefined };
      },
    });
    await t.service.start({ system: true });
    expect(made).toHaveLength(2);
    for (let i = 0; i < 3; i++) t.capture.push('teacher', new Int16Array(FRAME_SAMPLES).fill(1000));
    await tick();
    expect(heard).toEqual([2000, 2000, 2000]);
    expect(t.frames.map((f) => f.pcm[0])).toEqual([2000, 2000, 2000]);
    const level = t.levels.find((l) => l.source === 'teacher' && l.level > 0)!;
    expect(level.level).toBeCloseTo(levelFromPcm(new Int16Array(FRAME_SAMPLES).fill(1000)), 5);
  });
});
