import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WHISPER_ENGINE, whisperModel, WHISPER_MODELS, type WhisperInstallError, type WhisperInstallRequest, type WhisperInstallResult, type WhisperModel, type WhisperPlan, type WhisperProgress, type WhisperStatus } from '../../shared/whisper';
import { DownloadFailure, downloadVerified } from './download';
import { buildEngine, type Run } from './whisper-build';
import { whisperPaths } from './whisper';

export interface InstallerDeps {
  /** Папка данных движка: bin/whisper-cli и модели рядом. */
  dir: string;
  platform: string;
  arch: string;
  modelId(): string;
  fetch: typeof fetch;
  run: Run;
  progress?(p: WhisperProgress): void;
  models?: readonly WhisperModel[];
  engine?: { url: string; sha256: string; bytes: number };
}

export interface WhisperInstaller {
  status(): Promise<WhisperStatus>;
  plan(): Promise<WhisperPlan>;
  install(request: WhisperInstallRequest): Promise<WhisperInstallResult>;
}

class InstallFailure extends Error {
  constructor(readonly code: WhisperInstallError) {
    super(code);
  }
}

export function createWhisperInstaller(deps: InstallerDeps): WhisperInstaller {
  const models = deps.models ?? WHISPER_MODELS;
  const engine = deps.engine ?? WHISPER_ENGINE;
  const currentModel = (): WhisperModel => models.find((m) => m.id === deps.modelId()) ?? (whisperModel(deps.modelId()) as WhisperModel);
  let busy = false;

  const canBuild = async (): Promise<boolean> => {
    if (deps.platform !== 'darwin' || (deps.arch !== 'arm64' && deps.arch !== 'x64')) return false;
    // Без Command Line Tools /usr/bin/clang показал бы окно установки: сначала спрашиваем xcode-select.
    return (await deps.run('xcode-select', ['-p'], { timeoutMs: 10_000 })).code === 0;
  };

  const status = async (): Promise<WhisperStatus> => {
    const model = currentModel();
    const paths = whisperPaths(deps.dir, model.id);
    return { engine: existsSync(paths.engine), model: existsSync(join(deps.dir, model.file)), modelId: model.id, canBuild: await canBuild() };
  };

  const download = async (url: string, dest: string, sha256: string, bytes: number, step: WhisperProgress['step']): Promise<void> => {
    try {
      await downloadVerified({ fetch: deps.fetch, url, dest, sha256, bytes, onProgress: (done, total) => deps.progress?.({ step, done, total }) });
    } catch (error) {
      throw new InstallFailure(error instanceof DownloadFailure && error.code === 'checksum' ? 'checksum' : 'download-failed');
    }
  };

  const installEngine = async (): Promise<void> => {
    if (!(await canBuild())) throw new InstallFailure(deps.platform === 'darwin' ? 'no-compiler' : 'unsupported');
    const archive = join(deps.dir, 'engine-source.tar.gz');
    const sourceDir = join(deps.dir, 'engine-source');
    const workDir = join(deps.dir, 'engine-build');
    try {
      await download(engine.url, archive, engine.sha256, engine.bytes, 'engine-download');
      mkdirSync(sourceDir, { recursive: true });
      if ((await deps.run('tar', ['-xzf', archive, '-C', sourceDir, '--strip-components=1'], { timeoutMs: 120_000 })).code !== 0) throw new InstallFailure('build-failed');
      const out = whisperPaths(deps.dir, currentModel().id).engine;
      try {
        await buildEngine({
          sourceDir,
          workDir,
          outFile: out,
          arch: deps.arch,
          run: deps.run,
          onProgress: (done, total) => deps.progress?.({ step: 'engine-build', done, total }),
        });
      } catch {
        throw new InstallFailure('build-failed');
      }
      // Собранное должно запускаться: иначе «движок есть» было бы неправдой.
      if ((await deps.run(out, ['-h'], { timeoutMs: 20_000 })).code !== 0) {
        rmSync(out, { force: true });
        throw new InstallFailure('build-failed');
      }
    } finally {
      rmSync(archive, { force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  };

  return {
    status,
    async plan() {
      const model = currentModel();
      return { status: await status(), engineUrl: engine.url, engineBytes: engine.bytes, modelUrl: model.url, modelBytes: model.bytes };
    },
    async install(request) {
      const model = currentModel();
      const wantEngine = request.engineUrl !== undefined;
      const wantModel = request.modelUrl !== undefined;
      // Скачивается только то, что пользователь видел: адрес в запросе должен совпасть с показанным.
      if ((!wantEngine && !wantModel) || (wantEngine && request.engineUrl !== engine.url) || (wantModel && request.modelUrl !== model.url)) {
        return { ok: false, error: 'not-consented', status: await status() };
      }
      if (busy) return { ok: false, error: 'busy', status: await status() };
      busy = true;
      try {
        if (wantModel) await download(model.url, join(deps.dir, model.file), model.sha256, model.bytes, 'model-download');
        if (wantEngine) await installEngine();
        return { ok: true, status: await status() };
      } catch (error) {
        return { ok: false, error: error instanceof InstallFailure ? error.code : 'download-failed', status: await status() };
      } finally {
        busy = false;
      }
    },
  };
}
