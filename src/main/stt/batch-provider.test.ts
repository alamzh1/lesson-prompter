import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import type { SttEvent } from '../../shared/stt';
import { createBatchProvider, SttFailure, type BatchTranscriber } from './batch-provider';
import type { SttConnectionState } from './stt-provider';

const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;
const frame = (ts: number, value = 1) => ({ pcm: new Int16Array(FRAME_SAMPLES).fill(value), ts });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await tick();
  if (!check()) throw new Error('не дождались условия');
};

function setup(transcriber: Partial<BatchTranscriber> & { texts?: string[] } = {}, limits = {}) {
  const calls: { samples: number; first: number; language: string; vocabulary: string[] }[] = [];
  const finals: SttEvent[] = [];
  const confirmed: number[] = [];
  const states: SttConnectionState[] = [];
  const texts = transcriber.texts ?? [];
  const provider = createBatchProvider(
    {
      async transcribe(wav, context) {
        calls.push({ samples: (wav.length - 44) / 2, first: wav.readInt16LE(44), ...context });
        return texts.shift() ?? `текст ${calls.length}`;
      },
      ...transcriber,
    },
    { minChunkSec: 0.1, ...limits },
  );
  provider.start(
    { source: 'student', language: 'ru', apiKey: 'k', vocabulary: ['дробь'] },
    { onPartial: () => undefined, onFinal: (e) => finals.push(e), onState: (s) => states.push(s), onConfirmed: (n) => confirmed.push(n) },
  );
  return { provider, calls, finals, confirmed, states };
}

/** Кадры подряд на 1 с (31 кадр) без пауз. */
const speak = (provider: ReturnType<typeof setup>['provider'], from = 1000, frames = 31, value = 1) => {
  for (let i = 0; i < frames; i++) expect(provider.send(frame(from + i * FRAME_MS, value))).toBe(true);
};

