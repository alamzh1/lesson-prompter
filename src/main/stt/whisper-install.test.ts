import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WhisperModel } from '../../shared/whisper';
import { createWhisperInstaller, type InstallerDeps } from './whisper-install';
import { buildEngine, planBuild, type Run } from './whisper-build';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MODEL_BYTES = Buffer.from('это не настоящая модель, а проверочные байты');
const TAR_BYTES = Buffer.from('это не настоящий архив');
const MODEL: WhisperModel = { id: 'base', label: 'base', file: 'ggml-base.bin', url: 'https://models.example/ggml-base.bin', sha256: sha(MODEL_BYTES), bytes: MODEL_BYTES.length };
const ENGINE = { url: 'https://src.example/whisper.tar.gz', sha256: sha(TAR_BYTES), bytes: TAR_BYTES.length };

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lp-whisper-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Route = { status: number; body?: Buffer; location?: string };
function fakeFetch(routes: Record<string, Route>): { fetch: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const impl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    asked.push(url);
    const route = routes[url];
    if (!route) return new Response(null, { status: 404 });
    return new Response(route.body ? new Uint8Array(route.body) : null, { status: route.status, headers: route.location ? { location: route.location } : {} });
  };
  return { fetch: impl as typeof fetch, asked };
}

function deps(routes: Record<string, Route>, extra: Partial<InstallerDeps> = {}) {
  const net = fakeFetch(routes);
  const commands: string[] = [];
  const run: Run = async (command, args) => {
    commands.push(`${command} ${args.join(' ')}`);
    if (command === 'xcode-select') return { code: 0, stdout: '/Library/Developer/CommandLineTools\n' };
    if (command === 'tar') {
      const target = args[args.indexOf('-C') + 1]!;
      mkdirSync(target, { recursive: true });
      return { code: 0, stdout: '' };
    }
    if (command === 'clang++' && args.includes('-o') && !args.includes('-c')) writeFileSync(args[args.indexOf('-o') + 1]!, 'binary');
    return { code: 0, stdout: '' };
  };
  const installer = createWhisperInstaller({ dir, platform: 'darwin', arch: 'arm64', modelId: () => 'base', fetch: net.fetch, run, models: [MODEL], engine: ENGINE, ...extra });
  return { installer, asked: net.asked, commands };
}

describe('план и состояние', () => {
  it('показывает адреса и размеры; пока ничего нет — движка и модели нет', async () => {
    const { installer } = deps({});
    const plan = await installer.plan();
    expect(plan).toMatchObject({ engineUrl: ENGINE.url, modelUrl: MODEL.url, engineBytes: ENGINE.bytes, modelBytes: MODEL.bytes });
    expect(plan.status).toEqual({ engine: false, model: false, modelId: 'base', canBuild: true });
  });
  it('без Command Line Tools или не на macOS собрать нельзя, это видно в состоянии', async () => {
    const none: Run = async () => ({ code: 1, stdout: '' });
    expect((await deps({}, { run: none }).installer.status()).canBuild).toBe(false);
    expect((await deps({}, { platform: 'win32' }).installer.status()).canBuild).toBe(false);
  });
});

describe('согласие', () => {
  it('без адреса, который видел пользователь, не скачивается ничего', async () => {
    const { installer, asked } = deps({});
    expect((await installer.install({})).error).toBe('not-consented');
    expect((await installer.install({ modelUrl: 'https://evil.example/ggml-base.bin' })).error).toBe('not-consented');
    expect((await installer.install({ engineUrl: 'https://evil.example/x.tgz', modelUrl: MODEL.url })).error).toBe('not-consented');
    expect(asked).toEqual([]);
  });
});

