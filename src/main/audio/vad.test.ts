import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES } from '../../shared/audio';
import { readWav } from './pcm';
import { createSpeechHysteresis, createVad } from './vad';

const MODEL = join(process.cwd(), 'resources/vad/silero_vad.onnx');

function frames(file: string): Int16Array[] {
  const { pcm } = readWav(readFileSync(join(process.cwd(), 'e2e/fixtures', file)));
  const out: Int16Array[] = [];
  for (let i = 0; i + FRAME_SAMPLES <= pcm.length; i += FRAME_SAMPLES) out.push(pcm.subarray(i, i + FRAME_SAMPLES));
  return out;
}

async function speechShare(file: string): Promise<number> {
  const vad = await createVad({ modelPath: MODEL });
  let speech = 0;
  const all = frames(file);
  for (const frame of all) if (await vad.process(frame)) speech++;
  return speech / all.length;
}

describe('Silero VAD на записанных образцах', () => {
  it('русская речь проходит', async () => {
    expect(await speechShare('speech-ru-16k.wav')).toBeGreaterThan(0.6);
  });
  it('английская речь проходит', async () => {
    expect(await speechShare('speech-en-16k.wav')).toBeGreaterThan(0.6);
  });
  it('цифровая тишина не проходит ни одним кадром', async () => {
    expect(await speechShare('silence-16k.wav')).toBe(0);
  });
  it('тихий шум комнаты не проходит ни одним кадром', async () => {
    expect(await speechShare('room-noise-16k.wav')).toBe(0);
  });
  it('reset забывает речь: сразу после неё тишина не считается речью', async () => {
    const vad = await createVad({ modelPath: MODEL });
    for (const frame of frames('speech-ru-16k.wav').slice(0, 60)) await vad.process(frame);
    vad.reset();
    expect(await vad.process(new Int16Array(FRAME_SAMPLES))).toBe(false);
  });
  it('нет файла модели — отказ, а не тихая работа без детектора', async () => {
    await expect(createVad({ modelPath: join(process.cwd(), 'нет-такого.onnx') })).rejects.toThrow();
  });
});

describe('createSpeechHysteresis', () => {
  it('включается на пороге, держится на паузах внутри речи, выключается после долгой тишины', () => {
    const gate = createSpeechHysteresis({ threshold: 0.5, negativeThreshold: 0.35, hangFrames: 3 });
    expect(gate(0.4)).toBe(false);
    expect(gate(0.9)).toBe(true);
    // Между порогами — ещё речь, счётчик тишины не идёт.
    expect(gate(0.4)).toBe(true);
    expect(gate(0.1)).toBe(true);
    expect(gate(0.1)).toBe(true);
    // Вернулась речь: счётчик сброшен.
    expect(gate(0.8)).toBe(true);
    expect(gate(0.1)).toBe(true);
    expect(gate(0.1)).toBe(true);
    expect(gate(0.1)).toBe(true);
    expect(gate(0.1)).toBe(false);
  });
});
