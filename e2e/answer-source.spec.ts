import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { hintErrorText, strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { SESSION_SYSTEM_PROMPT } from '../src/shared/interview';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { startFakeOpenAi, type FakeOpenAi } from './fake-openai';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

// Источник ответов (R11, R13, R14): выбор в настройках, ключ OpenAI общий с распознаванием, Responses API потоком,
// подпись источника в окне, смена источника отменяет ответ. Только подставные серверы.

// Подставное значение для тестового сервера, настоящим ключом не является.
const OPENAI_KEY = 'sk-e2e-fake-openai-MARKER-0123';
const ANTHROPIC_KEY = 'sk-e2e-fake-anthropic-MARKER-0123';

let anthropic: FakeAnthropic;
let openai: FakeOpenAi;
let data: string;
let app: ElectronApplication;
let page: Page;

const id = (testId: string, on: Page = page) => on.locator(`[data-testid="${testId}"]`);
const reply = () => id('interview-reply');
const ask = async (text: string) => {
  await id('question').fill(text);
  await id('question').press('Enter');
};
const setSource = (source: 'chatgpt' | 'anthropic' | 'openai') => page.evaluate((s) => window.api.setSettings({ answerSource: s }), source);
const saveOpenAiKey = async () => expect(await page.evaluate((key) => window.api.saveOpenAiKey(key), OPENAI_KEY)).toEqual({ ok: true });
type ResponsesBody = { model: string; instructions: string; input: { role: string; content: { type: string; text?: string; image_url?: string }[] }[]; stream: boolean; store: boolean; max_output_tokens?: number };
const sent = (i: number) => openai.responses()[i]!.json() as unknown as ResponsesBody;

async function openSettings(): Promise<Page> {
  const [settings] = await Promise.all([app.waitForEvent('window'), id('open-settings').click()]);
  await id('settings', settings).waitFor();
  return settings;
}

test.beforeEach(async () => {
  anthropic = await startFakeAnthropic();
  openai = await startFakeOpenAi();
  data = freshDataDir({ welcomeVersion: WELCOME_VERSION, wizardStatus: 'skipped', systemAudio: false });
  ({ app, page } = await launch(data, { apiBase: anthropic.url, openaiBase: openai.url }));
  await settled(app);
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await anthropic.close();
  await openai.close();
  removeDataDir(data);
});

test('ключ OpenAI в «Ответах»: модели с /v1/models, ответ потоком через Responses API, подпись и стоимость', async () => {
  const settings = await openSettings();
  await id('source-openai', settings).check();
  await expect(id('source-state', settings)).toHaveText(strings.settings.sourceNotReady);
  await id('openai-key', settings).fill(OPENAI_KEY);
  await id('save-openai-key', settings).click();
  await expect(id('openai-key-state', settings)).toHaveText(strings.settings.keySaved);
  // Модели ответов из списка аккаунта, рекомендованная — по умолчанию; распознавание и эмбеддинги отброшены.
  await expect(id('openai-model-gpt-6-luna', settings)).toBeChecked();
  await expect(id('openai-model-gpt-4o', settings)).toBeVisible();
  await expect(id('openai-model-gpt-transcribe', settings)).toHaveCount(0);
  await id('openai-model-gpt-4o', settings).check();
  await expect(id('source-state', settings)).toHaveText(strings.settings.sourceReady('OpenAI · gpt-4o'));
  await expect(id('answer-source')).toHaveText('OpenAI · gpt-4o');
  expect(await settings.locator('[title]').count()).toBe(0);

  openai.queue({ chunks: ['Я вела ', 'команду.'], chunkDelayMs: 50, usage: { input_tokens: 1000, cached_tokens: 200, output_tokens: 100 } });
  await ask('Расскажите о себе');
  await expect(reply()).toHaveText('Я вела команду.');
  const request = openai.responses()[0]!;
  expect(request.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
  const body = sent(0);
  expect(body).toMatchObject({ model: 'gpt-4o', stream: true, store: false, max_output_tokens: expect.any(Number) as unknown });
  expect(body.instructions.startsWith(SESSION_SYSTEM_PROMPT)).toBe(true);
  expect(body.input[0]!.content.find((c) => c.type === 'input_text')!.text).toContain('<question>\nРасскажите о себе\n</question>');
  expect(body.input[0]!.content.some((c) => c.type === 'input_image')).toBe(false);
  expect(anthropic.requests).toHaveLength(0);
  // gpt-4o: 800 ввода × 2,50 + 200 кэша × 1,25 + 100 вывода × 10 за миллион.
  await expect.poll(async () => (await seam(app, (s) => s.cost())).llmUsd).toBeCloseTo((800 * 2.5 + 200 * 1.25 + 100 * 10) / 1_000_000, 9);
});

test('ключ, сохранённый в разделе «Речь», готов и в «Ответах»; удаление из «Ответов» убирает его и у распознавания', async () => {
  expect(await page.evaluate((key) => window.api.saveSttKey('openai', key), OPENAI_KEY)).toEqual({ ok: true });
  await setSource('openai');
  const pub = await page.evaluate(() => window.api.getSettings());
  expect(pub).toMatchObject({ hasOpenAiKey: true, answer: { source: 'openai', ready: true }, hasSttKeys: { openai: true } });
  expect(JSON.stringify(pub)).not.toContain(OPENAI_KEY);
  await page.evaluate(() => window.api.deleteOpenAiKey());
  expect(await page.evaluate(() => window.api.getSettings())).toMatchObject({ hasOpenAiKey: false, answer: { ready: false }, hasSttKeys: { openai: false } });
});

test('ошибки OpenAI — тексты с именем OpenAI; тело ответа не в журнале', async () => {
  await saveOpenAiKey();
  await setSource('openai');
  openai.queue({ status: 401, body: '{"error":{"message":"SECRET-BODY-401","code":"invalid_api_key"}}' });
  await ask('Вопрос раз');
  await expect(id('interview-error')).toContainText(hintErrorText({ code: 'bad-key' }, 'openai'));
  await expect(id('error-settings')).toBeVisible();
  openai.queue({ chunks: ['обры'], chunkDelayMs: 30, abort: true });
  await ask('Вопрос два');
  await expect(id('interview-error')).toContainText(hintErrorText({ code: 'interrupted' }, 'openai'));
  openai.queue({ status: 500 });
  await ask('Вопрос три');
  await expect(id('interview-error')).toContainText(hintErrorText({ code: 'server' }, 'openai'));
  await seam(app, (s) => s.journalFlush());
  const dir = join(data, 'logs');
  const journal = existsSync(dir) ? readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('') : '';
  expect(journal).toContain('openai\thttp-401');
  expect(journal).not.toContain('SECRET-BODY');
  expect(journal).not.toContain(OPENAI_KEY);
});

test('подписка ChatGPT без входа: «Войдите через ChatGPT» с переходом в настройки, запроса нет', async () => {
  await setSource('chatgpt');
  await expect(id('answer-source')).toHaveText('ChatGPT');
  await expect(id('answer-source')).toHaveAttribute('data-ready', 'false');
  await ask('Вопрос без входа');
  await expect(id('interview-refused')).toContainText(strings.interview.refused['signed-out']);
  expect(openai.requests).toHaveLength(0);
  expect(anthropic.requests).toHaveLength(0);
  const [settings] = await Promise.all([app.waitForEvent('window'), id('error-settings').click()]);
  await id('settings', settings).waitFor();
  await expect(id('source-chatgpt', settings)).toBeChecked();
  await expect(id('chatgpt-state', settings)).toHaveText(strings.settings.chatgptSignedOut);
});

test('без ключа: «Подключите источник ответов», запроса нет; ключ Anthropic — как раньше, подпись Claude', async () => {
  await setSource('anthropic');
  await ask('Вопрос без ключа');
  await expect(id('interview-refused')).toContainText('Подключите источник ответов');
  expect(anthropic.requests).toHaveLength(0);
  expect(await page.evaluate((key) => window.api.saveApiKey(key), ANTHROPIC_KEY)).toEqual({ ok: true });
  await expect(id('answer-source')).toHaveText('Claude · Haiku 5.5');
  await ask('Вопрос с ключом');
  await expect.poll(() => anthropic.requests.length).toBe(1);
  expect(anthropic.requests[0]!.headers['x-api-key']).toBe(ANTHROPIC_KEY);
});

test('смена источника во время ответа отменяет его', async () => {
  await saveOpenAiKey();
  await setSource('openai');
  openai.queue({ chunks: ['Начало'], stall: true });
  await ask('Долгий вопрос');
  await expect(reply()).toHaveText('Начало');
  await setSource('anthropic');
  await expect.poll(() => seam(app, (s) => s.interviewState().answer?.status)).toBe('cancelled');
  await expect.poll(() => openai.responses()[0]!.aborted).toBe(true);
});

test('снимок: input_image в теле; сбой захвата и отказ модели от картинки — ответ без снимка с пометкой', async () => {
  await saveOpenAiKey();
  await setSource('openai');
  await page.evaluate(() => window.api.setSettings({ withScreen: true }));
  await seam(app, (s) => s.setScreenMode('synthetic'));
  await ask('Что на экране?');
  await expect.poll(() => openai.responses().length).toBe(1);
  const image = sent(0).input[0]!.content.find((c) => c.type === 'input_image');
  expect(image?.image_url).toMatch(/^data:image\/jpeg;base64,/);

  await seam(app, (s) => s.setScreenMode('failed'));
  await ask('А теперь?');
  await expect(id('interview-screen-skipped')).toHaveText(strings.interview.screenSkipped['screen-failed']);

  await seam(app, (s) => s.setScreenMode('synthetic'));
  openai.queue({ status: 400, body: '{"error":{"code":"invalid_value","param":"input[0].content[0].image_url"}}' }, { chunks: ['Без картинки'] });
  await ask('И ещё?');
  await expect(reply()).toHaveText('Без картинки');
  await expect(id('interview-screen-skipped')).toHaveText(strings.interview.screenSkipped['image-rejected']);
  const retry = sent(openai.responses().length - 1);
  expect(retry.input[0]!.content.some((c) => c.type === 'input_image')).toBe(false);
});
