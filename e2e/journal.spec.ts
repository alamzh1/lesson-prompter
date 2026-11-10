// Журнал ошибок и отчёт: после сбоев провайдеров на диске нет ни ключа, ни текста вопроса; отчёт сохраняется только в файл.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

const ANTHROPIC_KEY = 'sk-ant-api03-E2EJOURNALSECRET0123456789abcdefXYZ';
const DEEPGRAM_KEY = '4f3c2b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b';
const QUESTION = 'секретныйвопроспросинхрофазотрон';

let app: ElectronApplication;
let page: Page;
let data: string;
let scratch: string;
let anthropic: FakeAnthropic;

const id = (name: string, on: Page = page) => on.locator(`[data-testid=${name}]`);
const journalText = async () => {
  await seam(app, (s) => s.journalFlush());
  const dir = join(data, 'logs');
  return existsSync(dir) ? readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('') : '';
};

test.beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'lp-e2e-journal-'));
  anthropic = await startFakeAnthropic();
  data = freshDataDir({ welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', systemAudio: false });
  ({ app, page } = await launch(data, { apiBase: anthropic.url }));
  await settled(app);
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await anthropic.close();
  removeDataDir(data);
  rmSync(scratch, { recursive: true, force: true });
});

test('сбои провайдера в журнале: код и статус есть, ключей, заголовков и текста вопроса нет; резерв настроек без ключей', async () => {
  expect(await page.evaluate((key) => window.api.saveApiKey(key), ANTHROPIC_KEY)).toEqual({ ok: true });
  expect(await page.evaluate((key) => window.api.saveSttKey('deepgram', key), DEEPGRAM_KEY)).toEqual({ ok: true });
  // Сервер возвращает в теле ошибки все заголовки запроса, ключ в том числе: тело не должно никуда попасть.
  anthropic.queue({ status: 500, body: `{"error":"${QUESTION}"}` }, { status: 401, echoHeaders: true });
  await id('question').fill(`${QUESTION} 1`);
  await id('ask').click();
  await expect.poll(() => seam(app, (s) => s.hintHistory().at(-1)?.status)).toBe('error');
  await id('question').fill(`${QUESTION} 2`);
  await id('ask').click();
  await expect.poll(() => anthropic.requests.length).toBe(2);
  await expect.poll(() => seam(app, (s) => s.hintHistory().map((h) => h.status).join())).toMatch(/^(error,)*error$/);
  await seam(app, (s) => s.crashRenderer());

  await expect.poll(journalText).toMatch(/\twindow\trender-process-gone\t/);
  const text = await journalText();
  expect(text).toMatch(/\twarn\tanthropic\thttp-401\t/);
  expect(text).toMatch(/\twarn\tanthropic\thttp-500\t/);
  expect(text).toMatch(/\twarn\thints\tbad-key\t/);
  expect(text).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z\t(info|warn|error)\t/m);
  for (const secret of [ANTHROPIC_KEY, 'E2EJOURNALSECRET', DEEPGRAM_KEY, QUESTION, 'x-api-key', `${homedir()}/`]) {
    expect(text.includes(secret), secret).toBe(false);
  }

  // Резерв настроек пишется при каждой записи; ключей в нём нет, они в *.enc.
  const backup = readFileSync(join(data, 'config.backup.json'), 'utf8');
  expect(JSON.parse(backup).welcomeVersion).toBe(WELCOME_VERSION);
  for (const secret of [ANTHROPIC_KEY, DEEPGRAM_KEY]) expect(backup.includes(secret)).toBe(false);
});

test('отчёт об ошибке: сначала видно, что войдёт; файл без ключей и вопросов; отмена ничего не пишет', async () => {
  expect(await page.evaluate((key) => window.api.saveApiKey(key), ANTHROPIC_KEY)).toEqual({ ok: true });
  anthropic.queue({ status: 401 });
  await id('question').fill(QUESTION);
  await id('ask').click();
  await expect.poll(() => seam(app, (s) => s.hintHistory().at(-1)?.status)).toBe('error');

  const [settings] = await Promise.all([app.waitForEvent('window'), id('open-settings').click()]);
  await id('settings', settings).waitFor();
  await id('report-open', settings).click();
  await expect(id('report-preview', settings)).toContainText('GigaAM');
  await expect(id('report-preview', settings)).toContainText('ключи');

  // Отмена в системном диалоге (по умолчанию в шве): файла нет, сообщения нет.
  await id('report-save', settings).click();
  await expect(id('report-preview', settings)).toBeVisible();
  await expect(id('report-result', settings)).toHaveCount(0);

  const path = join(scratch, 'report.txt');
  await app.evaluate((_e, p) => (globalThis as never as { __lpTest: { setReportPick(x: string): void } }).__lpTest.setReportPick(p), path);
  await id('report-save', settings).click();
  await expect(id('report-result', settings)).toHaveAttribute('data-ok', 'true');
  const report = readFileSync(path, 'utf8');
  expect(report).toMatch(/^app: \S+/m);
  expect(report).toMatch(/^electron: \S+/m);
  expect(report).toMatch(/^os: darwin|^os: win32|^os: linux/m);
  expect(report).toMatch(/^speech engine: gigaam/m);
  expect(report).toMatch(/^gigaam model: installed=(yes|no)/m);
  expect(report).toMatch(/^last self-check: [a-z]+ \([a-z-]+\)/m);
  expect(report).toMatch(/^keys saved: anthropic=yes/m);
  expect(report).toMatch(/\tanthropic\thttp-401\t/);
  for (const secret of [ANTHROPIC_KEY, QUESTION]) expect(report.includes(secret), secret).toBe(false);
  expect(anthropic.otherHits).toEqual([]);
});
