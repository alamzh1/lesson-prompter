import { describe, expect, it } from 'vitest';
import type { SttEvent } from '../shared/stt';
import { FEED_COLLAPSED_LINES, formatLineTime, upsertLine, type FeedLine } from './transcript-feed';

const MIN = 60_000;
const NOW = 1000 * MIN;
const event = (id: string, ts = NOW, text = id): SttEvent => ({ id, speaker: 'student', text, ts });

describe('лента расшифровки', () => {
  it('сворачивается до 5 строк', () => {
    expect(FEED_COLLAPSED_LINES).toBe(5);
  });

  it('partial, потом final с тем же id — одна строка с последним текстом', () => {
    let lines: FeedLine[] = [];
    lines = upsertLine(lines, event('a', NOW, 'при'), false, NOW);
    lines = upsertLine(lines, event('a', NOW, 'привет'), false, NOW);
    expect(lines).toEqual([{ ...event('a', NOW, 'привет'), final: false }]);
    lines = upsertLine(lines, event('a', NOW, 'Привет.'), true, NOW);
    expect(lines).toEqual([{ ...event('a', NOW, 'Привет.'), final: true }]);
  });

  it('порядок по времени речи: реплика из буфера встаёт на своё место', () => {
    let lines: FeedLine[] = [];
    lines = upsertLine(lines, event('later', NOW + 5000), true, NOW + 5000);
    lines = upsertLine(lines, event('earlier', NOW + 1000), true, NOW + 6000);
    expect(lines.map((l) => l.id)).toEqual(['earlier', 'later']);
  });

  it('интерфейс тоже держит только 30 минут', () => {
    let lines: FeedLine[] = [];
    lines = upsertLine(lines, event('old', NOW), true, NOW);
    lines = upsertLine(lines, event('fresh', NOW + 31 * MIN), true, NOW + 31 * MIN);
    expect(lines.map((l) => l.id)).toEqual(['fresh']);
  });

  it('длинная лента не растёт бесконечно', () => {
    let lines: FeedLine[] = [];
    for (let i = 0; i < 6000; i++) lines = upsertLine(lines, event(`r${i}`), true, NOW);
    expect(lines.length).toBeLessThanOrEqual(5000);
    expect(lines.at(-1)?.id).toBe('r5999');
  });

  it('время — часы, минуты и секунды', () => {
    expect(formatLineTime(new Date(2026, 10, 3, 9, 5, 7).getTime())).toBe('09:05:07');
  });
});
