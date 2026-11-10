import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFrameAssembler, createLevelGate, levelFromPcm, readWav } from './pcm';

describe('levelFromPcm', () => {
  it('тишина — 0, полная шкала — 1', () => {
    expect(levelFromPcm(new Int16Array(512))).toBe(0);
    expect(levelFromPcm(new Int16Array(512).fill(32767))).toBeCloseTo(1, 2);
  });
  it('-30 дБ (амплитуда 1036) — середина шкалы от -60 до 0 дБ', () => {
    expect(levelFromPcm(new Int16Array(512).fill(1036))).toBeCloseTo(0.5, 2);
  });
  it('тише -60 дБ — 0', () => {
    expect(levelFromPcm(new Int16Array(512).fill(10))).toBe(0);
  });
});

describe('createLevelGate', () => {
  it('пропускает только смену шага, у каждого источника свой счёт', () => {
    const gate = createLevelGate(10);
    expect(gate({ source: 'teacher', level: 0.51 })).toEqual({ source: 'teacher', level: 0.5 });
    expect(gate({ source: 'teacher', level: 0.53 })).toBeNull();
    expect(gate({ source: 'student', level: 0.53 })).toEqual({ source: 'student', level: 0.5 });
    expect(gate({ source: 'teacher', level: 0.61 })).toEqual({ source: 'teacher', level: 0.6 });
  });
  it('ноль после звука доходит: на стопе индикатор не должен застыть', () => {
    const gate = createLevelGate();
    gate({ source: 'teacher', level: 0.5 });
    expect(gate({ source: 'teacher', level: 0 })).toEqual({ source: 'teacher', level: 0 });
    expect(gate({ source: 'teacher', level: 0 })).toBeNull();
  });
});

describe('createFrameAssembler', () => {
  it('собирает кадры ровно по размеру и хранит остаток до следующего куска', () => {
    const frames: number[][] = [];
    const push = createFrameAssembler(4, (f) => frames.push([...f]));
    push(Int16Array.from([1, 2, 3]));
    expect(frames).toEqual([]);
    push(Int16Array.from([4, 5, 6, 7, 8, 9]));
    expect(frames).toEqual([[1, 2, 3, 4], [5, 6, 7, 8]]);
    push(Int16Array.from([10, 11, 12]));
    expect(frames).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12]]);
  });
});

describe('readWav', () => {
  it('читает образец из e2e/fixtures: 5 с тишины 16 кГц моно', () => {
    const wav = readWav(readFileSync(join(process.cwd(), 'e2e/fixtures/silence-16k.wav')));
    expect(wav.sampleRate).toBe(16000);
    expect(wav.channels).toBe(1);
    expect(wav.pcm.length).toBe(80000);
  });
});
