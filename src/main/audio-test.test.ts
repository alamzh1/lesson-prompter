import { describe, expect, it } from 'vitest';
import type { AudioLevel, AudioPhase, AudioSource, AudioState } from '../shared/audio';
import { runAudioTest, SIGNAL_LEVEL } from './audio-test';
import type { AudioService } from './audio/audio-service';

type Script = { phase: AudioPhase; teacher: AudioState['teacher']; student: AudioState['student']; levels: AudioLevel[] };

function fakeAudio(script: Script, startedBy: string[]) {
  const listeners = new Set<(level: AudioLevel) => void>();
  let state: AudioState = { phase: script.phase, teacher: script.teacher, student: script.student };
  const audio = {
    state: () => state,
    onLevel: (cb: (level: AudioLevel) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    stop: async () => {
      startedBy.push('stop');
      state = { phase: 'off', teacher: { status: 'off' }, student: { status: 'off' } };
    },
  } as unknown as AudioService;
  const emit = () => script.levels.forEach((level) => listeners.forEach((cb) => cb(level)));
  return { audio, emit, listeners: () => listeners.size, setState: (next: AudioState) => (state = next) };
}

const listening: Script = { phase: 'listening', teacher: { status: 'listening' }, student: { status: 'listening' }, levels: [] };

describe('проверка звука', () => {
  it('запись не шла: включает, слушает окно, выключает; сигнал считается по наибольшему уровню', async () => {
    const calls: string[] = [];
    const idle: Script = { ...listening, phase: 'off', teacher: { status: 'off' }, student: { status: 'off' }, levels: [{ source: 'teacher', level: 0.6 }, { source: 'teacher', level: 0.1 }, { source: 'student', level: 0.05 }] };
    const fake = fakeAudio(idle, calls);
    const result = await runAudioTest({
      audio: fake.audio,
      start: async () => {
        calls.push('start');
        fake.setState({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'listening' } });
        fake.emit();
      },
      durationMs: 5,
      sleep: async () => void calls.push('wait'),
    });
    expect(calls).toEqual(['start', 'wait', 'stop']);
    expect(result.wasRunning).toBe(false);
    expect(result.teacher).toMatchObject({ heard: true, level: 0.6, off: false });
    expect(result.student).toMatchObject({ heard: false, level: 0.05, off: false });
    expect(fake.listeners()).toBe(0);
  });

  it('запись уже идёт: её не запускают заново и не останавливают', async () => {
    const calls: string[] = [];
    const fake = fakeAudio({ ...listening, levels: [{ source: 'student', level: 0.9 }] }, calls);
    const result = await runAudioTest({ audio: fake.audio, start: async () => void calls.push('start'), durationMs: 5, sleep: async () => void fake.emit() });
    expect(calls).toEqual([]);
    expect(result.wasRunning).toBe(true);
    expect(result.student.heard).toBe(true);
  });

  it('микрофон отказал: ошибка источника в ответе, сигнала нет, второй источник проверен', async () => {
    const calls: string[] = [];
    const fake = fakeAudio({ phase: 'off', teacher: { status: 'off' }, student: { status: 'off' }, levels: [] }, calls);
    const result = await runAudioTest({
      audio: fake.audio,
      start: async () => void fake.setState({ phase: 'listening', teacher: { status: 'error', error: 'mic-denied' }, student: { status: 'listening' } }),
      durationMs: 5,
      sleep: async () => void fake.emit(),
    });
    expect(result.teacher).toMatchObject({ heard: false, error: 'mic-denied', off: false });
    expect(result.student.error).toBeUndefined();
    expect(calls).toEqual(['stop']);
  });

  it('источник, который не запускали, помечен выключенным, а не молчащим', async () => {
    const fake = fakeAudio({ phase: 'off', teacher: { status: 'off' }, student: { status: 'off' }, levels: [] }, []);
    const result = await runAudioTest({
      audio: fake.audio,
      start: async () => void fake.setState({ phase: 'listening', teacher: { status: 'listening' }, student: { status: 'off' } }),
      durationMs: 5,
      sleep: async () => undefined,
    });
    expect(result.student.off).toBe(true);
    expect(result.student.heard).toBe(false);
  });

  it('если запуск упал, запись всё равно останавливается и подписка снимается', async () => {
    const calls: string[] = [];
    const fake = fakeAudio({ ...listening, phase: 'off', teacher: { status: 'off' }, student: { status: 'off' } }, calls);
    await expect(runAudioTest({ audio: fake.audio, start: async () => { throw new Error('boom'); }, durationMs: 5, sleep: async () => undefined })).rejects.toThrow('boom');
    expect(calls).toEqual(['stop']);
    expect(fake.listeners()).toBe(0);
  });

  it('порог сигнала выше уровня комнатной тишины и ниже речи', () => {
    // 0,25 по шкале -60..0 дБ — примерно -45 дБ.
    expect(SIGNAL_LEVEL).toBeGreaterThan(0.17);
    expect(SIGNAL_LEVEL).toBeLessThan(0.5);
    const sources: AudioSource[] = ['teacher', 'student'];
    expect(sources).toHaveLength(2);
  });
});
