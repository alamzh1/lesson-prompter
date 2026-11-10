// Битый config.json: восстановление из резерва, сохранение битых файлов, неизвестные ключи будущей версии не теряются.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { SETTINGS_SCHEMA_VERSION } from '../src/main/settings-migrations';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { freshDataDir, launch, removeDataDir, settled } from './helpers';

let app: ElectronApplication | null = null;
let page: Page;
let data: string;

const id = (name: string) => page.locator(`[data-testid=${name}]`);
const profiles = [
  { id: 'default', name: 'Общий', prompt: 'p', length: 'normal', format: 'auto' },
  { id: 'p1', name: 'Химия', prompt: 'q', length: 'short', format: 'auto', vocabulary: ['моль', 'валентность'] },
];
const good = { welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', schemaVersion: SETTINGS_SCHEMA_VERSION, profiles, activeProfileId: 'p1', sttProvider: 'gigaam', systemAudio: false };

async function start(): Promise<void> {
  ({ app, page } = await launch(data));
  await settled(app);
}

test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = null;
  removeDataDir(data);
});

test('битый файл и исправный резерв: профили и словарь на месте, битый файл сохранён, сообщение один раз', async () => {
  data = freshDataDir();
  writeFileSync(join(data, 'config.json'), '{"profiles": [');
  writeFileSync(join(data, 'config.backup.json'), JSON.stringify(good));
  await start();
  const settings = await page.evaluate(() => window.api.getSettings());
  expect(settings.profiles.map((p) => p.name)).toEqual(['Общий', 'Химия']);
  expect(settings.vocabulary).toBe('моль\nвалентность');
  expect(settings.sttProvider).toBe('gigaam');
  await expect(id('startup-notice')).toHaveAttribute('data-notice', 'settings-restored');
  const corrupt = readdirSync(data).filter((name) => /^config\.corrupt-.+\.json$/.test(name));
  expect(corrupt).toHaveLength(1);
  expect(readFileSync(join(data, corrupt[0] as string), 'utf8')).toBe('{"profiles": [');
  // Второй раз сообщение не отдаётся.
  expect(await page.evaluate(() => window.api.takeStartupNotice())).toBeNull();
  await id('startup-notice-close').click();
  await expect(id('startup-notice')).toHaveCount(0);
});

test('битые оба: сброс, оба файла сохранены с меткой времени; ключ Deepgram на диске выбором не считается', async () => {
  data = freshDataDir();
  writeFileSync(join(data, 'config.json'), '{oops');
  writeFileSync(join(data, 'config.backup.json'), 'nope');
  writeFileSync(join(data, 'deepgram-key.enc'), 'x');
  await start();
  await expect(id('startup-notice')).toHaveAttribute('data-notice', 'settings-reset');
  const names = readdirSync(data);
  expect(names.filter((name) => /^config\.corrupt-.+\.json$/.test(name))).toHaveLength(1);
  expect(names.filter((name) => /^config\.backup\.corrupt-.+\.json$/.test(name))).toHaveLength(1);
  expect((await page.evaluate(() => window.api.getSettings())).sttProvider).toBe('gigaam');
  // Новый резерв уже исправный.
  expect(JSON.parse(readFileSync(join(data, 'config.backup.json'), 'utf8')).schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
});

test('файл будущей версии с неверным типом: тип починен, неизвестные ключи остались; сообщения нет', async () => {
  data = freshDataDir({ ...good, schemaVersion: SETTINGS_SCHEMA_VERSION + 5, opacity: 'много', futureFeature: { nested: [1, 2] } });
  await start();
  expect((await page.evaluate(() => window.api.getSettings())).profiles).toHaveLength(2);
  await page.evaluate(() => window.api.setSettings({ fontSize: 20 }));
  const saved = JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')) as Record<string, unknown>;
  expect(saved.futureFeature).toEqual({ nested: [1, 2] });
  expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION + 5);
  expect(typeof saved.opacity).toBe('number');
  expect(saved.fontSize).toBe(20);
  expect(JSON.parse(readFileSync(join(data, 'config.backup.json'), 'utf8')).futureFeature).toEqual({ nested: [1, 2] });
  // Резерв отложенный: изменение доходит до него после паузы.
  await expect.poll(() => JSON.parse(readFileSync(join(data, 'config.backup.json'), 'utf8')).fontSize, { timeout: 5000 }).toBe(20);
  await page.waitForTimeout(300);
  await expect(id('startup-notice')).toHaveCount(0);
});
