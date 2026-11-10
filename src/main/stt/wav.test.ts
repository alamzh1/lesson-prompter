import { describe, expect, it } from 'vitest';
import { pcmToWav } from './wav';

describe('pcmToWav', () => {
  it('заголовок RIFF/WAVE, моно 16 бит, размеры по формату', () => {
    const wav = pcmToWav(Int16Array.from([1, -2, 3]), 16000);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.subarray(8, 12).toString()).toBe('WAVE');
    expect(wav.readUInt32LE(4)).toBe(36 + 6);
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // моно
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(28)).toBe(32000); // байт в секунду
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString()).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(6);
    expect([wav.readInt16LE(44), wav.readInt16LE(46), wav.readInt16LE(48)]).toEqual([1, -2, 3]);
    expect(wav.length).toBe(50);
  });
});