describe('модель', () => {
  it('скачивается, проверяется контрольной суммой и только потом становится на место', async () => {
    const { installer, asked } = deps({ [MODEL.url]: { status: 200, body: MODEL_BYTES } });
    const result = await installer.install({ modelUrl: MODEL.url });
    expect(result).toMatchObject({ ok: true, status: { model: true } });
    expect(asked).toEqual([MODEL.url]);
    expect(readFileSync(join(dir, MODEL.file))).toEqual(MODEL_BYTES);
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
  });
  it('неверная сумма — файла нет, ни модели, ни остатков', async () => {
    const { installer } = deps({ [MODEL.url]: { status: 200, body: Buffer.from('подмена') } });
    const result = await installer.install({ modelUrl: MODEL.url });
    expect(result).toMatchObject({ ok: false, error: 'checksum', status: { model: false } });
    expect(readdirSync(dir)).toEqual([]);
  });
  it('перенаправление на https идёт дальше, на http — отказ', async () => {
    const ok = deps({ [MODEL.url]: { status: 302, location: 'https://cdn.example/m.bin' }, 'https://cdn.example/m.bin': { status: 200, body: MODEL_BYTES } });
    expect((await ok.installer.install({ modelUrl: MODEL.url })).ok).toBe(true);
    const bad = deps({ [MODEL.url]: { status: 302, location: 'http://cdn.example/m.bin' } });
    expect((await bad.installer.install({ modelUrl: MODEL.url })).error).toBe('download-failed');
    expect(bad.asked).toEqual([MODEL.url]);
  });
  it('ошибка сервера — download-failed', async () => {
    const { installer } = deps({ [MODEL.url]: { status: 500 } });
    expect((await installer.install({ modelUrl: MODEL.url })).error).toBe('download-failed');
  });
});

describe('движок', () => {
  it('скачивается, проверяется, распаковывается и собирается; рабочие каталоги убраны', async () => {
    const { installer, commands } = deps({ [ENGINE.url]: { status: 200, body: TAR_BYTES } });
    const result = await installer.install({ engineUrl: ENGINE.url });
    expect(result).toMatchObject({ ok: true, status: { engine: true } });
    expect(existsSync(join(dir, 'bin', 'whisper-cli'))).toBe(true);
    expect(commands.some((c) => c.startsWith('tar -xzf'))).toBe(true);
    expect(commands.filter((c) => c.startsWith('clang')).length).toBeGreaterThan(20);
    expect(readdirSync(dir)).toEqual(['bin']);
  });
  it('без компилятора ничего не скачивается', async () => {
    const none: Run = async () => ({ code: 1, stdout: '' });
    const { installer, asked } = deps({ [ENGINE.url]: { status: 200, body: TAR_BYTES } }, { run: none });
    expect((await installer.install({ engineUrl: ENGINE.url })).error).toBe('no-compiler');
    expect(asked).toEqual([]);
  });
  it('неверная сумма архива — сборка не начинается', async () => {
    const { installer, commands } = deps({ [ENGINE.url]: { status: 200, body: Buffer.from('подмена') } });
    expect((await installer.install({ engineUrl: ENGINE.url })).error).toBe('checksum');
    expect(commands.some((c) => c.startsWith('clang'))).toBe(false);
  });
  it('сбой компилятора — build-failed, движка нет', async () => {
    const failing: Run = async (command, args) => (command === 'clang' ? { code: 1, stdout: '' } : command === 'tar' ? (mkdirSync(args[args.indexOf('-C') + 1]!, { recursive: true }), { code: 0, stdout: '' }) : { code: 0, stdout: '/x' });
    const { installer } = deps({ [ENGINE.url]: { status: 200, body: TAR_BYTES } }, { run: failing });
    const result = await installer.install({ engineUrl: ENGINE.url });
    expect(result).toMatchObject({ ok: false, error: 'build-failed', status: { engine: false } });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('план сборки', () => {
  it('одни Command Line Tools: clang без cmake, только CPU; архитектура выбирает набор файлов и флаг', () => {
    const arm = planBuild('/src', '/work', 'arm64');
    expect(arm.jobs.every((j) => j.command === 'clang' || j.command === 'clang++')).toBe(true);
    expect(arm.jobs.some((j) => j.args.some((a) => a.endsWith('src/whisper.cpp')))).toBe(true);
    expect(arm.jobs.some((j) => j.args.some((a) => a.includes('/arch/arm/')))).toBe(true);
    expect(arm.jobs[0]!.args).toContain('-mcpu=native');
    expect(planBuild('/src', '/work', 'x64').jobs[0]!.args).toContain('-march=native');
    expect(arm.jobs.flatMap((j) => j.args).some((a) => /metal|cuda|vulkan/i.test(a))).toBe(false);
    expect(arm.link.args.at(-1)).toBe('/work/whisper-cli');
  });
  it('buildEngine отдаёт ошибку при сбое линковки', async () => {
    const run: Run = async (command, args) => ({ code: command === 'clang++' && !args.includes('-c') ? 1 : 0, stdout: '' });
    await expect(buildEngine({ sourceDir: dir, workDir: join(dir, 'w'), outFile: join(dir, 'o', 'cli'), arch: 'arm64', run })).rejects.toThrow('link');
    expect(existsSync(join(dir, 'w'))).toBe(false);
  });
});
