import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GIGAAM_MODEL, type GigaamProgress, type GigaamSource } from '../../shared/gigaam';
import { createGigaamInstaller, gigaamModelDir, gigaamModelReady, type GigaamInstallerDeps } from './gigaam-install';
import { spawnRun } from './whisper';

// Весь путь загрузки на настоящем http-сервере, настоящем архиве и настоящем tar. Сеть наружу не нужна.
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const CONTENTS: Record<string, string> = { 'encoder.int8.onnx': 'кодер'.repeat(2000), 'decoder.onnx': 'декодер', 'joiner.onnx': 'джойнер', 'tokens.txt': 'а 0\nб 1\n', LICENSE: 'MIT' };

let work = '';
let dir = '';
let archive: Buffer;
let source: GigaamSource;
let server: Server | null = null;
let base = '';
let handler: (url: string, res: import('node:http').ServerResponse) => void;

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), 'lp-gigaam-'));
  dir = join(work, 'data');
  const root = join(work, 'src', 'model-id');
  mkdirSync(root, { recursive: true });
  for (const [name, text] of Object.entries(CONTENTS)) writeFileSync(join(root, name), text);
  writeFileSync(join(root, 'лишний.txt'), 'не нужен');
  execFileSync('tar', ['-cjf', join(work, 'model.tar.bz2'), '-C', join(work, 'src'), 'model-id']);
  archive = readFileSync(join(work, 'model.tar.bz2'));
  server = createServer((req, res) => handler(req.url ?? '', res));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
  source = {
    id: 'model-id',
    url: `${base}/model.tar.bz2`,
    sha256: sha(archive),
    bytes: archive.length,
    files: Object.entries(CONTENTS).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) })),
  };
  handler = (url, res) => {
    if (url === '/model.tar.bz2') {
      res.writeHead(200, { 'content-length': String(archive.length) });
      res.end(archive);
    } else {
      res.writeHead(404);
      res.end();
    }
  };
});
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  server = null;
  rmSync(work, { recursive: true, force: true });
});

function installer(extra: Partial<GigaamInstallerDeps> = {}) {
  const progress: GigaamProgress[] = [];
  const asked: string[] = [];
  const impl = createGigaamInstaller({
    dir,
    source: () => source,
    fetch: ((input: string, init?: RequestInit) => {
      asked.push(String(input));
      return fetch(input, init);
    }) as typeof fetch,
    run: spawnRun,
    freeBytes: () => 10 ** 12,
    progress: (p) => progress.push(p),
    ...extra,
  });
  return { impl, progress, asked };
}
const leftovers = () => (existsSync(dir) ? readdirSync(dir) : []);

