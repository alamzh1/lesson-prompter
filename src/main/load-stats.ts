// Чистый разбор нагрузочного прогона. Footprint и рабочий набор — разные величины, складывать и подменять их нельзя.

export interface SoakPoint {
  minute: number;
  footprintMb: number;
  workingSetMb: number;
}

/** Наклон прямой наименьших квадратов, МБ в час. Меньше двух точек — null. */
export function slopePerHour(points: { minute: number; mb: number }[]): number | null {
  if (points.length < 2) return null;
  const meanX = points.reduce((sum, p) => sum + p.minute, 0) / points.length;
  const meanY = points.reduce((sum, p) => sum + p.mb, 0) / points.length;
  const denominator = points.reduce((sum, p) => sum + (p.minute - meanX) ** 2, 0);
  if (denominator === 0) return null;
  const numerator = points.reduce((sum, p) => sum + (p.minute - meanX) * (p.mb - meanY), 0);
  return (numerator / denominator) * 60;
}

export interface MetricVerdict {
  startMb: number;
  endMb: number;
  growthMb: number;
  slopeLastWindowMbPerHour: number | null;
}

export interface SoakVerdict {
  /** За сколько минут посчитан наклон: прогон мог быть короче запрошенного окна. */
  windowMinutes: number;
  footprint: MetricVerdict;
  workingSet: MetricVerdict;
}

export function soakVerdict(points: SoakPoint[], windowMinutes: number): SoakVerdict {
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) throw new Error('Нет ни одного замера');
  const from = Math.max(first.minute, last.minute - windowMinutes);
  const tail = points.filter((p) => p.minute >= from);
  const metric = (read: (p: SoakPoint) => number): MetricVerdict => ({
    startMb: read(first),
    endMb: read(last),
    growthMb: read(last) - read(first),
    slopeLastWindowMbPerHour: slopePerHour(tail.map((p) => ({ minute: p.minute, mb: read(p) }))),
  });
  return { windowMinutes: last.minute - from, footprint: metric((p) => p.footprintMb), workingSet: metric((p) => p.workingSetMb) };
}

export interface JournalSampleCheck {
  at: number;
  phase: string;
  processes: { type: string; footprintMb: number | null }[];
  overlayRafFrames?: number;
}

/** Что делает прогон негодным как замер, независимо от чисел роста. */
export function measurementDefects(samples: JournalSampleCheck[], options: { maxGapSec: number }): string[] {
  const defects: string[] = [];
  const measured = samples.filter((s) => s.phase === 'base' || s.phase === 'soak' || s.phase === 'final');
  for (const s of measured) {
    const missing = s.processes.filter((p) => p.footprintMb === null).map((p) => p.type);
    if (missing.length > 0) defects.push(`footprint не прочитан в ${s.phase}: ${missing.join(', ')}`);
  }
  samples.slice(1).forEach((s, i) => {
    const gapSec = (s.at - samples[i]!.at) / 1000;
    if (gapSec > options.maxGapSec) defects.push(`разрыв журнала ${Math.round(gapSec)} с перед ${s.phase}: прогон прерван`);
  });
  measured.forEach((s, i) => {
    if (s.overlayRafFrames === undefined) defects.push(`нет счётчика кадров оверлея в ${s.phase}`);
    else if (i > 0 && s.overlayRafFrames <= (measured[i - 1]!.overlayRafFrames ?? -1)) defects.push(`счётчик кадров оверлея стоит в ${s.phase}: окно не рисовалось`);
  });
  return defects;
}

/** Прогон уже прерван: разрыв между снимками или молчащий журнал. Проверяется по ходу, а не в конце: сон съедает таймаут теста раньше конца прогона. */
export function journalInterruption(samples: { at: number }[], nowMs: number, maxGapSec: number): string | null {
  if (samples.length === 0) return null;
  const times = [...samples.map((s) => s.at), nowMs];
  for (let i = 1; i < times.length; i++) {
    const gapSec = (times[i]! - times[i - 1]!) / 1000;
    if (gapSec > maxGapSec) return `разрыв журнала ${Math.round(gapSec)} с: прогон прерван`;
  }
  return null;
}
