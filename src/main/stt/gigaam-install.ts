import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statfsSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { GIGAAM_LICENSE, GIGAAM_MODEL, gigaamUnpackedBytes, type GigaamInstallError, type GigaamInstallRequest, type GigaamInstallResult, type GigaamPlan, type GigaamProgress, type GigaamSource, type GigaamStatus } from '../../shared/gigaam';
import { DownloadFailure, downloadVerified } from './download';
import type { Run } from './whisper-build';

export interface GigaamInstallerDeps {
  /** Папка данных движка: в ней появляется папка модели. */
  dir: string;
  source?(): GigaamSource;
  fetch: typeof fetch;
  run: Run;
  /** Свободно байт на диске этой папки. null — узнать нельзя, проверку пропускаем: всё равно поймаем ошибку записи. */
  freeBytes?(path: string): number | null;
  progress?(p: GigaamProgress): void;
  createWrite?(path: string): WriteStream;
  /** Итог загрузки: уходит всем окнам, а не только начавшему её. */
  finished?(result: GigaamInstallResult): void;
  /** Движок раз за разом не загружает модель: файлы нужной длины, но считать их готовыми нельзя. */
  engineFailing?(): boolean;
  /** Новая модель на месте: прошлые сбои загрузки к ней не относятся. */
  onInstalled?(): void;
}

export interface GigaamInstaller {
  plan(): GigaamPlan;
  ready(): boolean;
  install(request: GigaamInstallRequest): Promise<GigaamInstallResult>;
  cancel(): void;
}

const UNPACK_TIMEOUT_MS = 300_000;

export const gigaamModelDir = (dir: string, source: GigaamSource = GIGAAM_MODEL): string => join(dir, source.id);

/** Есть все файлы нужной длины. Сумма сверяется при установке: читать 225 МБ на каждый запуск прослушивания незачем. */
export function gigaamModelReady(dir: string, source: GigaamSource = GIGAAM_MODEL): boolean {
  const root = gigaamModelDir(dir, source);
  return source.files.every((file) => {
    try {
      return statSync(join(root, file.name)).size === file.bytes;
    } catch {
      return false;
    }
  });
}

function defaultFreeBytes(path: string): number | null {
  try {
    const stats = statfsSync(path);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

class InstallFailure extends Error {
  constructor(readonly code: GigaamInstallError) {
    super(code);
  }
}

export function createGigaamInstaller(deps: GigaamInstallerDeps): GigaamInstaller {
  const source = () => deps.source?.() ?? GIGAAM_MODEL;
  const freeBytes = deps.freeBytes ?? defaultFreeBytes;
  const ready = () => gigaamModelReady(deps.dir, source());
  const status = (): GigaamStatus => {
    if (!ready()) return { ready: false };
    return deps.engineFailing?.() ? { ready: false, damaged: true } : { ready: true };
  };
  let active: AbortController | null = null;
  let installing: GigaamProgress | null = null;
  let lastResult: GigaamPlan['lastResult'] = null;
  const report = (progress: GigaamProgress) => {
    installing = progress;
    deps.progress?.(progress);
  };

  const finish = (result: GigaamInstallResult): GigaamInstallResult => {
    active = null;
    installing = null;
    lastResult = result.error ? { ok: false, error: result.error } : { ok: true };
    deps.finished?.(result);
    return result;
  };

  const unpack = async (model: GigaamSource, archive: string, temp: string, signal: AbortSignal): Promise<void> => {
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp, { recursive: true });
    const members = model.files.map((file) => `${model.id}/${file.name}`);
    report({ step: 'unpack', done: 0, total: model.files.length });
    const result = await deps.run('tar', ['-xjf', archive, '-C', temp, '--strip-components=1', ...members], { timeoutMs: UNPACK_TIMEOUT_MS });
    if (signal.aborted) throw new InstallFailure('cancelled');
    if (result.code !== 0) throw new InstallFailure('unpack-failed');
    for (const [index, file] of model.files.entries()) {
      const path = join(temp, file.name);
      if (!existsSync(path)) throw new InstallFailure('unpack-failed');
      if ((await fileSha256(path)) !== file.sha256) throw new InstallFailure('checksum');
      report({ step: 'unpack', done: index + 1, total: model.files.length });
    }
  };

  return {
    ready,
    plan: () => {
      const model = source();
      return { status: status(), url: model.url, bytes: model.bytes, unpackedBytes: gigaamUnpackedBytes(model), license: GIGAAM_LICENSE.name, licenseUrl: GIGAAM_LICENSE.url, installing, lastResult };
    },
    async install(request) {
      const model = source();
      // Скачивается только то, что пользователь видел: адрес в запросе должен совпасть с показанным.
      if (request.url !== model.url) return { ok: false, error: 'not-consented', status: status() };
      if (active) return { ok: false, error: 'busy', status: status() };
      const controller = new AbortController();
      active = controller;
      lastResult = null;
      report({ step: 'download', done: 0, total: model.bytes });
      const archive = join(deps.dir, `${model.id}.tar.bz2`);
      const temp = join(deps.dir, `${model.id}.unpacking`);
      const target = gigaamModelDir(deps.dir, model);
      try {
        mkdirSync(deps.dir, { recursive: true });
        // На время распаковки на диске лежат и архив, и модель.
        const free = freeBytes(deps.dir);
        if (free !== null && free < model.bytes + gigaamUnpackedBytes(model)) throw new InstallFailure('no-space');
        await downloadVerified({
          fetch: deps.fetch,
          url: model.url,
          dest: archive,
          sha256: model.sha256,
          bytes: model.bytes,
          signal: controller.signal,
          onProgress: (done, total) => report({ step: 'download', done, total }),
          ...(deps.createWrite ? { createWrite: deps.createWrite } : {}),
        });
        await unpack(model, archive, temp, controller.signal);
        // Модель появляется разом: половинной папки движок не увидит.
        rmSync(target, { recursive: true, force: true });
        renameSync(temp, target);
        deps.onInstalled?.();
        return finish({ ok: true, status: status() });
      } catch (error) {
        const code = error instanceof InstallFailure || error instanceof DownloadFailure ? error.code : 'unpack-failed';
        return finish({ ok: false, error: code, status: status() });
      } finally {
        rmSync(archive, { force: true });
        rmSync(temp, { recursive: true, force: true });
      }
    },
    cancel: () => active?.abort(),
  };
}
