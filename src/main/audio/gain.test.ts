import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import { createGainControl, DEFAULT_GAIN } from './gain';

const FRAME_SEC = FRAME_SAMPLES / SAMPLE_RATE;
const tone = (peak: number, at = 0, length = FRAME_SAMPLES) => Int16Array.from({ length }, (_, i) => Math.round(peak * Math.sin((2 * Math.PI * 200 * (at + i)) / SAMPLE_RATE)));
const peakOf = (pcm: Int16Array) => pcm.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
function run(gain: ReturnType<typeof createGainControl>, peak: number, seconds: number): Int16Array[] {
  const frames: Int16Array[] = [];
  for (let i = 0; i < seconds / FRAME_SEC; i++) frames.push(gain.process(tone(peak, i * FRAME_SAMPLES)));
  return frames;
}

describe('выравнивание громкости', () => {
  it('тихую речь поднимает к пику цели, а не выше', () => {
    const out = peakOf(run(createGainControl(), 470, 2).at(-1)!);
    expect(out / 32768).toBeGreaterThan(DEFAULT_GAIN.targetPeak * 0.9);
    expect(out / 32768).toBeLessThanOrEqual(DEFAULT_GAIN.targetPeak * 1.02);
  });

  it('усиление не больше предела: тихий шум не дотягивается до цели', () => {
    const gain = createGainControl({ maxGain: 10 });
    const out = peakOf(run(gain, 20, 3).at(-1)!);
    expect(gain.gain()).toBe(10);
    expect(out).toBeLessThanOrEqual(201);
  });

  it('тишина остаётся нулём при любом усилении', () => {
    const gain = createGainControl();
    expect(peakOf(gain.process(new Int16Array(FRAME_SAMPLES)))).toBe(0);
  });

  it('громкую запись не трогает: усиление 1, отсчёты те же', () => {
    const gain = createGainControl();
    gain.process(tone(30000));
    const input = tone(30000, FRAME_SAMPLES);
    expect(Array.from(gain.process(input))).toEqual(Array.from(input));
    expect(gain.gain()).toBe(1);
    expect(DEFAULT_GAIN.ceilingPeak).toBeLessThan(1);
  });

  it('вход не меняется: новый массив той же длины', () => {
    const input = tone(500);
    const copy = Int16Array.from(input);
    const out = createGainControl().process(input);
    expect(out).not.toBe(input);
    expect(out.length).toBe(input.length);
    expect(Array.from(input)).toEqual(Array.from(copy));
  });

  it('резкий громкий звук после тишины не перегружает: отсчёты в пределах шкалы и без срезанных вершин', () => {
    const gain = createGainControl();
    run(gain, 0, 1);
    for (const peak of [32767, 20000, 32767]) {
      const out = gain.process(tone(peak));
      expect(peakOf(out)).toBeLessThanOrEqual(32767);
    }
    // Два подряд отсчёта на самом верху шкалы значат срезанную вершину.
    const hard = run(createGainControl(), 32767, 0.1).flatMap((f) => Array.from(f));
    expect(hard.filter((v, i) => Math.abs(v) >= 32767 && Math.abs(hard[i + 1] ?? 0) >= 32767).length).toBe(0);
  });

  it('усиление меняется плавно: на тихом ровном тоне нет скачка между кадрами', () => {
    const gain = createGainControl();
    run(gain, 3000, 1);
    // Голос стал вдвое тише: огибающая спадает медленно, поэтому громкость идёт вверх без рывка.
    const frames = run(gain, 1500, 2).map(peakOf);
    for (let i = 1; i < frames.length; i++) expect(Math.abs(frames[i]! - frames[i - 1]!) / frames[i - 1]!).toBeLessThan(0.05);
  });

  it('внутри кадра усиление не прыгает: соседние отсчёты постоянного сигнала отличаются мало', () => {
    const gain = createGainControl();
    run(gain, 8000, 0.5);
    const out = gain.process(new Int16Array(FRAME_SAMPLES).fill(100));
    let worst = 0;
    for (let i = 1; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i]! - out[i - 1]!));
    expect(worst).toBeLessThan(5);
  });

  it('паузы между словами не качают громкость: за полсекунды тишины усиление почти не растёт', () => {
    const gain = createGainControl();
    run(gain, 2000, 1);
    const before = gain.gain();
    for (let i = 0; i < 0.5 / FRAME_SEC; i++) gain.process(new Int16Array(FRAME_SAMPLES));
    expect(gain.gain() / before).toBeLessThan(1.3);
  });

  it('reset начинает заново: новый запуск не помнит громкий звук прошлого', () => {
    const gain = createGainControl();
    run(gain, 30000, 0.5);
    expect(gain.gain()).toBe(1);
    gain.reset();
    expect(gain.gain()).toBe(1);
  });
});