describe('установка модели GigaAM', () => {
  it('закреплённый источник: адрес GitHub sherpa-onnx по https, сумма из GitHub API', () => {
    expect(GIGAAM_MODEL.url).toMatch(/^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/asr-models\//);
    expect(GIGAAM_MODEL.sha256).toBe('20a439491904b839f35eb8efaa3d99cbfaaad0c6dcba22d06ff218bb0056772d');
    expect(GIGAAM_MODEL.bytes).toBe(167_388_020);
    expect(GIGAAM_MODEL.files.map((f) => f.name)).toEqual(['encoder.int8.onnx', 'decoder.onnx', 'joiner.onnx', 'tokens.txt', 'LICENSE']);
  });

  it('план показывает адрес, размер и лицензию; без согласия сеть не трогается', async () => {
    const { impl, asked } = installer();
    const plan = impl.plan();
    expect(plan).toMatchObject({ url: source.url, bytes: source.bytes, license: 'MIT', status: { ready: false } });
    expect(plan.licenseUrl).toMatch(/salute-developers\/GigaAM/);
    expect((await impl.install({})).error).toBe('not-consented');
    expect((await impl.install({ url: 'https://evil.example/model.tar.bz2' })).error).toBe('not-consented');
    expect(asked).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  it('весь путь: скачал, сверил, распаковал только нужное, поставил разом, архива не осталось', async () => {
    const { impl, progress, asked } = installer();
    const result = await impl.install({ url: source.url });
    expect(result).toEqual({ ok: true, status: { ready: true } });
    expect(asked).toEqual([source.url]);
    const model = gigaamModelDir(dir, source);
    expect(readdirSync(model).sort()).toEqual(Object.keys(CONTENTS).sort());
    expect(readFileSync(join(model, 'tokens.txt'), 'utf8')).toBe(CONTENTS['tokens.txt']);
    expect(leftovers()).toEqual(['model-id']);
    expect(gigaamModelReady(dir, source)).toBe(true);
    expect(progress.some((p) => p.step === 'download' && p.done === archive.length && p.total === archive.length)).toBe(true);
    expect(progress.at(-1)?.step).toBe('unpack');
  });

  it('повторная установка поверх готовой модели не нужна: статус честный, файл не той длины считается отсутствующим', async () => {
    const { impl } = installer();
    await impl.install({ url: source.url });
    expect(impl.plan().status.ready).toBe(true);
    writeFileSync(join(gigaamModelDir(dir, source), 'decoder.onnx'), 'x');
    expect(impl.plan().status.ready).toBe(false);
    expect((await impl.install({ url: source.url })).ok).toBe(true);
    expect(statSync(join(gigaamModelDir(dir, source), 'decoder.onnx')).size).toBe(Buffer.byteLength(CONTENTS['decoder.onnx']!));
  });

  it('сумма архива не сошлась: ничего не поставлено, мусора нет', async () => {
    source = { ...source, sha256: sha('другое') };
    const { impl } = installer();
    expect((await impl.install({ url: source.url })).error).toBe('checksum');
    expect(leftovers()).toEqual([]);
    expect(gigaamModelReady(dir, source)).toBe(false);
  });

  it('в архиве подменён файл: сумма файла не сошлась, ничего не поставлено', async () => {
    source = { ...source, files: source.files.map((f) => (f.name === 'joiner.onnx' ? { ...f, sha256: sha('другое') } : f)) };
    const { impl } = installer();
    expect((await impl.install({ url: source.url })).error).toBe('checksum');
    expect(leftovers()).toEqual([]);
  });

  it('архив не распаковался: понятная ошибка, мусора нет', async () => {
    archive = Buffer.from('не архив');
    source = { ...source, sha256: sha(archive), bytes: archive.length };
    const { impl } = installer();
    expect((await impl.install({ url: source.url })).error).toBe('unpack-failed');
    expect(leftovers()).toEqual([]);
  });

  it('ошибка сети: сервер отвечает 500 или обрывает передачу', async () => {
    handler = (_url, res) => {
      res.writeHead(500);
      res.end();
    };
    expect((await installer().impl.install({ url: source.url })).error).toBe('download-failed');
    handler = (_url, res) => {
      res.writeHead(200, { 'content-length': String(archive.length) });
      res.write(archive.subarray(0, 100));
      setTimeout(() => res.destroy(), 20);
    };
    expect((await installer().impl.install({ url: source.url })).error).toBe('download-failed');
    expect(leftovers()).toEqual([]);
  });

  it('перенаправление на открытый http отвергается', async () => {
    handler = (_url, res) => {
      res.writeHead(302, { location: 'http://evil.example/model.tar.bz2' });
      res.end();
    };
    expect((await installer().impl.install({ url: source.url })).error).toBe('download-failed');
  });

  it('нехватка места видна заранее: сеть не трогается', async () => {
    const need = source.bytes + source.files.reduce((sum, f) => sum + f.bytes, 0);
    const { impl, asked } = installer({ freeBytes: () => need - 1 });
    expect((await impl.install({ url: source.url })).error).toBe('no-space');
    expect(asked).toEqual([]);
  });

  it('диск кончился во время записи: тоже нехватка места, а не падение', async () => {
    const { impl } = installer({
      freeBytes: () => 10 ** 12,
      createWrite: () => {
        throw Object.assign(new Error('нет места'), { code: 'ENOSPC' });
      },
    });
    expect((await impl.install({ url: source.url })).error).toBe('no-space');
  });

  it('отмена прерывает загрузку и убирает хвост; следующая попытка работает', async () => {
    let release: () => void = () => undefined;
    handler = (_url, res) => {
      res.writeHead(200, { 'content-length': String(archive.length) });
      res.write(archive.subarray(0, 10));
      release = () => res.destroy();
    };
    const { impl } = installer();
    const running = impl.install({ url: source.url });
    for (let i = 0; i < 200 && !existsSync(join(dir, 'model-id.tar.bz2.part')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    impl.cancel();
    expect((await running).error).toBe('cancelled');
    release();
    expect(leftovers()).toEqual([]);
    handler = (_url, res) => {
      res.writeHead(200);
      res.end(archive);
    };
    expect((await impl.install({ url: source.url })).ok).toBe(true);
  });

  it('ход загрузки виден в плане из любого окна, итог уходит подписчику и остаётся в плане', async () => {
    let release: () => void = () => undefined;
    handler = (_url, res) => {
      res.writeHead(200, { 'content-length': String(archive.length) });
      res.write(archive.subarray(0, 10));
      release = () => res.end(archive.subarray(10));
    };
    const finished: unknown[] = [];
    const { impl, progress } = installer({ finished: (result) => finished.push(result) });
    expect(impl.plan().installing).toBeNull();
    expect(impl.plan().lastResult).toBeNull();
    const running = impl.install({ url: source.url });
    expect(impl.plan().installing).toMatchObject({ step: 'download', done: 0, total: source.bytes });
    expect(progress[0]).toMatchObject({ step: 'download', done: 0 });
    for (let i = 0; i < 200 && !existsSync(join(dir, 'model-id.tar.bz2.part')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(finished).toEqual([]);
    release();
    const result = await running;
    expect(result.ok).toBe(true);
    expect(impl.plan().installing).toBeNull();
    expect(impl.plan().lastResult).toEqual({ ok: true });
    expect(finished).toEqual([result]);
  });

  it('ошибка загрузки остаётся в плане: кто ушёл с экрана, увидит её, вернувшись', async () => {
    handler = (_url, res) => {
      res.writeHead(500);
      res.end();
    };
    const finished: unknown[] = [];
    const { impl } = installer({ finished: (result) => finished.push(result) });
    await impl.install({ url: source.url });
    expect(impl.plan().lastResult).toEqual({ ok: false, error: 'download-failed' });
    expect(finished).toHaveLength(1);
  });

  it('отказ без согласия и busy итогом идущей загрузки не считаются', async () => {
    const finished: unknown[] = [];
    const { impl } = installer({ finished: (result) => finished.push(result) });
    await impl.install({});
    expect(finished).toEqual([]);
    expect(impl.plan().lastResult).toBeNull();
  });

  it('модель не грузится при верных размерах: статус говорит «повреждена», а не «скачана»; переустановка лечит и снимает признак', async () => {
    let damaged = false;
    const healed: string[] = [];
    const { impl } = installer({
      engineFailing: () => damaged,
      onInstalled: () => {
        healed.push('сброс');
        damaged = false;
      },
    });
    await impl.install({ url: source.url });
    expect(impl.plan().status).toEqual({ ready: true });
    damaged = true;
    expect(impl.plan().status).toEqual({ ready: false, damaged: true });
    // Файлы на месте, движок всё равно пробуют: решает его отказ, а не размер.
    expect(impl.ready()).toBe(true);
    const result = await impl.install({ url: source.url });
    expect(result.status).toEqual({ ready: true });
    expect(healed).toHaveLength(2);
  });

  it('вторая установка во время первой получает busy', async () => {
    const { impl } = installer();
    const first = impl.install({ url: source.url });
    expect((await impl.install({ url: source.url })).error).toBe('busy');
    expect((await first).ok).toBe(true);
  });
});
