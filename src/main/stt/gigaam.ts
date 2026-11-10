import { gigaamHotwords } from '../../shared/gigaam';
import { sttLanguageMismatch } from '../../shared/stt';
import { createBatchProvider, SttFailure } from './batch-provider';
import type { GigaamEngine } from './gigaam-engine';
import type { SttProvider } from './stt-provider';

/**
 * Предел длины фразы без пауз. На настоящей модели: 25 с — 0,8 с работы и пик около 600 МБ, 120 с — 4,9 с и 2 ГБ,
 * 240 с — аварийный выход движка. 18 с держат неподтверждённый звук в пределе нагрузочного теста и дают текст монолога раньше;
 * цена — чуть больше разрезанных слов, точность по сравнению с 25 с в `docs/stt-benchmark.md`.
 */
export const GIGAAM_MAX_CHUNK_SEC = 18;

/** Один источник. Модель общая на все источники, её держит GigaamEngine. Потока нет: фраза приходит целиком после конца речи. */
export function createGigaamProvider(o: { engine: GigaamEngine; modelReady(): boolean }): SttProvider {
  let unwatch: () => void = () => undefined;
  return createBatchProvider(
    {
      // Запасного движка здесь нет намеренно: без модели звук никуда не уходит, решает пользователь.
      precheck(config) {
        if (sttLanguageMismatch('gigaam', config.language)) return new SttFailure('language-unsupported', true);
        return o.modelReady() ? null : new SttFailure('model-missing', true);
      },
      prepare(onBroken) {
        unwatch = o.engine.onCrash(onBroken);
        return o.engine.acquire();
      },
      dispose() {
        unwatch();
        o.engine.release();
      },
      transcribe: (_wav, context) => o.engine.transcribe(context.pcm ?? new Int16Array(0), gigaamHotwords(context.vocabulary).hotwords),
    },
    { maxChunkSec: GIGAAM_MAX_CHUNK_SEC },
    { unpaced: true },
  );
}
