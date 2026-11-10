import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import { GIGAAM_MAX_CHUNK_SEC } from '../stt/gigaam';
import { gigaamRecognizerConfig } from '../stt/gigaam-recognizer';
import { createAudioService, type CaptureBackend } from './audio-service';
import { createGainControl, type GainOptions } from './gain';
import { readWav } from './pcm';
import { createVad, type Vad } from './vad';

// Настоящие Silero и GigaAM на записях замера: цепочка та же, что в приложении, до деления на чанки включительно.
// LP_GAIN_REAL=<манифест|synthetic> LP_GIGAAM_REAL_DIR=<папка модели> LP_GAIN_OUT=<файл> npx vitest run src/main/audio/gain-real.test.ts
const MANIFEST = process.env.LP_GAIN_REAL;
const MODEL = process.env.LP_GIGAAM_REAL_DIR;
const OUT = process.env.LP_GAIN_OUT;
const FLUSH_MS = 300;
const MAX_CHUNK_SEC = Number(process.env.LP_GAIN_MAX_CHUNK ?? GIGAAM_MAX_CHUNK_SEC);
const SILERO = join(process.cwd(), 'resources', 'vad', 'silero_vad.onnx');

function overrides(): Partial<GainOptions> | null {
  const raw = process.env.LP_GAIN_OPTIONS ?? '{}';
  return raw === 'off' ? null : (JSON.parse(raw) as Partial<GainOptions>);
}

/** Настоящий AudioService: кадры идут через усиление и детектор, отметка времени считается по кадрам, а не по часам. */
async function speechFrames(pcm: Int16Array, gainOptions: Partial<GainOptions> | null, vad: Vad): Promise<{ frames: Int16Array[]; ts: number[] }> {
  let processed = 0;
  let push: (source: 'teacher' | 'student', pcm: Int16Array) => void = () => undefined;
  const capture: CaptureBackend = {
    listDevices: async () => [],
    startDevice: async () => undefined,
    startLoopback: async () => undefined,
    stop: async () => undefined,
    onPcm: (cb) => {
      push = cb;
    },
    onEnded: () => undefined,
    dispose: () => undefined,
  };
  const counting: Vad = {
    process: async (frame) => {
      const result = await vad.process(frame);
      processed++;
      return result;
    },
    reset: () => vad.reset(),
  };
  const audio = createAudioService({
    platform: 'darwin',
    capture,
    systemAudio: () => null,
    permission: () => 'granted',
    askMicrophone: async () => true,
    createVad: async () => counting,
    now: () => (processed * FRAME_SAMPLES * 1000) / SAMPLE_RATE,
    ...(gainOptions === null ? { createGain: () => null } : { createGain: () => createGainControl(gainOptions) }),
  });
  const frames: Int16Array[] = [];
  const ts: number[] = [];
  audio.onFrame((frame) => {
    frames.push(frame.pcm);
    ts.push(frame.ts);
  });
  await audio.start({ system: false });
  // Хвост длиннее удержания детектора: иначе последняя фраза запомнилась бы незакрытой.
  push('teacher', pcm);
  const expected = Math.floor(pcm.length / FRAME_SAMPLES);
  while (processed < expected) await new Promise((resolve) => setImmediate(resolve));
  await audio.stop();
  return { frames, ts };
}

/** Деление как в batch-provider и stt-service: пауза дольше FLUSH_MS или предельная длина закрывают чанк. */
function toChunks(frames: Int16Array[], ts: number[]): Int16Array[] {
  const chunks: Int16Array[][] = [];
  let current: Int16Array[] = [];
  let samples = 0;
  let expected = 0;
  frames.forEach((frame, i) => {
    const at = ts[i] as number;
    if (current.length > 0 && at - expected > FLUSH_MS) {
      chunks.push(current);
      current = [];
      samples = 0;
    }
    current.push(frame);
    samples += frame.length;
    expected = at + (frame.length / SAMPLE_RATE) * 1000;
    if (samples >= MAX_CHUNK_SEC * SAMPLE_RATE) {
      chunks.push(current);
      current = [];
      samples = 0;
    }
  });
  if (current.length > 0) chunks.push(current);
  return chunks.map((parts) => {
    const out = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  });
}

