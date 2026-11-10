import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES } from '../../shared/audio';
import type { SttEvent } from '../../shared/stt';
import type { SttConnectionState } from './stt-provider';
import type { Run } from './whisper-build';
import { cleanWhisperOutput, createWhisperProvider, whisperArgs, whisperPaths } from './whisper';

describe('аргументы и пути', () => {
  it('звук со стандартного ввода, язык, без печати, термины одной подсказкой', () => {
    expect(whisperArgs({ model: '/m.bin', language: 'ru', vocabulary: ['дробь', 'Пифагор'], threads: 4 })).toEqual(['-m', '/m.bin', '-f', '-', '-l', 'ru', '-nt', '-np', '-otxt', '-of', '-', '-t', '4', '--prompt', 'дробь, Пифагор']);
    const args = whisperArgs({ model: '/m.bin', language: 'auto', vocabulary: [], threads: 2 });
    expect(args).toContain('auto');
    expect(args).not.toContain('--prompt');
  });
  it('движок и модель лежат в папке данных', () => {
    expect(whisperPaths('/data/whisper', 'base')).toEqual({ engine: '/data/whisper/bin/whisper-cli', model: '/data/whisper/ggml-base.bin' });
  });
  it('служебные метки тишины и шума не становятся репликой', () => {
    expect(cleanWhisperOutput(' Привет, мир.\n')).toBe('Привет, мир.');
    expect(cleanWhisperOutput(' [BLANK_AUDIO]\n')).toBe('');
    expect(cleanWhisperOutput('(музыка)\n Да\n')).toBe('Да');
  });
});

function setup(exists: (path: string) => boolean, run: Run) {
  const finals: SttEvent[] = [];
  const states: SttConnectionState[] = [];
  const provider = createWhisperProvider({ dir: '/data/whisper', modelId: () => 'base', run, exists });
  provider.start({ source: 'teacher', language: 'ru', apiKey: '', vocabulary: ['дробь'] }, { onPartial: () => undefined, onFinal: (e) => finals.push(e), onState: (s) => states.push(s), onConfirmed: () => undefined });
  return { provider, finals, states };
}
const speak = (provider: ReturnType<typeof setup>['provider']) => {
  for (let i = 0; i < 20; i++) provider.send({ pcm: new Int16Array(FRAME_SAMPLES).fill(5), ts: i * 32 });
  provider.finalize();
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('createWhisperProvider', () => {
  it('нет движка — понятный код, запуск не пробуется', async () => {
    let called = false;
    const { states } = setup(() => false, async () => ((called = true), { code: 0, stdout: '' }));
    await settle();
    expect(states[0]).toEqual({ status: 'closed', error: 'engine-missing', fatal: true });
    expect(called).toBe(false);
  });
  it('движок есть, модели нет — model-missing', async () => {
    const { states } = setup((p) => p.endsWith('whisper-cli'), async () => ({ code: 0, stdout: '' }));
    await settle();
    expect(states[0]).toEqual({ status: 'closed', error: 'model-missing', fatal: true });
  });
  it('запускает движок с WAV на стандартном вводе и отдаёт чистый текст', async () => {
    const seen: { command: string; args: string[]; input?: Buffer }[] = [];
    const { provider, finals, states } = setup(() => true, async (command, args, options) => {
      seen.push({ command, args, ...(options?.input ? { input: options.input } : {}) });
      return { code: 0, stdout: ' Здравствуйте, ребята.\n' };
    });
    await settle();
    expect(states[0]).toEqual({ status: 'open' });
    speak(provider);
    await provider.stop();
    expect(seen[0]!.command).toBe('/data/whisper/bin/whisper-cli');
    expect(seen[0]!.args.slice(0, 2)).toEqual(['-m', '/data/whisper/ggml-base.bin']);
    expect(seen[0]!.args).toContain('дробь');
    expect(seen[0]!.input!.subarray(0, 4).toString()).toBe('RIFF');
    expect(finals.map((f) => f.text)).toEqual(['Здравствуйте, ребята.']);
  });
  it('потоков ЦП 2 на звуковой поток, на любом компьютере: замер показал 6,4 с вместо 26–34 с при 8', async () => {
    const seen: string[][] = [];
    const { provider } = setup(() => true, async (_command, args) => {
      seen.push(args);
      return { code: 0, stdout: 'текст' };
    });
    await settle();
    speak(provider);
    await provider.stop();
    expect(seen[0]![seen[0]!.indexOf('-t') + 1]).toBe('2');
  });
  it('движок упал — engine-failed, фатально', async () => {
    const { provider, states } = setup(() => true, async () => ({ code: 1, stdout: '' }));
    await settle();
    speak(provider);
    await provider.stop();
    expect(states.at(-1)).toEqual({ status: 'closed', error: 'engine-failed', fatal: true });
  });
});
