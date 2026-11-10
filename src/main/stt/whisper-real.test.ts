import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES } from '../../shared/audio';
import { WHISPER_ENGINE, WHISPER_MODELS } from '../../shared/whisper';
import type { SttEvent } from '../../shared/stt';
import { spawnRun, createWhisperProvider } from './whisper';
import { createWhisperInstaller } from './whisper-install';

// Настоящая сборка движка из исходников и распознавание образца. Выключено по умолчанию: долго и нужны файлы.
// LP_WHISPER_REAL_DIR — папка с исходниками движка (engine.tgz) и моделью ggml-tiny.bin, скачанными заранее.
const source = process.env.LP_WHISPER_REAL_DIR;

describe.skipIf(!source)('настоящий whisper.cpp на этом компьютере', () => {
  it('собирается одними Command Line Tools и распознаёт записанный образец', async () => {
    const data = mkdtempSync(join(tmpdir(), 'lp-whisper-real-'));
    try {
      const tiny = WHISPER_MODELS.find((m) => m.id === 'tiny')!;
      const files: Record<string, string> = { [WHISPER_ENGINE.url]: join(source!, 'engine.tgz'), [tiny.url]: join(source!, 'ggml-tiny.bin') };
      const localFetch = (async (input: string | URL | Request) => new Response(new Uint8Array(readFileSync(files[String(input)]!)), { status: 200 })) as typeof fetch;
      const installer = createWhisperInstaller({ dir: data, platform: process.platform, arch: process.arch, modelId: () => 'tiny', fetch: localFetch, run: spawnRun });
      const result = await installer.install({ engineUrl: WHISPER_ENGINE.url, modelUrl: tiny.url });
      expect(result).toMatchObject({ ok: true, status: { engine: true, model: true } });

      const wav = readFileSync(join(process.cwd(), 'e2e', 'fixtures', 'speech-en-16k.wav'));
      const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length - (wav.length % 2)));
      const finals: SttEvent[] = [];
      const provider = createWhisperProvider({ dir: data, modelId: () => 'tiny' });
      provider.start({ source: 'teacher', language: 'en', apiKey: '' }, { onPartial: () => undefined, onFinal: (e) => finals.push(e), onState: () => undefined, onConfirmed: () => undefined });
      for (let i = 0; i + FRAME_SAMPLES <= pcm.length; i += FRAME_SAMPLES) provider.send({ pcm: pcm.slice(i, i + FRAME_SAMPLES), ts: i / 16 });
      provider.finalize();
      await provider.stop();
      expect(finals.map((f) => f.text).join(' ').toLowerCase()).toContain('denominator');
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  }, 300_000);
});
