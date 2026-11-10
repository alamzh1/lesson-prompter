import type { SttErrorCode, SttEvent } from '../../shared/stt';
import { randomUUID } from 'node:crypto';
import { SAMPLE_RATE } from '../../shared/audio';
import type { SttCallbacks, SttConfig, SttProvider } from './stt-provider';
import { pcmToWav } from './wav';

export class SttFailure extends Error {
  constructor(
    readonly code: SttErrorCode,
    readonly fatal: boolean,
  ) {
    super(code);
  }
}
export interface BatchTranscriber {
  transcribe(wav: Buffer, context: { language: string; vocabulary: string[]; pcm?: Int16Array }): Promise<string>;
  precheck?(config: SttConfig): SttFailure | null;
  /** Поднять движок. Соединение открывается, когда он готов; кадры до этого ждут в буфере сервиса. onBroken — движок сломался между фразами. */
  prepare?(onBroken: (failure: SttFailure) => void): Promise<void>;
  /** Отпустить движок: вызывается один раз, когда соединение кончилось. Только после удачного precheck. */
  dispose?(): void;
}
export interface BatchLimits {
  maxChunkSec: number;
  minChunkSec: number;
  gapMs: number;
  maxQueue: number;
  stopWaitMs: number;
}
const DEFAULT_LIMITS: BatchLimits = { maxChunkSec: 25, minChunkSec: 0.4, gapMs: 700, maxQueue: 4, stopWaitMs: 20_000 };

interface Chunk {
  parts: Int16Array[];
  samples: number;
  /** Сколько отсчётов принято к концу этого чанка. */
  endSamples: number;
  ts: number;
}

/**
 * Провайдер без потока: звук копится в чанк, чанк уходит целиком, когда фраза кончилась
 * (finalize от сервиса после паузы детектора речи), когда между кадрами пауза или когда набралась предельная длина.
 * Подтверждение (onConfirmed) идёт только после ответа: оборванный чанк сервис отправит заново.
 */
export function createBatchProvider(transcriber: BatchTranscriber, limits: Partial<BatchLimits> = {}, options: { unpaced?: boolean } = {}): SttProvider {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  let config: SttConfig | null = null;
  let callbacks: SttCallbacks | null = null;
  let dead = false;
  let stopped = false;
  let accepted = 0;
  let current: Chunk | null = null;
  let expectedTs = 0;
  const waiting: Chunk[] = [];
  let running: Promise<void> | null = null;
  let engineHeld = false;

  const releaseEngine = () => {
    if (!engineHeld) return;
    engineHeld = false;
    transcriber.dispose?.();
  };

  const fail = (error: SttErrorCode, fatal: boolean) => {
    if (dead) return;
    dead = true;
    waiting.length = 0;
    releaseEngine();
    callbacks?.onState({ status: 'closed', error, fatal });
  };

  const handle = async (chunk: Chunk): Promise<void> => {
    if (chunk.samples >= lim.minChunkSec * SAMPLE_RATE) {
      const pcm = new Int16Array(chunk.samples);
      let at = 0;
      for (const part of chunk.parts) {
        pcm.set(part, at);
        at += part.length;
      }
      let text: string;
      try {
        text = (await transcriber.transcribe(pcmToWav(pcm, SAMPLE_RATE), { language: config?.language ?? 'ru', vocabulary: config?.vocabulary ?? [], pcm })).trim();
      } catch (error) {
        failFromError(error);
        return;
      }
      if (dead) return;
      if (text) {
        const event: SttEvent = { id: randomUUID(), speaker: config?.source ?? 'teacher', text, ts: chunk.ts };
        callbacks?.onFinal(event);
      }
    }
    callbacks?.onConfirmed(chunk.endSamples);
  };

  const drain = (): Promise<void> => {
    running ??= (async () => {
      while (!dead && waiting.length > 0) await handle(waiting.shift()!);
      running = null;
    })();
    return running;
  };

  const flush = () => {
    if (!current) return;
    waiting.push(current);
    current = null;
    void drain();
  };

  const failFromError = (error: unknown) => {
    if (error instanceof SttFailure) fail(error.code, error.fatal);
    else fail('network', false);
  };

  return {
    ...(options.unpaced ? { unpaced: true } : {}),
    start(cfg, cb) {
      config = cfg;
      callbacks = cb;
      const problem = transcriber.precheck?.(cfg) ?? null;
      if (problem) {
        queueMicrotask(() => {
          if (!stopped) fail(problem.code, problem.fatal);
        });
        return;
      }
      engineHeld = true;
      const ready = transcriber.prepare ? transcriber.prepare((failure) => fail(failure.code, failure.fatal)) : Promise.resolve();
      ready.then(
        () => {
          if (!stopped && !dead) cb.onState({ status: 'open' });
        },
        (error: unknown) => {
          if (!stopped) failFromError(error);
          else releaseEngine();
        },
      );
    },
    send(frame) {
      if (dead || stopped || waiting.length >= lim.maxQueue) return false;
      if (current && frame.ts - expectedTs > lim.gapMs) flush();
      if (waiting.length >= lim.maxQueue) return false;
      current ??= { parts: [], samples: 0, endSamples: 0, ts: frame.ts };
      current.parts.push(frame.pcm);
      current.samples += frame.pcm.length;
      accepted += frame.pcm.length;
      current.endSamples = accepted;
      expectedTs = frame.ts + (frame.pcm.length / SAMPLE_RATE) * 1000;
      if (current.samples >= lim.maxChunkSec * SAMPLE_RATE) flush();
      return true;
    },
    finalize: flush,
    async stop() {
      flush();
      const wait = running ?? Promise.resolve();
      await Promise.race([wait, new Promise((resolve) => setTimeout(resolve, lim.stopWaitMs))]);
      stopped = true;
      dead = true;
      releaseEngine();
    },
  };
}
