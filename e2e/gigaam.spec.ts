import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { GIGAAM_MODEL, type GigaamSource } from '../src/shared/gigaam';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeDeepgram, type FakeDeepgram } from './fake-deepgram';
import { startFakeOpenAi, type FakeOpenAi } from './fake-openai';
import { freshDataDir, launch, removeDataDir, ROOT, seam, settled } from './helpers';

// Настоящее окно Electron. Звук подставной из файла: настоящего микрофона и системного звука нет. Сеть только на 127.0.0.1.
// Настоящая модель: LP_GIGAAM_E2E_MODEL=<папка распакованной модели>; без неё такие тесты пропускаются.
// LP_GIGAAM_E2E_PHRASE=<wav>, где сказано «швеллер на ютуб»: проверка словаря терминов.
const MODEL = process.env.LP_GIGAAM_E2E_MODEL;
const PHRASE = process.env.LP_GIGAAM_E2E_PHRASE;
const fixture = (name: string) => join(ROOT, 'e2e', 'fixtures', name);
const FAKE_MIC = (file = fixture('speech-ru-16k.wav')) => ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${file}`, '--no-sandbox'];
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const SECRET = 'dg-e2e-secret-value-5512';

interface Ctx {
  app: ElectronApplication;
  page: Page;
  data: string;
  deepgram: FakeDeepgram;
  openai: FakeOpenAi;
}

function linkModel(data: string, source: string): void {
  const target = join(data, 'gigaam', GIGAAM_MODEL.id);
  mkdirSync(target, { recursive: true });
  for (const file of GIGAAM_MODEL.files) symlinkSync(join(source, file.name), join(target, file.name));
}

async function withApp(run: (ctx: Ctx) => Promise<void>, options: { config?: Record<string, unknown>; model?: boolean; mic?: string; prepare?(data: string): void } = {}): Promise<void> {
  const deepgram = await startFakeDeepgram();
  const openai = await startFakeOpenAi();
  const data = freshDataDir({ welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', systemAudio: false, ...options.config });
  if (options.model) linkModel(data, MODEL as string);
  options.prepare?.(data);
  const { app, page } = await launch(data, { sttBase: deepgram.url, openaiBase: openai.url, args: FAKE_MIC(options.mic) });
  try {
    await settled(app);
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'granted' }));
    await run({ app, page, data, deepgram, openai });
  } finally {
    await app.close();
    await deepgram.close();
    await openai.close();
    removeDataDir(data);
  }
}

const listen = (page: Page) => page.locator('[data-testid=audio-toggle]').click();

async function openSettings(app: ElectronApplication, page: Page): Promise<Page> {
  await page.evaluate(() => window.api.openSettings());
  await expect.poll(() => app.windows().length).toBeGreaterThan(1);
  const settings = app.windows().find((w) => w !== page && /index\.html#/.test(w.url()))!;
  await settings.waitForLoadState('domcontentloaded');
  return settings;
}

test.describe('без модели: честный отказ, в облако ничего', () => {
  test('нет модели, а ключи облака сохранены: сообщение с кнопкой, ни одного запроса наружу', async () => {
    await withApp(async ({ app, page, deepgram, openai }) => {
      await seam(app, (s) => s.setAudioVad('pass'));
      await page.evaluate((key) => Promise.all([window.api.saveSttKey('deepgram', key), window.api.saveSttKey('openai', 'sk-e2e-secret-value-7731')]), SECRET);
      expect((await page.evaluate(() => window.api.getSettings())).sttProvider).toBe('gigaam');
      await listen(page);
      const notice = page.locator('[data-testid=stt-error-teacher]');
      await expect(notice).toContainText('модель GigaAM не скачана');
      await expect(notice).toContainText('никуда не передаётся');
      await expect(page.locator('[data-testid=stt-open-settings]')).toBeVisible();
      await page.waitForTimeout(3000);
      expect(deepgram.attempts).toHaveLength(0);
      expect(openai.requests).toHaveLength(0);
      expect(await seam(app, (s) => s.gigaamRunning())).toBe(false);
    });
  });

  test('приложение запускается и работает без модели: в простое процесса движка нет', async () => {
    await withApp(async ({ app, page }) => {
      await expect(page.locator('[data-testid=audio-toggle]')).toBeVisible();
      expect(await seam(app, (s) => s.gigaamRunning())).toBe(false);
      expect((await page.evaluate(() => window.api.gigaamPlan())).status.ready).toBe(false);
    });
  });

  test('язык en и auto: понятное сообщение и действие; смена на русский снимает ошибку на ходу', async () => {
    await withApp(
      async ({ app, page }) => {
        await seam(app, (s) => s.setAudioVad('pass'));
        await listen(page);
        const notice = page.locator('[data-testid=stt-error-teacher]');
        await expect(notice).toContainText('GigaAM понимает только русский');
        const settings = await openSettings(app, page);
        await settings.locator('[data-testid=stt-language-auto]').click();
        await expect(settings.locator('[data-testid=stt-language-warning]')).toBeVisible();
        await expect(notice).toContainText('только русский');
        await settings.locator('[data-testid=stt-language-fix]').click();
        await expect(settings.locator('[data-testid=stt-language-ru]')).toBeChecked();
        await expect(settings.locator('[data-testid=stt-language-warning]')).toHaveCount(0);
        // Дальше движок честно говорит про модель: ошибка языка снята без перезапуска прослушивания.
        await expect(notice).toContainText('модель GigaAM не скачана');
      },
      { config: { sttLanguage: 'en' } },
    );
  });

  test('напоминание и проверка звука следуют за выбранным движком', async () => {
    await withApp(async ({ app, page }) => {
      const settings = await openSettings(app, page);
      await expect(settings.locator('[data-testid=stt-provider-gigaam]')).toBeChecked();
      await expect(settings.locator('[data-testid=settings-sound-cloud]')).toHaveCount(0);
      await settings.locator('[data-testid=stt-provider-deepgram]').click();
      await expect(settings.locator('[data-testid=settings-sound-cloud]')).toContainText('уйдёт в облачный');
      await expect(settings.locator('[data-testid=gigaam]')).toHaveCount(0);
      await settings.locator('[data-testid=stt-provider-gigaam]').click();
      await expect(settings.locator('[data-testid=settings-sound-cloud]')).toHaveCount(0);
      await expect(settings.locator('[data-testid=gigaam]')).toBeVisible();
    });
  });

  test('миграция на настоящем файле: Deepgram с ключом остаётся, остальные настройки целы, новый пользователь на GigaAM', async () => {
    await withApp(
      async ({ page, data }) => {
        const current = await page.evaluate(() => window.api.getSettings());
        expect(current.sttProvider).toBe('deepgram');
        expect(current.model).toBe('claude-sonnet-5-5');
        expect(current.fontSize).toBe(18);
        const file = JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')) as Record<string, unknown>;
        expect(file.sttProvider).toBe('deepgram');
        expect(file.schemaVersion).toBe(3);
      },
      {
        config: { schemaVersion: 2, model: 'claude-sonnet-5-5', fontSize: 18 },
        prepare: (data) => writeFileSync(join(data, 'deepgram-key.enc'), 'шифр'),
      },
    );
    await withApp(
      async ({ page }) => {
        expect((await page.evaluate(() => window.api.getSettings())).sttProvider).toBe('openai');
      },
      { config: { schemaVersion: 2, sttProvider: 'openai' }, prepare: (data) => writeFileSync(join(data, 'deepgram-key.enc'), 'шифр') },
    );
    await withApp(async ({ page }) => {
      expect((await page.evaluate(() => window.api.getSettings())).sttProvider).toBe('gigaam');
    }, { config: { schemaVersion: 2 } });
  });
});

test('настоящий битый файл настроек при сохранённом ключе Deepgram: GigaAM, в облако ничего', async () => {
  await withApp(
    async ({ app, page, deepgram }) => {
      expect((await page.evaluate(() => window.api.getSettings())).sttProvider).toBe('gigaam');
      await seam(app, (s) => s.setAudioVad('pass'));
      // Файл сброшен, поэтому для приложения это первый запуск.
      await page.locator('[data-testid=welcome-ok]').click();
      await page.locator('[data-testid=wizard-skip]').click();
      await page.evaluate(() => window.api.setSettings({ systemAudio: false }));
      await listen(page);
      await expect(page.locator('[data-testid=stt-error-teacher]')).toContainText('модель GigaAM не скачана');
      expect(deepgram.attempts).toHaveLength(0);
    },
    {
      prepare: (data) => {
        writeFileSync(join(data, 'config.json'), '{битый');
        writeFileSync(join(data, 'deepgram-key.enc'), 'шифр');
      },
    },
  );
});

test('модель верного размера, но не грузится: предел попыток, фатальное сообщение с ремонтом, в облако ничего', async () => {
  test.setTimeout(120_000);
  await withApp(
    async ({ app, page, deepgram, openai }) => {
      await seam(app, (s) => s.setAudioVad('pass'));
      await page.evaluate((key) => window.api.saveSttKey('deepgram', key), SECRET);
      await page.evaluate(() => window.api.setSettings({ systemAudio: false }));
      await listen(page);
      const notice = page.locator('[data-testid=stt-error-teacher]');
      await expect(notice).toContainText('не загружается', { timeout: 60_000 });
      await expect(page.locator('[data-testid=stt-open-settings]').first()).toBeVisible();
      const pidGone = await seam(app, (s) => s.gigaamRunning());
      expect(pidGone).toBe(false);
      await page.waitForTimeout(10_000);
      expect(await seam(app, (s) => s.gigaamRunning())).toBe(false);
      await expect(notice).toContainText('не загружается');
      expect(deepgram.attempts).toHaveLength(0);
      expect(openai.requests).toHaveLength(0);
      const settings = await openSettings(app, page);
      await expect(settings.locator('[data-testid=gigaam-state]')).toHaveAttribute('data-damaged', 'true');
      await expect(settings.locator('[data-testid=gigaam-state]')).toContainText('не загружается');
      await settings.locator('[data-testid=gigaam-download]').click();
      await expect(settings.locator('[data-testid=gigaam-consent-file]')).toContainText(GIGAAM_MODEL.url);
    },
    {
      prepare: (data) => {
        const target = join(data, 'gigaam', GIGAAM_MODEL.id);
        mkdirSync(target, { recursive: true });
        // Разреженные файлы нужной длины из нулей: размер верный, содержимое негодное.
        for (const file of GIGAAM_MODEL.files) {
          writeFileSync(join(target, file.name), '');
          truncateSync(join(target, file.name), file.bytes);
        }
      },
    },
  );
});

test.describe('загрузка модели на подставном сервере', () => {
  const CONTENTS: Record<string, string> = { 'encoder.int8.onnx': 'кодер'.repeat(5000), 'decoder.onnx': 'декодер', 'joiner.onnx': 'джойнер', 'tokens.txt': 'а 0\n', LICENSE: 'MIT' };
  let work = '';
  let server: Server;
  let source: GigaamSource;
  let archive: Buffer;
  let handler: (res: ServerResponse) => void;

  test.beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), 'lp-gigaam-e2e-'));
    const root = join(work, 'model-id');
    mkdirSync(root);
    for (const [name, text] of Object.entries(CONTENTS)) writeFileSync(join(root, name), text);
    execFileSync('tar', ['-cjf', join(work, 'm.tar.bz2'), '-C', work, 'model-id']);
    archive = readFileSync(join(work, 'm.tar.bz2'));
    handler = (res) => {
      res.writeHead(200, { 'content-length': String(archive.length) });
      res.end(archive);
    };
    server = createServer((_req, res) => handler(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    source = {
      id: 'model-id',
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}/m.tar.bz2`,
      sha256: sha(archive),
      bytes: archive.length,
      files: Object.entries(CONTENTS).map(([name, text]) => ({ name, bytes: Buffer.byteLength(text), sha256: sha(text) })),
    };
  });
  test.afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(work, { recursive: true, force: true });
  });

  const useSource = (app: ElectronApplication) => app.evaluate((_e, s) => (globalThis as unknown as { __lpTest: { setGigaamSource(x: unknown): void } }).__lpTest.setGigaamSource(s), source);

  test('настройки: согласие показывает адрес и лицензию, отмена ничего не качает, «согласен» ставит модель, ошибка сети понятна', async () => {
    await withApp(async ({ app, page, data }) => {
      await useSource(app);
      const settings = await openSettings(app, page);
      const id = (name: string) => settings.locator(`[data-testid=${name}]`);
      await expect(id('gigaam-state')).toHaveAttribute('data-ready', 'false');
      await id('gigaam-download').click();
      await expect(id('gigaam-consent-file')).toContainText(source.url);
      await expect(id('gigaam-consent-license')).toContainText('MIT');
      await expect(id('gigaam-consent-license')).toContainText('https://github.com/salute-developers/GigaAM');
      await id('gigaam-consent-cancel').click();
      await expect(id('gigaam-consent')).toHaveCount(0);
      expect(existsSync(join(data, 'gigaam', 'model-id'))).toBe(false);

      const refused = await page.evaluate(() => window.api.gigaamInstall({ url: 'https://evil.example/model.tar.bz2' }));
      expect(refused.error).toBe('not-consented');

      handler = (res) => {
        res.writeHead(500);
        res.end();
      };
      await id('gigaam-download').click();
      await id('gigaam-consent-ok').click();
      await expect(id('gigaam-result')).toHaveAttribute('data-error', 'download-failed');
      await expect(id('gigaam-result')).toContainText('Не удалось скачать');

      let stalled: ServerResponse | null = null;
      handler = (res) => {
        res.writeHead(200, { 'content-length': String(archive.length) });
        res.write(archive.subarray(0, 8));
        stalled = res;
      };
      await id('gigaam-download').click();
      await id('gigaam-consent-ok').click();
      await expect(id('gigaam-progress')).toBeVisible();
      await expect.poll(() => stalled !== null).toBe(true);
      await id('gigaam-cancel').click();
      await expect(id('gigaam-result')).toHaveAttribute('data-error', 'cancelled');
      (stalled as ServerResponse | null)?.destroy();

      handler = (res) => {
        res.writeHead(200, { 'content-length': String(archive.length) });
        res.end(archive);
      };
      await id('gigaam-download').click();
      await id('gigaam-consent-ok').click();
      await expect(id('gigaam-state')).toHaveAttribute('data-ready', 'true');
      await expect(id('gigaam-result')).toContainText('Готово');
      expect(readFileSync(join(data, 'gigaam', 'model-id', 'tokens.txt'), 'utf8')).toBe(CONTENTS['tokens.txt']);
      expect(existsSync(join(data, 'gigaam', 'model-id.tar.bz2'))).toBe(false);
    });
  });

  test('мастер: ушли с шага во время загрузки и вернулись; другое окно видит то же; итог приходит всем, ошибка не теряется', async () => {
    await withApp(
      async ({ app, page }) => {
        await useSource(app);
        await page.locator('[data-testid=welcome-ok]').click();
        let stalled: ServerResponse | null = null;
        handler = (res) => {
          res.writeHead(200, { 'content-length': String(archive.length) });
          res.write(archive.subarray(0, 8));
          stalled = res;
        };
        await page.locator('[data-testid=gigaam-download]').click();
        await page.locator('[data-testid=gigaam-consent-ok]').click();
        await expect(page.locator('[data-testid=gigaam-progress]')).toBeVisible();
        await expect.poll(() => stalled !== null).toBe(true);

        // Ушли дальше: на другом шаге ход загрузки всё равно виден.
        await page.locator('[data-testid=wizard-next]').click();
        await expect(page.locator('[data-testid=gigaam-progress]')).toBeVisible();
        await page.locator('[data-testid=wizard-back]').click();
        await expect(page.locator('[data-testid=gigaam-progress]')).toBeVisible();
        await expect(page.locator('[data-testid=gigaam-cancel]')).toBeVisible();

        // Настройки открыты во время загрузки: они не предлагают скачать второй раз.
        const settings = await openSettings(app, page);
        await expect(settings.locator('[data-testid=gigaam-progress]')).toBeVisible();
        await expect(settings.locator('[data-testid=gigaam-download]')).toHaveCount(0);

        // Загрузка кончилась, пока мастер на другом шаге: застрявшего хода нигде нет.
        await page.locator('[data-testid=wizard-next]').click();
        (stalled as unknown as ServerResponse).end(archive.subarray(8));
        await expect(settings.locator('[data-testid=gigaam-state]')).toHaveAttribute('data-ready', 'true');
        await expect(settings.locator('[data-testid=gigaam-progress]')).toHaveCount(0);
        await expect(page.locator('[data-testid=gigaam-progress]')).toHaveCount(0);
        await page.locator('[data-testid=wizard-back]').click();
        await expect(page.locator('[data-testid=gigaam-state]')).toHaveAttribute('data-ready', 'true');
        await expect(page.locator('[data-testid=gigaam-progress]')).toHaveCount(0);
        await expect(page.locator('[data-testid=gigaam-cancel]')).toHaveCount(0);

        // Ошибка, случившаяся на другом шаге, видна и там, и по возвращении.
        const broken = await page.evaluate(() => window.api.gigaamPlan());
        expect(broken.status.ready).toBe(true);
        handler = (res) => {
          res.writeHead(500);
          res.end();
        };
        await settings.locator('[data-testid=gigaam-download]').click();
        await page.locator('[data-testid=wizard-next]').click();
        await settings.locator('[data-testid=gigaam-consent-ok]').click();
        await expect(page.locator('[data-testid=gigaam-result]')).toHaveAttribute('data-error', 'download-failed');
        await page.locator('[data-testid=wizard-back]').click();
        await expect(page.locator('[data-testid=gigaam-result]')).toHaveAttribute('data-error', 'download-failed');
      },
      { config: { welcomeVersion: undefined, wizardStatus: undefined } },
    );
  });

  test('мастер первого запуска предлагает скачать модель или выбрать облако', async () => {
    await withApp(
      async ({ app, page }) => {
        await useSource(app);
        await page.locator('[data-testid=welcome-ok]').click();
        await expect(page.locator('[data-testid=wizard]')).toBeVisible();
        await expect(page.locator('[data-testid=wizard-key-speech]')).toContainText('локальный');
        await expect(page.locator('[data-testid=wizard-cloud-choice]')).toContainText('Облако');
        await page.locator('[data-testid=gigaam-download]').click();
        await expect(page.locator('[data-testid=gigaam-consent-file]')).toContainText(source.url);
        await page.locator('[data-testid=gigaam-consent-ok]').click();
        await expect(page.locator('[data-testid=gigaam-state]')).toHaveAttribute('data-ready', 'true');
      },
      { config: { welcomeVersion: undefined, wizardStatus: undefined } },
    );
  });
});

