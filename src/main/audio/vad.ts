import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';

export interface Vad {
  /** Речь ли этот кадр. Ровно FRAME_SAMPLES отсчётов; вызовы по одному, по порядку. */
  process(pcm: Int16Array): Promise<boolean>;
  reset(): void;
}

// Пороги — рекомендации авторов Silero. 10 кадров (320 мс) держат короткие паузы внутри фразы.
const DEFAULT_THRESHOLDS = { threshold: 0.5, negativeThreshold: 0.35, hangFrames: 10 };
// Модель Silero на 16 кГц ждёт перед кадром 64 отсчёта предыдущего, а состояние — форму [2, 1, 128].
const CONTEXT_SAMPLES = 64;
const STATE_SHAPE = [2, 1, 128];
const STATE_SIZE = 2 * 1 * 128;

export function createSpeechHysteresis(options: { threshold: number; negativeThreshold: number; hangFrames: number } = DEFAULT_THRESHOLDS): (probability: number) => boolean {
  let speaking = false;
  let silentFrames = 0;
  return (probability) => {
    if (probability >= options.threshold) {
      speaking = true;
      silentFrames = 0;
    } else if (speaking && probability < options.negativeThreshold) {
      silentFrames++;
      if (silentFrames > options.hangFrames) {
        speaking = false;
        silentFrames = 0;
      }
    }
    return speaking;
  };
}

/** Модель грузится при вызове, а не при запуске приложения: без прослушивания движок не занимает память. */
export async function createVad(options: { modelPath: string }): Promise<Vad> {
  const ort = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(options.modelPath, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  });
  const sampleRate = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);
  let state = new ort.Tensor('float32', new Float32Array(STATE_SIZE), STATE_SHAPE);
  let context = new Float32Array(CONTEXT_SAMPLES);
  let gate = createSpeechHysteresis();
  const window = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);

  return {
    process: async (pcm) => {
      if (pcm.length !== FRAME_SAMPLES) throw new Error(`VAD ждёт ${FRAME_SAMPLES} отсчётов, получено ${pcm.length}`);
      window.set(context, 0);
      for (let i = 0; i < FRAME_SAMPLES; i++) window[CONTEXT_SAMPLES + i] = (pcm[i] ?? 0) / 32768;
      context = window.slice(FRAME_SAMPLES);
      const output = await session.run({
        input: new ort.Tensor('float32', window.slice(), [1, window.length]),
        state,
        sr: sampleRate,
      });
      state = output.stateN as typeof state;
      const probability = Number((output.output as { data: Float32Array }).data[0]);
      return gate(probability);
    },
    reset: () => {
      state = new ort.Tensor('float32', new Float32Array(STATE_SIZE), STATE_SHAPE);
      context = new Float32Array(CONTEXT_SAMPLES);
      gate = createSpeechHysteresis();
    },
  };
}