function noise(seconds: number, peak: number, kind: 'white' | 'pink' | 'hum' | 'clicks'): Int16Array {
  const out = new Int16Array(seconds * SAMPLE_RATE);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let seed = 20261104;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32;
    return seed / 2 ** 31 - 1;
  };
  for (let i = 0; i < out.length; i++) {
    const white = random();
    b0 = 0.99765 * b0 + white * 0.099046;
    b1 = 0.963 * b1 + white * 0.2965164;
    b2 = 0.57 * b2 + white * 1.0526913;
    // Щелчки, как у клавиатуры: 5 мс затухающего шума раз в 300 мс поверх слабого шипения.
    const click = i % 4800 < 80 ? white * (1 - (i % 4800) / 80) : white * 0.01;
    const value = kind === 'white' ? white : kind === 'pink' ? (b0 + b1 + b2 + white * 0.1848) / 3.5 : kind === 'hum' ? Math.sin((2 * Math.PI * 100 * i) / SAMPLE_RATE) : click;
    out[i] = Math.round(value * peak);
  }
  return out;
}

describe.skipIf(!MANIFEST)('усиление на настоящих записях', () => {
  it('гонит записи через Silero и пишет гипотезы GigaAM', { timeout: 3_600_000 }, async () => {
    const vad = await createVad({ modelPath: SILERO });
    const options = overrides();
    if (MANIFEST === 'synthetic') {
      const fixtures = ['silence-16k.wav', 'room-noise-16k.wav'].map((name) => ({ name, pcm: readWav(readFileSync(join(process.cwd(), 'e2e', 'fixtures', name))).pcm }));
      const synth = (['white', 'pink', 'hum', 'clicks'] as const).flatMap((kind) => [10, 30, 100, 300, 1000, 3000].map((peak) => ({ name: `${kind}-${peak}`, pcm: noise(30, peak, kind) })));
      const report: Record<string, { speechSec: number; totalSec: number }> = {};
      for (const { name, pcm } of [...fixtures, ...synth]) {
        vad.reset();
        const { frames } = await speechFrames(pcm, options, vad);
        report[name] = { speechSec: Math.round((frames.length * FRAME_SAMPLES * 10) / SAMPLE_RATE) / 10, totalSec: Math.round(pcm.length / SAMPLE_RATE) };
      }
      if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 1));
      expect(Object.keys(report).length).toBeGreaterThan(0);
      return;
    }
    const manifest = JSON.parse(readFileSync(MANIFEST as string, 'utf8')) as { id: string; text: string; wav: string; scale?: number }[];
    const require = createRequire(import.meta.url);
    const sherpa = require('sherpa-onnx-node') as { OfflineRecognizer: new (config: unknown) => { createStream(): { acceptWaveform(w: unknown): void }; decode(s: unknown): void; getResult(s: unknown): { text: string } } };
    if (!MODEL || !existsSync(MODEL)) throw new Error('LP_GIGAAM_REAL_DIR не задан');
    const recognizer = new sherpa.OfflineRecognizer(gigaamRecognizerConfig(MODEL, 2));
    const out: { id: string; ref: string; hyp: string; chunks: number; seconds: number }[] = [];
    for (const item of manifest) {
      const { pcm } = readWav(readFileSync(item.wav));
      const scaled = item.scale === undefined ? pcm : pcm.map((v) => Math.round(v * (item.scale as number)));
      vad.reset();
      const { frames, ts } = await speechFrames(Int16Array.from(scaled), options, vad);
      const chunks = toChunks(frames, ts);
      const parts: string[] = [];
      for (const chunk of chunks) {
        const samples = Float32Array.from(chunk, (v) => v / 32768);
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
        recognizer.decode(stream);
        parts.push(recognizer.getResult(stream).text.trim());
      }
      out.push({ id: item.id, ref: item.text, hyp: parts.join(' ').trim(), chunks: chunks.length, seconds: (frames.length * FRAME_SAMPLES) / SAMPLE_RATE });
    }
    if (OUT) writeFileSync(OUT, JSON.stringify(out));
    expect(out.length).toBe(manifest.length);
  });
});
