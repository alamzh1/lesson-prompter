import type { AudioSource } from '../shared/audio';
import type { AudioTestResult, AudioTestSource } from '../shared/ipc';
import type { AudioService } from './audio/audio-service';

/** Уровень по шкале индикатора (0 = -60 дБ, 1 = 0 дБ): 0,25 — около -45 дБ, выше шума комнаты, ниже обычной речи. */
export const SIGNAL_LEVEL = 0.25;
export const AUDIO_TEST_MS = 3000;

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Короткая проверка сигнала. Если запись уже идёт (сеанс), проверяет её и не трогает; иначе сама включает запись
 * на время проверки и выключает. Что звук распознаётся, это не доказывает: только что сигнал доходит.
 */
export async function runAudioTest(deps: { audio: AudioService; start(): Promise<void>; durationMs?: number; sleep?(ms: number): Promise<void> }): Promise<AudioTestResult> {
  const { audio } = deps;
  const phase = audio.state().phase;
  const wasRunning = phase === 'listening' || phase === 'reconnecting' || phase === 'starting';
  const peak: Record<AudioSource, number> = { teacher: 0, student: 0 };
  const off = audio.onLevel(({ source, level }) => {
    if (level > peak[source]) peak[source] = level;
  });
  try {
    if (!wasRunning) await deps.start();
    await (deps.sleep ?? sleepMs)(deps.durationMs ?? AUDIO_TEST_MS);
    const state = audio.state();
    const describe = (source: AudioSource): AudioTestSource => {
      const s = state[source];
      return { off: s.status === 'off', heard: s.status !== 'error' && peak[source] >= SIGNAL_LEVEL, level: peak[source], ...(s.error ? { error: s.error } : {}) };
    };
    return { teacher: describe('teacher'), student: describe('student'), wasRunning };
  } finally {
    off();
    if (!wasRunning) await audio.stop();
  }
}
