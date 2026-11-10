import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { whisperModel } from '../../shared/whisper';
import { createBatchProvider, SttFailure, type BatchTranscriber } from './batch-provider';
import type { SttProvider } from './stt-provider';
import type { Run } from './whisper-build';

/**
 * Потоков ЦП на один звуковой поток. Источников два, поэтому занято 4 потока. Больше не значит быстрее:
 * при 8 на источник small отставал на 26–34 с, при 2 итог приходит за 6,4 с (docs/stt-benchmark.md).
 */
export const WHISPER_THREADS = 2;

export function whisperPaths(dir: string, modelId: string): { engine: string; model: string } {
  return { engine: join(dir, 'bin', 'whisper-cli'), model: join(dir, whisperModel(modelId).file) };
}

/** Звук идёт на стандартный ввод, текст — на стандартный вывод (-otxt -of -): на диск ничего не попадает. */
export function whisperArgs(o: { model: string; language: string; vocabulary: string[]; threads: number }): string[] {
  const args = ['-m', o.model, '-f', '-', '-l', o.language, '-nt', '-np', '-otxt', '-of', '-', '-t', String(o.threads)];
  if (o.vocabulary.length > 0) args.push('--prompt', o.vocabulary.join(', '));
  return args;
}

/** На тишине и шуме движок пишет метки вроде [BLANK_AUDIO] или (музыка): это не речь. */
export function cleanWhisperOutput(stdout: string): string {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^[[(].*[\])]$/.test(line))
    .join(' ');
}

/** Запуск процесса: ошибка запуска — код 127, время вышло — код 124. Вывод ошибок наружу не идёт. */
export const spawnRun: Run = (command, args, options = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(124);
    }, options.timeoutMs ?? 120_000);
    child.on('error', () => done(127));
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stdin.on('error', () => undefined);
    child.on('close', (code) => done(code ?? 1));
    child.stdin.end(options.input);
  });

export function createWhisperProvider(o: { dir: string; modelId: () => string; run?: Run; exists?: (path: string) => boolean }): SttProvider {
  const run = o.run ?? spawnRun;
  const exists = o.exists ?? existsSync;
  const transcriber: BatchTranscriber = {
    precheck() {
      const paths = whisperPaths(o.dir, o.modelId());
      if (!exists(paths.engine)) return new SttFailure('engine-missing', true);
      if (!exists(paths.model)) return new SttFailure('model-missing', true);
      return null;
    },
    async transcribe(wav, context) {
      const paths = whisperPaths(o.dir, o.modelId());
      const result = await run(paths.engine, whisperArgs({ model: paths.model, language: context.language, vocabulary: context.vocabulary, threads: WHISPER_THREADS }), { input: wav, timeoutMs: 120_000 });
      if (result.code !== 0) throw new SttFailure('engine-failed', true);
      return cleanWhisperOutput(result.stdout);
    },
  };
  return createBatchProvider(transcriber);
}
