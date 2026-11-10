// Выравнивание громкости перед детектором речи. Чистая функция с состоянием на один источник, без Electron.

export interface GainOptions {
  /** К какому пику тянуть речь, доля полной шкалы. −3 дБ — как в замере (docs/stt-benchmark.md). */
  targetPeak: number;
  /** Предел усиления, 36 дБ: тихая запись замера (медианный пик 470 из 32768) ещё дотягивается, а шум и тишина «речью» не становятся. */
  maxGain: number;
  /** Сколько секунд огибающая спадает на 63 %: паузы между словами не качают громкость. */
  releaseSec: number;
  /** Сколько отсчётов занимает быстрый спад усиления при начале громкого звука. */
  attackSamples: number;
  /** С какой доли полной шкалы начинается мягкое ограничение: выше неё сигнал скругляется, а не срезается. */
  kneePeak: number;
  /** Выше этой доли шкалы ограничитель не пускает: перегруза нет даже на резком начале звука. */
  ceilingPeak: number;
  sampleRate: number;
}

export const DEFAULT_GAIN: GainOptions = {
  targetPeak: 0.708,
  maxGain: 64,
  releaseSec: 2.5,
  attackSamples: 32,
  kneePeak: 0.9,
  ceilingPeak: 0.98,
  sampleRate: 16_000,
};

export interface GainControl {
  /** Новый кадр усиленного звука; вход не меняется. Кадры одного источника, по порядку. */
  process(pcm: Int16Array): Int16Array;
  /** Текущее усиление: для тестов и замера. */
  gain(): number;
  reset(): void;
}

const FULL_SCALE = 32768;

/** Выше колена сигнал плавно подходит к полной шкале и не может её превысить: щелчков от срезания нет. */
function softLimit(value: number, knee: number, ceiling: number): number {
  const magnitude = Math.abs(value);
  if (magnitude <= knee) return value;
  const room = ceiling - knee;
  return Math.sign(value) * (knee + room * Math.tanh((magnitude - knee) / room));
}

/**
 * Только поднимает: при усилении 1 запись проходит как есть, отсчёт в отсчёт.
 * Огибающая растёт сразу, спадает медленно. Усиление идёт от огибающей и меняется внутри кадра плавно:
 * спад — за attackSamples, рост — линейно на весь кадр. Начинает с 1: первый кадр записи не может перегрузить.
 */
export function createGainControl(overrides: Partial<GainOptions> = {}): GainControl {
  const o: GainOptions = { ...DEFAULT_GAIN, ...overrides };
  const target = o.targetPeak * FULL_SCALE;
  const wanted = (envelope: number) => Math.max(1, Math.min(o.maxGain, envelope > 0 ? target / envelope : o.maxGain));
  let envelope = 0;
  let current = 1;

  return {
    process(pcm) {
      let peak = 0;
      for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
      const decay = Math.exp(-(pcm.length / o.sampleRate) / o.releaseSec);
      envelope = peak >= envelope ? peak : Math.max(peak, envelope * decay);
      const next = wanted(envelope);
      if (next === 1 && current === 1) return pcm.slice();
      const ramp = next < current ? Math.min(o.attackSamples, pcm.length) : pcm.length;
      const out = new Int16Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) {
        const gain = i < ramp ? current + ((next - current) * (i + 1)) / ramp : next;
        const limited = softLimit(((pcm[i] as number) / FULL_SCALE) * gain, o.kneePeak, o.ceilingPeak);
        out[i] = Math.max(-FULL_SCALE, Math.min(FULL_SCALE - 1, Math.round(limited * FULL_SCALE)));
      }
      current = next;
      return out;
    },
    gain: () => current,
    reset() {
      envelope = 0;
      current = 1;
    },
  };
}
