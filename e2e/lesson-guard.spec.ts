// Урок не стирается молча: новый сеанс и выход с неэкспортированным уроком спрашивают. Настоящих диалогов нет: выбор при выходе задаёт шов.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { strings } from '../src/renderer/strings';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

let app: ElectronApplication;
let page: Page;
let data: string;
let out: string;

const id = (name: string) => page.locator(`[data-testid=${name}]`);
const inject = (text: string, eventId: string) =>
  app.evaluate((_e, e) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ ...e, speaker: 'student', ts: Date.now() }), { id: eventId, text });
const exported = () => (existsSync(out) ? readdirSync(out).filter((name) => name.endsWith('.md')) : []);

test.beforeEach(async () => {
  out = mkdtempSync(join(tmpdir(), 'lp-e2e-guard-'));
  // Только микрофон, и тот запрещён швом: настоящая запись не начинается.
  data = freshDataDir({ welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', systemAudio: false, exportDir: out });
  ({ app, page } = await launch(data));
  await settled(app);
  await seam(app, (s) => s.setAudioPermissions({ microphone: 'denied', screen: 'denied' }));
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  removeDataDir(data);
  rmSync(out, { recursive: true, force: true });
});

const startAndEnd = async () => {
  await id('session-start').click();
  await expect(id('session-strip')).toBeVisible();
  await inject('Как делить дроби?', 'q1');
  await id('session-end').click();
  await expect(id('session-start')).toBeVisible();
};

test('пустой урок: «Начать сеанс» не спрашивает', async () => {
  await id('session-start').click();
  await expect(id('session-strip')).toBeVisible();
  await expect(id('lesson-guard')).toHaveCount(0);
});

test('«Отмена» и Esc: сеанс не начат, урок цел; «Не сохранять» стирает; без выбора main урок не стирает', async () => {
  await startAndEnd();
  await id('session-start').click();
  await expect(id('lesson-guard')).toBeVisible();
  expect(await page.locator('[title]').count(), 'подсказки только через Tooltip').toBe(0);
  await id('lesson-guard-cancel').click();
  await expect(id('lesson-guard')).toHaveCount(0);
  expect((await seam(app, (s) => s.sessionState())).active).toBe(false);
  expect(await seam(app, (s) => s.transcript().length)).toBe(1);

  await id('session-start').click();
  await expect(id('lesson-guard')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(id('lesson-guard')).toHaveCount(0);
  expect(await seam(app, (s) => s.transcript().length)).toBe(1);

  // Окно в обход вопроса: main сам не стирает несохранённый урок.
  const state = await page.evaluate(() => window.api.sessionStart());
  expect(state.active).toBe(false);
  expect(state.refused).toBe('unsaved');
  expect(await seam(app, (s) => s.transcript().length)).toBe(1);

  await id('session-start').click();
  await id('lesson-guard-discard').click();
  await expect(id('session-strip')).toBeVisible();
  expect(await seam(app, (s) => s.transcript().length)).toBe(0);
  expect(exported()).toEqual([]);
});

test('гонка: урок стал несохранённым после проверки окна — main отказал, на экране всё цело, окно снова спрашивает', async () => {
  await startAndEnd();
  await id('tab-hints').click();
  await expect(id('transcript-line')).toHaveCount(1);
  await seam(app, (s) => s.setStaleLessonCheck(true));
  await id('session-start').click();
  await expect(id('lesson-guard')).toBeVisible();
  await expect(id('session-strip')).toHaveCount(0);
  await expect(id('transcript-line')).toHaveCount(1);
  expect(await seam(app, (s) => s.transcript().length)).toBe(1);
  await id('lesson-guard-discard').click();
  await expect(id('session-strip')).toBeVisible();
  expect(await seam(app, (s) => s.transcript().length)).toBe(0);
  await id('session-expand').click();
  await id('tab-hints').click();
  await expect(id('transcript-line')).toHaveCount(0);
});

test('«Сохранить урок»: обычный экспорт .md, потом новый сеанс; после экспорта не спрашивает', async () => {
  await startAndEnd();
  await id('session-start').click();
  await id('lesson-guard-save').click();
  await expect(id('session-strip')).toBeVisible();
  const files = exported();
  expect(files).toHaveLength(1);
  expect(readFileSync(join(out, files[0] as string), 'utf8')).toContain('Как делить дроби?');
  expect(await seam(app, (s) => s.transcript().length)).toBe(0);

  // Новый урок экспортирован кнопкой: следующий сеанс без вопроса.
  await inject('Второй вопрос', 'q2');
  await id('session-end').click();
  await id('tab-hints').click();
  await id('export-lesson').click();
  await expect.poll(() => exported().length).toBe(2);
  expect(await seam(app, (s) => s.lessonUnsaved())).toBe(false);
  await id('session-start').click();
  await expect(id('session-strip')).toBeVisible();
  await expect(id('lesson-guard')).toHaveCount(0);
});

test('экспорт не удался: ничего не стёрто, сеанс не начат, причина видна', async () => {
  await startAndEnd();
  const blocker = join(out, 'not-a-dir');
  writeFileSync(blocker, 'x');
  await page.evaluate((dir) => window.api.setSettings({ exportDir: dir }), join(blocker, 'sub'));
  await id('session-start').click();
  await id('lesson-guard-save').click();
  await expect(id('lesson-guard-error')).toBeVisible();
  expect((await seam(app, (s) => s.sessionState())).active).toBe(false);
  expect(await seam(app, (s) => s.transcript().length)).toBe(1);
});

const trayQuit = () => app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(l: string): void } }).__lpTest.trayClick(label), strings.tray.quit);

test('выход из меню значка: «Отмена» оставляет приложение, «Сохранить урок» экспортирует и выходит', async () => {
  await startAndEnd();
  await seam(app, (s) => s.setQuitChoice('cancel'));
  await trayQuit();
  await expect.poll(() => seam(app, (s) => s.quitPromptCount())).toBe(1);
  await page.waitForTimeout(500);
  expect(await seam(app, (s) => s.lessonUnsaved()), 'приложение живо, урок на месте').toBe(true);

  await seam(app, (s) => s.setQuitChoice('save'));
  const closed = app.waitForEvent('close');
  await trayQuit();
  await closed;
  const files = exported();
  expect(files).toHaveLength(1);
  expect(readFileSync(join(out, files[0] as string), 'utf8')).toContain('Как делить дроби?');
});

test('выход, начатый системой (завершение сеанса, выключение, SIGTERM), не спрашивает и не зависает', async () => {
  await startAndEnd();
  await seam(app, (s) => s.setQuitChoice('cancel'));
  const closed = app.waitForEvent('close');
  // Так выходит приложение при выключении и завершении сеанса macOS: app.quit без нашего пункта меню.
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await closed;

  ({ app, page } = await launch(data));
  await settled(app);
  await seam(app, (s) => s.setAudioPermissions({ microphone: 'denied', screen: 'denied' }));
  await startAndEnd();
  await seam(app, (s) => s.setQuitChoice('cancel'));
  const again = app.waitForEvent('close');
  process.kill(app.process().pid as number, 'SIGTERM');
  await again;
  expect(exported()).toEqual([]);
});

test('выход из меню значка без несохранённого урока: сразу, без вопроса', async () => {
  const closed = app.waitForEvent('close');
  await trayQuit();
  await closed;
});
