import { describe, expect, it } from 'vitest';
import { journalInterruption, measurementDefects, slopePerHour, soakVerdict, type JournalSampleCheck, type SoakPoint } from './load-stats';

describe('наклон памяти', () => {
  it('прямая 0,5 МБ в минуту — это 30 МБ в час, смещение не влияет', () => {
    const points = Array.from({ length: 11 }, (_, minute) => ({ minute, mb: 200 + minute * 0.5 }));
    expect(slopePerHour(points)).toBeCloseTo(30, 6);
  });
  it('шум вокруг ровной линии даёт наклон около нуля', () => {
    const points = [100, 102, 98, 101, 99, 100, 102, 98, 101, 99].map((mb, minute) => ({ minute, mb }));
    expect(Math.abs(slopePerHour(points) ?? Infinity)).toBeLessThan(5);
  });
  it('меньше двух точек — наклона нет, а не ложный ноль', () => {
    expect(slopePerHour([])).toBeNull();
    expect(slopePerHour([{ minute: 1, mb: 5 }])).toBeNull();
  });
});

describe('итог прогона: footprint и рабочий набор считаются отдельно', () => {
  const points: SoakPoint[] = Array.from({ length: 91 }, (_, minute) => ({ minute, footprintMb: 300 + minute * 0.1, workingSetMb: 700 + minute * 0.2 }));
  it('начало, конец, рост и наклон только за последние 60 минут', () => {
    // В первые 30 минут круто, потом ровно: наклон обязан смотреть только на хвост.
    const bent: SoakPoint[] = Array.from({ length: 91 }, (_, minute) => ({ minute, footprintMb: 300 + Math.min(minute, 30), workingSetMb: 700 }));
    const verdict = soakVerdict(bent, 60);
    expect(verdict.footprint).toMatchObject({ startMb: 300, endMb: 330, growthMb: 30 });
    expect(verdict.footprint.slopeLastWindowMbPerHour).toBeCloseTo(0, 6);
    expect(verdict.windowMinutes).toBe(60);
  });
  it('оба показателя названы своими числами', () => {
    const verdict = soakVerdict(points, 60);
    expect(verdict.footprint.growthMb).toBeCloseTo(9, 6);
    expect(verdict.workingSet.growthMb).toBeCloseTo(18, 6);
    expect(verdict.workingSet.slopeLastWindowMbPerHour).toBeCloseTo(12, 6);
  });
  it('прогон короче окна: наклон по всему, что есть, и окно названо честно', () => {
    const short = points.slice(0, 6);
    const verdict = soakVerdict(short, 60);
    expect(verdict.windowMinutes).toBe(5);
    expect(verdict.footprint.slopeLastWindowMbPerHour).toBeCloseTo(6, 6);
  });
});

describe('годность замера', () => {
  const good = (): JournalSampleCheck[] =>
    (['base', 'soak', 'soak', 'final'] as const).map((phase, i) => ({ at: 1000 + i * 60_000, phase, overlayRafFrames: 60 * (i + 1), processes: [{ type: 'main', footprintMb: 70 }, { type: 'GPU', footprintMb: 100 }] }));
  const check = (samples: JournalSampleCheck[]) => measurementDefects(samples, { maxGapSec: 90 });

  it('честный прогон без замечаний', () => {
    expect(check(good())).toEqual([]);
  });
  it('footprint не прочитан хоть раз в base, soak или final — замер негоден, а не рост 0', () => {
    for (const at of [0, 1, 3]) {
      const samples = good();
      samples[at]!.processes[1]!.footprintMb = null;
      expect(check(samples).join()).toContain('footprint');
    }
  });
  it('в простое footprint может не быть: роста по нему не считают', () => {
    const samples = good();
    samples.unshift({ at: 0, phase: 'idle', overlayRafFrames: 0, processes: [{ type: 'main', footprintMb: null }] });
    expect(check(samples)).toEqual([]);
  });
  it('разрыв журнала больше предела — прогон прерван', () => {
    const samples = good();
    samples[2]!.at = samples[1]!.at + 338_000;
    samples[3]!.at = samples[2]!.at + 60_000;
    expect(check(samples).join()).toContain('разрыв');
  });
  it('разрыв ровно в предел ещё годен', () => {
    const samples = good();
    samples[2]!.at = samples[1]!.at + 90_000;
    samples[3]!.at = samples[2]!.at + 60_000;
    expect(check(samples)).toEqual([]);
  });
  it('счётчик кадров оверлея стоит или его нет — окно не рисовалось', () => {
    const stuck = good();
    stuck[2]!.overlayRafFrames = stuck[1]!.overlayRafFrames!;
    expect(check(stuck).join()).toContain('кадр');
    const missing = good();
    delete missing[1]!.overlayRafFrames;
    expect(check(missing).join()).toContain('кадр');
  });
});

describe('прерванный прогон виден по ходу, а не в конце', () => {
  const minute = 60_000;
  const start = 1_000_000;
  // Как в прогоне 3: снимки раз в минуту, затем сон при закрытой крышке, первый разрыв 2,5 минуты.
  const steady = Array.from({ length: 58 }, (_, i) => ({ at: start + i * minute, phase: 'soak' }));
  const last = steady.at(-1)!.at;

  it('ровный журнал и свежий снимок — не прерван', () => {
    expect(journalInterruption(steady, last + 30_000, 90)).toBeNull();
  });
  it('разрывы 2,5 и 10,4 минуты в журнале: прерван, причина названа сразу у первого', () => {
    const slept = [...steady, { at: last + 2.5 * minute, phase: 'soak' }, { at: last + 12.9 * minute, phase: 'soak' }];
    expect(journalInterruption(slept, last + 13 * minute, 90)).toContain('150 с');
  });
  it('журнал замолчал дольше предела, даже без нового снимка: прерван', () => {
    expect(journalInterruption(steady, last + 91_000, 90)).toContain('прерван');
  });
  it('пока снимков нет, запуск прерванным не считается', () => {
    expect(journalInterruption([], start, 90)).toBeNull();
  });
  it('тот же разрыв попадает и в итоговую проверку', () => {
    const processes = [{ type: 'main', footprintMb: 70 }];
    const slept = [...steady, { at: last + 2.5 * minute, phase: 'soak' }].map((s, i) => ({ ...s, processes, overlayRafFrames: i + 1 }));
    expect(measurementDefects(slept, { maxGapSec: 90 }).join()).toContain('разрыв');
  });
});
