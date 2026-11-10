import type { SttEvent } from '../shared/stt';

export const FEED_COLLAPSED_LINES = 5;
// Те же пределы, что у хранилища в main: окно не должно помнить больше него.
const FEED_WINDOW_MS = 30 * 60_000;
const FEED_MAX_LINES = 5000;

export interface FeedLine extends SttEvent {
  final: boolean;
}

/** Новый массив: partial и final с одним id — одна строка. Порядок — по времени речи. */
export function upsertLine(lines: FeedLine[], event: SttEvent, final: boolean, now: number): FeedLine[] {
  const oldest = now - FEED_WINDOW_MS;
  const line: FeedLine = { ...event, final };
  const next = lines.filter((l) => l.ts >= oldest);
  const existing = next.findIndex((l) => l.id === event.id);
  if (existing >= 0) next[existing] = line;
  else {
    let at = next.length;
    while (at > 0 && next[at - 1]!.ts > line.ts) at--;
    next.splice(at, 0, line);
  }
  return next.length > FEED_MAX_LINES ? next.slice(-FEED_MAX_LINES) : next;
}

export function formatLineTime(ts: number): string {
  const date = new Date(ts);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, '0')).join(':');
}