test.describe('настоящая модель в настоящем Electron', () => {
  test.skip(!MODEL, 'нужен LP_GIGAAM_E2E_MODEL');
  test.setTimeout(180_000);

  test('оба источника разом, настоящий Silero и GigaAM в отдельном процессе: фраза целиком, без частичных, main свободен, конец прослушивания снимает процесс', async () => {
    await withApp(
      async ({ app, page, deepgram, openai }) => {
        await seam(app, (s) => s.setAudioVad('real'));
        await seam(app, (s) => s.setSystemAudioFile('speech-ru-16k.wav'));
        await page.evaluate(() => window.api.setSettings({ systemAudio: true }));
        expect(await seam(app, (s) => s.gigaamRunning())).toBe(false);
        await expect(page.locator('[data-testid=transcript-empty]')).toContainText('после паузы');
        await seam(app, (s) => s.mainLagStart());
        await listen(page);
        await expect.poll(() => seam(app, (s) => s.gigaamRunning()), { timeout: 15_000 }).toBe(true);
        await expect.poll(async () => new Set((await seam(app, (s) => s.transcript())).map((e) => e.speaker)).size, { timeout: 60_000 }).toBe(2);
        const lag = await seam(app, (s) => s.mainLagStop());
        const said = (await seam(app, (s) => s.transcript())).map((e) => e.text).join(' ');
        console.log(`GigaAM в Electron: «${said.slice(0, 160)}», задержка main ${lag} мс`);
        expect(said).toMatch(/дроб/);
        await expect(page.locator('[data-testid=transcript-line][data-final=false]')).toHaveCount(0);
        const state = await seam(app, (s) => s.sttState());
        expect(state.teacher.status).toBe('open');
        expect(state.student.status).toBe('open');
        expect(state.provider).toBe('gigaam');
        expect(await seam(app, (s) => s.cost().speechUsd)).toBe(0);
        expect(deepgram.attempts).toHaveLength(0);
        expect(openai.requests).toHaveLength(0);
        const pid = await seam(app, (s) => s.gigaamPid());
        expect(pid).toBeGreaterThan(0);
        await page.evaluate(() => window.api.audioToggle(false));
        await expect.poll(() => seam(app, (s) => s.gigaamRunning()), { timeout: 10_000 }).toBe(false);
        await expect.poll(() => { try { process.kill(pid as number, 0); return true; } catch { return false; } }, { timeout: 5000 }).toBe(false);
      },
      { model: true },
    );
  });

  test('длинная речь без пауз: фразы режутся, модель выдерживает, main не задерживается на распознавании', async () => {
    await withApp(
      async ({ app, page }) => {
        // Детектор пропускает всё: непрерывная речь, пауз нет, предел длины срабатывает сам.
        await seam(app, (s) => s.setAudioVad('pass'));
        await seam(app, (s) => s.mainLagStart());
        await listen(page);
        await expect.poll(async () => (await seam(app, (s) => s.transcript())).length, { timeout: 100_000 }).toBeGreaterThanOrEqual(2);
        const lag = await seam(app, (s) => s.mainLagStop());
        console.log(`Две фразы по 18 с: задержка main ${lag} мс`);
        // Распознавание 18 с занимает около 0,5 с: будь оно в main, задержка была бы такой же.
        expect(lag).toBeLessThan(300);
        expect((await seam(app, (s) => s.sttState())).teacher).toMatchObject({ status: 'open', lostSec: 0 });
      },
      { model: true },
    );
  });

  test('движок упал посреди урока: жёлтый индикатор и понятное сообщение, новый процесс, расшифровка идёт дальше', async () => {
    await withApp(
      async ({ app, page, deepgram, openai }) => {
        await seam(app, (s) => s.setAudioVad('real'));
        await listen(page);
        await expect.poll(async () => (await seam(app, (s) => s.transcript())).length, { timeout: 60_000 }).toBeGreaterThan(0);
        const pid = (await seam(app, (s) => s.gigaamPid())) as number;
        const before = (await seam(app, (s) => s.transcript())).length;
        process.kill(pid, 'SIGKILL');
        await expect(page.locator('[data-testid=stt-reconnecting-teacher]')).toContainText('движок GigaAM дал сбой', { timeout: 15_000 });
        await expect(page.locator('[data-testid=audio-dot]')).toHaveAttribute('data-phase', 'reconnecting');
        await expect.poll(() => seam(app, (s) => s.gigaamPid()), { timeout: 30_000 }).not.toBe(pid);
        await expect.poll(async () => (await seam(app, (s) => s.transcript())).length, { timeout: 60_000 }).toBeGreaterThan(before);
        await expect(page.locator('[data-testid=stt-reconnecting-teacher]')).toHaveCount(0);
        await expect(page.locator('[data-testid=audio-dot]')).toHaveAttribute('data-phase', 'listening');
        expect((await seam(app, (s) => s.sttState())).teacher.status).toBe('open');
        expect(deepgram.attempts).toHaveLength(0);
        expect(openai.requests).toHaveLength(0);
      },
      { model: true },
    );
  });

  test('словарь терминов в настоящем движке: термин из профиля меняет распознанное слово', async () => {
    test.skip(!PHRASE, 'нужен LP_GIGAAM_E2E_PHRASE');
    await withApp(
      async ({ app, page }) => {
        await seam(app, (s) => s.setAudioVad('real'));
        await listen(page);
        const count = async () => (await seam(app, (s) => s.transcript())).filter((e) => /ютуб/.test(e.text)).length;
        await expect.poll(count, { timeout: 60_000 }).toBeGreaterThan(0);
        const before = (await seam(app, (s) => s.transcript())).map((e) => e.text);
        expect(before.join(' ')).not.toContain('швеллер');
        await page.evaluate(() => window.api.setSettings({ vocabulary: 'швеллер' }));
        await expect.poll(async () => (await seam(app, (s) => s.transcript())).map((e) => e.text).join(' '), { timeout: 60_000 }).toContain('швеллер');
        console.log(`Словарь: «${before[0]}» → «${(await seam(app, (s) => s.transcript())).map((e) => e.text).find((t) => t.includes('швеллер'))}» (${basename(PHRASE as string)})`);
      },
      { model: true, mic: PHRASE as string },
    );
  });
});

