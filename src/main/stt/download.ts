import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';

export type DownloadError = 'download-failed' | 'checksum' | 'cancelled' | 'no-space';

export class DownloadFailure extends Error {
  constructor(readonly code: DownloadError) {
    super(code);
  }
}

export interface DownloadOptions {
  fetch: typeof fetch;
  url: string;
  dest: string;
  sha256: string;
  bytes: number;
  onProgress?(done: number, total: number): void;
  signal?: AbortSignal;
  createWrite?(path: string): WriteStream;
}

const MAX_REDIRECTS = 5;
const PROGRESS_MS = 250;

const isNoSpace = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC';

/** Скачивает во временный файл и ставит на место только при совпадении суммы. Хвоста не оставляет. */
export async function downloadVerified(o: DownloadOptions): Promise<void> {
  const part = `${o.dest}.part`;
  try {
    let target = o.url;
    let response: Response | null = null;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      response = await o.fetch(target, { redirect: 'manual', ...(o.signal ? { signal: o.signal } : {}) });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get('location');
      const next = location ? new URL(location, target) : null;
      // Дальше только по https: сумма проверяется в любом случае, но открытый канал — лишний риск.
      if (!next || next.protocol !== 'https:' || hops === MAX_REDIRECTS) throw new DownloadFailure('download-failed');
      target = next.href;
    }
    if (!response?.ok || !response.body) throw new DownloadFailure('download-failed');
    mkdirSync(dirname(o.dest), { recursive: true });
    const hash = createHash('sha256');
    const out = (o.createWrite ?? createWriteStream)(part);
    // Ошибка записи (кончился диск) приходит событием: без обработчика она уронила бы весь main.
    let writeError: unknown = null;
    let wake: () => void = () => undefined;
    out.on('error', (error) => {
      writeError = error;
      wake();
    });
    let done = 0;
    let reportedAt = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        done += chunk.length;
        // Ответ заметно больше заявленного — это не та вещь, которую мы согласились качать.
        if (done > o.bytes * 1.05) throw new DownloadFailure('download-failed');
        hash.update(chunk);
        if (!out.write(chunk) && !writeError) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            out.once('drain', resolve);
          });
        }
        if (writeError) throw writeError;
        if (Date.now() - reportedAt > PROGRESS_MS) {
          reportedAt = Date.now();
          o.onProgress?.(done, o.bytes);
        }
      }
    } finally {
      await new Promise<void>((resolve) => {
        if (out.destroyed) resolve();
        else out.end(() => resolve());
      });
    }
    if (writeError) throw writeError;
    if (hash.digest('hex') !== o.sha256) throw new DownloadFailure('checksum');
    renameSync(part, o.dest);
    o.onProgress?.(done, o.bytes);
  } catch (error) {
    if (error instanceof DownloadFailure) throw error;
    if (o.signal?.aborted) throw new DownloadFailure('cancelled');
    if (isNoSpace(error)) throw new DownloadFailure('no-space');
    throw new DownloadFailure('download-failed');
  } finally {
    rmSync(part, { force: true });
  }
}
