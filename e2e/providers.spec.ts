import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeDeepgram, type FakeDeepgram } from './fake-deepgram';
import { startFakeOpenAi, type FakeOpenAi } from './fake-openai';
import { freshDataDir, launch, removeDataDir, ROOT, seam, settled } from './helpers';

// Только тестовые серверы: настоящих запросов нет, микрофон подменён образцом, звук в колонки не идёт, сеть для whisper не трогается.
const OPENAI_KEY = 'sk-e2e-secret-value-7731';
const DEEPGRAM_KEY = 'dg-e2e-secret-value-5512';
const fixture = (name: string) => join(ROOT, 'e2e', 'fixtures', name);

interface Ctx {
  app: ElectronApplication;
  page: Page;
  deepgram: FakeDeepgram;
  openai: FakeOpenAi;
  output(): string;
}

async function withApp(run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const deepgram = await startFakeDeepgram();
  const openai = await startFakeOpenAi();
  const data = freshDataDir({ welcomeVersion: WELCOME_VERSION });
  const logs: string[] = [];
  const { app, page } = await launch(data, { sttBase: deepgram.url, openaiBase: openai.url, args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${fixture('speech-ru-16k.wav')}`, '--no-sandbox'] });
  app.process().stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  app.process().stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  page.on('console', (message) => logs.push(message.text()));
  try {
    await settled(app);
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'granted' }));
    await app.evaluate((_e, mode) => (globalThis as unknown as { __lpTest: { setAudioVad(m: string): void } }).__lpTest.setAudioVad(mode), 'burst');
    await page.evaluate(() => window.api.setSettings({ systemAudio: false }));
    await page.evaluate(([a, b]) => Promise.all([window.api.saveSttKey('openai', a!), window.api.saveSttKey('deepgram', b!)]), [OPENAI_KEY, DEEPGRAM_KEY]);
    await run({ app, page, deepgram, openai, output: () => logs.join('') });
    const output = logs.join('');
    expect(output).not.toContain(OPENAI_KEY);
    expect(output).not.toContain(DEEPGRAM_KEY);
  } finally {
    await app.close();
    await deepgram.close();
    await openai.close();
    removeDataDir(data);
  }
}

const listen = (page: Page) => page.locator('[data-testid=audio-toggle]').click();
const lines = (page: Page) => page.locator('[data-testid=transcript-line]');

test('OpenAI: фраза уходит на свой сервер по ключу, словарь профиля в запросе, реплика в ленте', async () => {
  await withApp(async ({ page, openai, deepgram }) => {
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'openai', vocabulary: 'дробь\nобщий знаменатель' }));
    await listen(page);
    await expect.poll(() => openai.requests.length, { timeout: 30_000 }).toBeGreaterThan(0);
    const request = openai.requests[0]!;
    expect(request.url).toBe('/v1/audio/transcriptions');
    expect(request.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(request.field('model')).toEqual(['gpt-transcribe']);
    expect(request.field('language')).toEqual(['ru']);
    expect(request.field('keywords[]')).toEqual(['дробь', 'общий знаменатель']);
    expect(request.body.includes(Buffer.from('RIFF'))).toBe(true);
    await expect(lines(page).first()).toContainText('Преподаватель: Ответ подставного OpenAI');
    expect(deepgram.attempts).toHaveLength(0);
  });
});

test('переключение провайдера без перезапуска: тот же запущенный сеанс уходит к Deepgram, словарь — параметрами keyterm', async () => {
  await withApp(async ({ page, openai, deepgram, app }) => {
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'openai' }));
    await listen(page);
    await expect.poll(() => openai.requests.length, { timeout: 30_000 }).toBeGreaterThan(0);
    const pid = app.process().pid;
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'deepgram', vocabulary: 'Пифагор, дробь' }));
    await expect.poll(() => deepgram.connections.length, { timeout: 20_000 }).toBeGreaterThan(0);
    const conn = deepgram.connections[0]!;
    expect(conn.params.getAll('keyterm')).toEqual(['Пифагор', 'дробь']);
    expect(conn.headers.authorization).toBe(`Token ${DEEPGRAM_KEY}`);
    expect(conn.url).not.toContain(DEEPGRAM_KEY);
    expect(app.process().pid).toBe(pid);
    expect((await page.evaluate(() => window.api.sttState())).provider).toBe('deepgram');
    // Интерфейс тот же: лента и кнопка на месте.
    await expect(page.locator('[data-testid=audio-toggle]')).toBeVisible();
  });
});

test('нет ключа выбранного провайдера: понятное сообщение, на чужой хост ничего не уходит', async () => {
  await withApp(async ({ page, openai }) => {
    await page.evaluate(() => window.api.deleteSttKey('openai'));
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'openai' }));
    await listen(page);
    await expect(page.locator('[data-testid=stt-no-key]')).toContainText('OpenAI');
    expect(openai.requests).toHaveLength(0);
  });
});

test('whisper без движка: сообщение с кнопкой в настройки, приложение и подсказки работают; установка без согласия отклонена и ничего не качает', async () => {
  await withApp(async ({ page, app }) => {
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'whisper' }));
    await listen(page);
    await expect(page.locator('[data-testid=stt-error-teacher]')).toContainText('движок whisper.cpp не установлен');
    await expect(page.locator('[data-testid=audio-toggle]')).toBeVisible();
    const plan = await page.evaluate(() => window.api.whisperPlan());
    expect(plan.status).toMatchObject({ engine: false, model: false });
    expect(plan.engineUrl).toMatch(/^https:\/\/github\.com\/ggml-org\/whisper\.cpp\//);
    expect(plan.modelUrl).toMatch(/^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\//);
    const refusals = await page.evaluate(async () => [
      await window.api.whisperInstall({}),
      await window.api.whisperInstall({ modelUrl: 'https://evil.example/ggml-base.bin' }),
      await window.api.whisperInstall({ engineUrl: 'https://evil.example/x.tar.gz', modelUrl: 'https://evil.example/m.bin' }),
    ]);
    expect(refusals.map((r) => r.error)).toEqual(['not-consented', 'not-consented', 'not-consented']);
    expect((await seam(app, (s) => s.sttState())).teacher.error).toBe('engine-missing');
  });
});

test('настройки: выбор провайдера, ключ OpenAI, словарь и окно согласия с адресами', async () => {
  await withApp(async ({ page, app }) => {
    await page.evaluate(() => window.api.openSettings());
    await expect.poll(() => app.windows().length).toBe(2);
    const settings = app.windows().find((w) => w !== page)!;
    await settings.waitForLoadState('domcontentloaded');
    await settings.locator('[data-testid=stt-provider-openai]').click();
    await expect(settings.locator('[data-testid=stt-provider-openai]')).toBeChecked();
    await expect(settings.locator('label[for=stt-key]')).toContainText('OpenAI');
    await settings.locator('[data-testid=vocabulary]').fill('знаменатель\nПифагор');
    await settings.locator('[data-testid=save-vocabulary]').click();
    await expect(settings.locator('[data-testid=vocabulary-saved]')).toBeVisible();
    expect((await page.evaluate(() => window.api.getSettings())).vocabulary).toBe('знаменатель\nПифагор');
    await settings.locator('[data-testid=stt-provider-whisper]').click();
    await expect(settings.locator('[data-testid=stt-provider-whisper]')).toBeChecked();
    await settings.locator('[data-testid=whisper-install]').click();
    await expect(settings.locator('[data-testid=whisper-consent-engine]')).toContainText('https://github.com/ggml-org/whisper.cpp/');
    await expect(settings.locator('[data-testid=whisper-consent-model]')).toContainText('https://huggingface.co/ggerganov/whisper.cpp/');
    // Отмена: ничего не скачивается.
    await settings.locator('[data-testid=whisper-consent-cancel]').click();
    await expect(settings.locator('[data-testid=whisper-consent]')).toHaveCount(0);
  });
});
