// Настройка распознавателя GigaAM и обмен с его процессом: чистый код без Electron и без самого движка.
import { join } from 'node:path';

/** Поиск по лучам нужен словарю терминов; при 4 путях точность не хуже жадного поиска (docs/stt-benchmark.md). */
const BEAM_PATHS = 4;
/**
 * Вес словаря. Подобран на настоящей модели: при 0,6 нужный термин появляется, а 30 посторонних терминов
 * не портят другие фразы. С 1,0 фразы начинают портиться, с 1,5 и выше движок повторяет термин по кругу.
 */
export const GIGAAM_HOTWORD_SCORE = 0.6;
/** Два потока ЦП на движок: замер показал 7 % ядра, больше потоков только мешает соседям по компьютеру. */
export const GIGAAM_THREADS = 2;

export function gigaamRecognizerConfig(modelDir: string, threads: number): Record<string, unknown> {
  return {
    featConfig: { sampleRate: 16_000, featureDim: 64 },
    modelConfig: {
      transducer: { encoder: join(modelDir, 'encoder.int8.onnx'), decoder: join(modelDir, 'decoder.onnx'), joiner: join(modelDir, 'joiner.onnx') },
      tokens: join(modelDir, 'tokens.txt'),
      modelType: 'nemo_transducer',
      numThreads: threads,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'modified_beam_search',
    maxActivePaths: BEAM_PATHS,
    hotwordsScore: GIGAAM_HOTWORD_SCORE,
  };
}

export type GigaamRequest = { type: 'load'; modelDir: string; threads: number } | { type: 'decode'; id: number; pcm: Int16Array; hotwords: string };
export type GigaamReply = { type: 'ready' } | { type: 'result'; id: number; text: string } | { type: 'failed'; id?: number };