describe('createBatchProvider', () => {
  it('открывается сразу, звук копится, чанк уходит по finalize; реплика несёт говорящего и время первого кадра', async () => {
    const { provider, calls, finals, confirmed, states } = setup();
    await until(() => states.length > 0);
    expect(states[0]).toEqual({ status: 'open' });
    speak(provider, 5000);
    expect(calls).toHaveLength(0);
    provider.finalize();
    await until(() => finals.length === 1);
    expect(calls[0]).toMatchObject({ samples: 31 * FRAME_SAMPLES, language: 'ru', vocabulary: ['дробь'] });
    expect(finals[0]).toMatchObject({ speaker: 'student', text: 'текст 1', ts: 5000 });
    expect(confirmed).toEqual([31 * FRAME_SAMPLES]);
  });

  it('пауза в метках времени между кадрами режет чанк; два чанка — две реплики и накопительное подтверждение', async () => {
    const { provider, calls, finals, confirmed } = setup({ texts: ['первая', 'вторая'] });
    speak(provider, 1000, 10);
    speak(provider, 1000 + 10 * FRAME_MS + 2000, 10, 2);
    provider.finalize();
    await until(() => finals.length === 2);
    expect(calls.map((c) => [c.samples, c.first])).toEqual([[10 * FRAME_SAMPLES, 1], [10 * FRAME_SAMPLES, 2]]);
    expect(finals.map((f) => f.text)).toEqual(['первая', 'вторая']);
    expect(confirmed).toEqual([10 * FRAME_SAMPLES, 20 * FRAME_SAMPLES]);
  });

  it('непрерывная речь режется на maxChunkSec', async () => {
    const { provider, calls, finals } = setup({}, { maxChunkSec: 2 });
    speak(provider, 0, 95);
    provider.finalize();
    await until(() => finals.length === calls.length && calls.length >= 2);
    expect(Math.max(...calls.map((c) => c.samples))).toBeLessThanOrEqual(2 * SAMPLE_RATE + FRAME_SAMPLES);
    expect(calls.reduce((n, c) => n + c.samples, 0)).toBe(95 * FRAME_SAMPLES);
  });

  it('слишком короткий чанк не уходит провайдеру, но подтверждается; пустой текст реплики не даёт', async () => {
    const { provider, calls, finals, confirmed } = setup({ texts: ['  '] }, { minChunkSec: 0.5 });
    speak(provider, 0, 3);
    provider.finalize();
    await until(() => confirmed.length === 1);
    expect(calls).toHaveLength(0);
    speak(provider, 10_000, 31);
    provider.finalize();
    await until(() => confirmed.length === 2);
    expect(calls).toHaveLength(1);
    expect(finals).toEqual([]);
  });

  it('ошибка с кодом закрывает соединение этим кодом, чанк не подтверждён, дальше кадры не принимаются', async () => {
    const { provider, finals, confirmed, states } = setup({
      async transcribe() {
        throw new SttFailure('bad-key', true);
      },
    });
    speak(provider, 0, 31);
    provider.finalize();
    await until(() => states.some((s) => s.status === 'closed'));
    expect(states.at(-1)).toEqual({ status: 'closed', error: 'bad-key', fatal: true });
    expect(finals).toEqual([]);
    expect(confirmed).toEqual([]);
    expect(provider.send(frame(99_999))).toBe(false);
  });

  it('любая другая ошибка — сеть, не фатальная; текст ошибки наружу не идёт', async () => {
    const { provider, states } = setup({
      async transcribe() {
        throw new Error('секретный текст ошибки');
      },
    });
    speak(provider, 0, 31);
    provider.finalize();
    await until(() => states.some((s) => s.status === 'closed'));
    expect(JSON.stringify(states)).not.toContain('секретный');
    expect(states.at(-1)).toEqual({ status: 'closed', error: 'network', fatal: false });
  });

  it('проверка перед стартом (нет движка) закрывает соединение сразу', async () => {
    const { states } = setup({ precheck: () => new SttFailure('engine-missing', true) });
    await until(() => states.length > 0);
    expect(states[0]).toEqual({ status: 'closed', error: 'engine-missing', fatal: true });
  });

  it('очередь полна — кадр не принят; stop успевает отдать накопленное', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { provider, finals } = setup(
      {
        async transcribe() {
          await gate;
          return 'хвост';
        },
      },
      { maxQueue: 1 },
    );
    speak(provider, 0, 31);
    provider.finalize();
    speak(provider, 10_000, 31);
    provider.finalize();
    expect(provider.send(frame(30_000))).toBe(false);
    const stopped = provider.stop();
    release();
    await stopped;
    expect(finals.length).toBeGreaterThan(0);
  });
});

describe('подготовка и освобождение движка', () => {
  it('открыт только после prepare; dispose зовётся один раз после остановки', async () => {
    const counts = { dispose: 0 };
    let ready: () => void = () => undefined;
    const { provider, states } = setup({ prepare: () => new Promise<void>((resolve) => (ready = resolve)), dispose: () => void counts.dispose++ });
    await tick();
    expect(states).toEqual([]);
    ready();
    await until(() => states.length > 0);
    expect(states).toEqual([{ status: 'open' }]);
    await provider.stop();
    await provider.stop();
    expect(counts.dispose).toBe(1);
  });

  it('prepare упал: соединение закрыто с его кодом, движок отпущен', async () => {
    const counts = { dispose: 0 };
    const { states } = setup({
      prepare: async () => {
        throw new SttFailure('engine-failed', false);
      },
      dispose: () => void counts.dispose++,
    });
    await until(() => states.length > 0);
    expect(states).toEqual([{ status: 'closed', error: 'engine-failed', fatal: false }]);
    expect(counts.dispose).toBe(1);
  });

  it('precheck получает настройки соединения', async () => {
    const seen: string[] = [];
    const { states } = setup({
      precheck(config) {
        seen.push(config.language);
        return null;
      },
    });
    await until(() => states.length > 0);
    expect(seen).toEqual(['ru']);
  });

  it('распознаватель получает сами отсчёты без заголовка WAV', async () => {
    const seen: number[] = [];
    const { provider } = setup({
      async transcribe(_wav, context) {
        seen.push(context.pcm?.length ?? -1);
        return 'текст';
      },
    });
    await tick();
    for (let i = 0; i < 10; i++) provider.send(frame(1000 + i * FRAME_MS));
    await provider.stop();
    expect(seen).toEqual([10 * FRAME_SAMPLES]);
  });
});
