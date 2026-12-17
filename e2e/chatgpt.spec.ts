import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { hintErrorText, strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { SETTINGS_SCHEMA_VERSION } from '../src/main/settings-migrations';
import { CHATGPT_USAGE_URL } from '../src/shared/answer-source';
import { startFakeOpenAi, type FakeOpenAi } from './fake-openai';
import { startFakeOpenAiAuth, type FakeOpenAiAuth } from './fake-openai-auth';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

// Вход через подписку ChatGPT (R12): системный браузер подменён швом, auth.openai.com и api.openai.com — подставные серверы.
// Тест сам «проходит» вход: берёт адрес, который программа открыла бы, и возвращается на её loopback.

let auth: FakeOpenAiAuth;
let openai: FakeOpenAi;
let data: string;
let app: ElectronApplication;
let page: Page;

const id = (testId: string, on: Page = page) => on.locator(`[data-testid="${testId}"]`);
const t = strings.settings;
const ask = async (text: string) => {
  await id('question').fill(text);
  await id('question').press('Enter');
};
type Body = Record<string, unknown> & { input: { role: string; content: { type: string }[] }[] };
const sent = (i: number) => openai.responses()[i]!.json() as Body;

async function start(): Promise<void> {
  ({ app, page } = await launch(data, { openaiBase: openai.url, authBase: auth.url }));
  await settled(app);
}

async function openSettings(): Promise<Page> {
  const [settings] = await Promise.all([app.waitForEvent('window'), id('open-settings').click()]);
  await id('settings', settings).waitFor();
  return settings;
}

/** Кнопка входа → адрес браузера на хосте auth → возврат браузера; null — без возврата. */
async function signIn(settings: Page, browser: (url: string) => string | null = (url) => auth.approve(url)): Promise<string> {
  const before = (await seam(app, (s) => s.browserUrls())).length;
  await id('chatgpt-sign-in', settings).click();
  await expect.poll(async () => (await seam(app, (s) => s.browserUrls())).length).toBe(before + 1);
  const url = (await seam(app, (s) => s.lastBrowserUrl()))!;
  const back = browser(url);
  if (back) {
    const page = await fetch(back);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Lesson Prompter');
  }
  return url;
}

test.beforeEach(async () => {
  auth = await startFakeOpenAiAuth();
  openai = await startFakeOpenAi();
  // Новая установка (файл уже текущей версии, миграции нет): источник по умолчанию — подписка ChatGPT.
  data = freshDataDir({ schemaVersion: SETTINGS_SCHEMA_VERSION, welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', systemAudio: false });
  await start();
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await auth.close();
  await openai.close();
  removeDataDir(data);
});

test('вход: браузер на хосте auth, «Вы вошли», файл 0600 без токенов; ответ по подписке; вход переживает перезапуск', async () => {
  const settings = await openSettings();
  await expect(id('source-chatgpt', settings)).toBeChecked();
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedOut);
  await expect(id('claude-note', settings)).toHaveText(t.claudeNote);

  const url = new URL(await signIn(settings));
  expect(url.origin + url.pathname).toBe(`${auth.url}/api/accounts/authorize`);
  expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client');
  expect(url.searchParams.get('agent_name_hint')).toBe('Lesson Prompter');
  expect(url.searchParams.get('ext_agent_host_id')).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);

  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));
  // Одноразовое предупреждение о лимите со ссылкой «Лимиты».
  await expect(id('chatgpt-notice', settings)).toContainText(t.chatgptNotice);
  await id('chatgpt-usage', settings).click();
  await expect.poll(() => seam(app, (s) => s.lastBrowserUrl())).toBe(CHATGPT_USAGE_URL);
  await id('chatgpt-notice-ok', settings).click();
  await expect(id('chatgpt-notice', settings)).toHaveCount(0);

  // Модели — список подписки (visibility == "list"), по умолчанию первая.
  await expect(id('chatgpt-model-gpt-6.1-sol', settings)).toBeChecked();
  await expect(id('chatgpt-model-gpt-6-mini', settings)).toBeVisible();
  await expect(id('chatgpt-model-gpt-6-hidden', settings)).toHaveCount(0);
  await expect(id('answer-source')).toHaveText('ChatGPT · GPT-6.1 Sol');
  expect(await settings.locator('[title]').count()).toBe(0);

  const file = join(data, 'chatgpt-auth.enc');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const raw = readFileSync(file).toString('latin1');
  for (const secret of auth.issuedSecrets()) expect(raw).not.toContain(secret);
  expect(raw).not.toContain('ivan@example.com');
  // Окну — только состояние и почта.
  const pub = JSON.stringify(await page.evaluate(() => window.api.getSettings()));
  for (const secret of auth.issuedSecrets()) expect(pub).not.toContain(secret);

  openai.queue({ chunks: ['Я вела ', 'команду.'], chunkDelayMs: 30 });
  await ask('Расскажите о себе');
  await expect(id('interview-reply')).toHaveText('Я вела команду.');
  const request = openai.responses()[0]!;
  expect(request.headers.authorization).toBe(`Bearer ${auth.lastAccessToken()}`);
  const body = sent(0);
  expect(body).toMatchObject({ model: 'gpt-6.1-sol', stream: true, store: false });
  expect(Array.isArray(body.input)).toBe(true);
  for (const field of ['max_output_tokens', 'temperature', 'top_p', 'metadata', 'user', 'truncation', 'previous_response_id']) expect(body, field).not.toHaveProperty(field);
  // Подписка платится лимитом: стоимость не считается.
  expect((await seam(app, (s) => s.cost())).llmUsd).toBe(0);

  await seam(app, (s) => s.journalFlush());
  const logs = join(data, 'logs');
  const journal = existsSync(logs) ? readdirSync(logs).map((name) => readFileSync(join(logs, name), 'utf8')).join('') : '';
  for (const secret of auth.issuedSecrets()) expect(journal).not.toContain(secret);

  await app.close();
  await start();
  expect(await seam(app, (s) => s.chatgptView())).toEqual({ state: 'signed-in', email: 'ivan@example.com' });
  await expect(id('answer-source')).toHaveAttribute('data-ready', 'true');
  expect(auth.tokenRequests().filter((r) => r.form.grant_type === 'authorization_code')).toHaveLength(1);
});

test('401 от API — токен обновляется и ответ повторяется; отказ обновления — «Вход в ChatGPT истёк»', async () => {
  const settings = await openSettings();
  await signIn(settings);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));
  const first = auth.lastAccessToken();

  openai.queue({ status: 401, body: '{"detail":"Unauthorized"}' }, { chunks: ['После обновления'] });
  await ask('Первый вопрос');
  await expect(id('interview-reply')).toHaveText('После обновления');
  const [stale, fresh] = openai.responses();
  expect(stale!.headers.authorization).toBe(`Bearer ${first}`);
  expect(fresh!.headers.authorization).toBe(`Bearer ${auth.lastAccessToken()}`);
  expect(auth.lastAccessToken()).not.toBe(first);
  const refreshes = auth.tokenRequests().filter((r) => r.form.grant_type === 'refresh_token');
  expect(refreshes).toHaveLength(1);
  expect(refreshes[0]!.form).toMatchObject({ client_id: auth.clientId, resource: 'https://api.openai.com/v1' });

  auth.refreshFails = true;
  openai.queue({ status: 401, body: '{"detail":"Unauthorized"}' });
  await ask('Второй вопрос');
  await expect(id('interview-error')).toContainText(hintErrorText({ code: 'signed-out' }, 'chatgpt'));
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptExpired);
  // Повторный вход — сохранённый client_id, без регистрации.
  const again = new URL(await signIn(settings));
  expect(again.searchParams.get('client_id')).toBe(auth.clientId);
  expect(again.searchParams.has('agent_name_hint')).toBe(false);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));
});

test('отмена, отказ в браузере, подписка не подходит — свои тексты, кнопка снова доступна', async () => {
  const settings = await openSettings();
  await signIn(settings, () => null);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSigningIn);
  await id('chatgpt-cancel', settings).click();
  await expect(id('chatgpt-error', settings)).toHaveText(t.chatgptErrors.cancelled);
  await expect(id('chatgpt-sign-in', settings)).toBeVisible();

  await signIn(settings, (url) => auth.deny(url));
  await expect(id('chatgpt-error', settings)).toHaveText(t.chatgptErrors.denied);
  expect(auth.tokenRequests()).toHaveLength(0);

  auth.scope = 'openid profile email offline_access';
  await signIn(settings);
  await expect(id('chatgpt-error', settings)).toHaveText(t.chatgptErrors['not-eligible']);
  await expect(id('chatgpt-sign-in', settings)).toBeVisible();
  expect(existsSync(join(data, 'chatgpt-auth.enc'))).toBe(false);
});

test('лимит подписки до потока и в потоке, OpenAI не пускает, снимок не принят — тексты и повтор без картинки', async () => {
  const settings = await openSettings();
  await signIn(settings);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));

  openai.queue({ status: 429, body: '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}' });
  await ask('Вопрос раз');
  await expect(id('interview-error')).toContainText(strings.errors.usageLimit);
  await id('error-usage').click();
  await expect.poll(() => seam(app, (s) => s.lastBrowserUrl())).toBe(CHATGPT_USAGE_URL);

  openai.queue({ chunks: ['нача'], failed: 'subscription_sharing_usage_limit_exceeded' });
  await ask('Вопрос два');
  await expect(id('interview-error')).toContainText(strings.errors.usageLimit);

  openai.queue({ status: 403, body: '{"error":{"code":"subscription_sharing_user_not_eligible"}}' });
  await ask('Вопрос три');
  await expect(id('interview-error')).toContainText(strings.errors.notEligible);

  await page.evaluate(() => window.api.setSettings({ withScreen: true }));
  await seam(app, (s) => s.setScreenMode('synthetic'));
  const before = openai.responses().length;
  openai.queue({ status: 400, body: '{"error":{"code":"subscription_sharing_unsupported_capability","param":"input"}}' }, { chunks: ['Без картинки'] });
  await ask('Что на экране?');
  await expect(id('interview-reply')).toHaveText('Без картинки');
  await expect(id('interview-screen-skipped')).toHaveText(strings.interview.screenSkipped['image-rejected']);
  expect(sent(before).input[0]!.content.some((c) => c.type === 'input_image')).toBe(true);
  expect(sent(before + 1).input[0]!.content.some((c) => c.type === 'input_image')).toBe(false);
});

test('«Выйти» отзывает доступ и стирает вход; без сети файл всё равно удаляется', async () => {
  const settings = await openSettings();
  await signIn(settings);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));
  const file = join(data, 'chatgpt-auth.enc');
  expect(existsSync(file)).toBe(true);
  await id('chatgpt-sign-out', settings).click();
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedOut);
  expect(existsSync(file)).toBe(false);
  await expect.poll(() => auth.revokes().length).toBe(1);
  expect(auth.revokes()[0]!.form).toMatchObject({ token_type_hint: 'refresh_token', client_id: auth.clientId });

  await signIn(settings);
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedIn('ivan@example.com'));
  auth.revokeDown = true;
  await id('chatgpt-sign-out', settings).click();
  await expect(id('chatgpt-state', settings)).toHaveText(t.chatgptSignedOut);
  expect(existsSync(file)).toBe(false);
  expect(await seam(app, (s) => s.chatgptView())).toEqual({ state: 'signed-out' });
});
