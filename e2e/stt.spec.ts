import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { startFakeAnthropic } from './fake-anthropic';
import { startFakeDeepgram, type FakeConnection, type FakeDeepgram } from './fake-deepgram';
import { freshDataDir, launch, removeDataDir, ROOT, seam, settled, writeConfig } from './helpers';

// Только тестовый сервер: настоящих запросов нет, микрофон подменён образцом, звук в колонки не идёт.
const KEY = 'dg-e2e-secret-value-4815';
const fixture = (name: string) => join(ROOT, 'e2e', 'fixtures', name);
const fakeMic = (file: string) => ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${fixture(file)}`, '--no-sandbox'];

interface Ctx {
  app: ElectronApplication;
  page: Page;
  fake: FakeDeepgram;
  data: string;
  /** Что приложение написало в stdout, stderr и консоль окна. */
  output(): string;
}

async function withApp(run: (ctx: Ctx) => Promise<void>, options: { key?: boolean; vad?: 'pass' | 'burst'; system?: boolean; apiBase?: string; config?: Record<string, unknown> } = {}): Promise<void> {
  const fake = await startFakeDeepgram();
  const data = freshDataDir({ welcomeVersion: WELCOME_VERSION, sttProvider: 'deepgram', ...options.config });
  const logs: string[] = [];
  const launched = await launch(data, { sttBase: fake.url, args: fakeMic('speech-ru-16k.wav'), ...(options.apiBase ? { apiBase: options.apiBase } : {}) });
  const { app, page } = launched;
  app.process().stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  app.process().stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  page.on('console', (message) => logs.push(message.text()));
  try {
    await settled(app);
    await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'granted' }));
    await app.evaluate((_e, mode) => (globalThis as unknown as { __lpTest: { setAudioVad(m: string): void } }).__lpTest.setAudioVad(mode), options.vad ?? 'pass');
    await seam(app, (s) => s.setSystemAudioFile('speech-en-16k.wav'));
    await page.evaluate((system) => window.api.setSettings({ systemAudio: system }), options.system ?? false);
    if (options.key !== false) await page.evaluate((key) => window.api.saveSttKey('deepgram', key), KEY);
    await run({ app, page, fake, data, output: () => logs.join('') });
    expect(logs.join('')).not.toContain(KEY);
  } finally {
    await app.close();
    await fake.close();
    removeDataDir(data);
  }
}

const listen = (page: Page) => page.locator('[data-testid=audio-toggle]').click();
const dot = (page: Page) => page.locator('[data-testid=audio-dot]');
const lines = (page: Page) => page.locator('[data-testid=transcript-line]');

async function connection(fake: FakeDeepgram, index = 0): Promise<FakeConnection> {
  await expect.poll(() => fake.connections.length, { timeout: 20_000 }).toBeGreaterThan(index);
  return fake.connections[index]!;
}

test('запись идёт: настройки не читаются ни на кадр, ни раз в секунду речи', async () => {
  await withApp(
    async ({ app, page }) => {
      await listen(page);
      await expect.poll(() => seam(app, (s) => s.audioFrameCount('student')), { timeout: 20_000 }).toBeGreaterThan(50);
      const framesBefore = await seam(app, (s) => s.audioFrameCount('student'));
      const readsBefore = await seam(app, (s) => s.settingsReadCount());
      await page.waitForTimeout(3000);
      const frames = (await seam(app, (s) => s.audioFrameCount('student'))) - framesBefore;
      expect(frames, 'кадры шли всё это время').toBeGreaterThan(50);
      expect((await seam(app, (s) => s.settingsReadCount())) - readsBefore).toBe(0);
    },
    { system: true },
  );
});

test('два источника: два соединения, параметры, ключ только в заголовке; в ленте время и говорящий', async () => {
  await withApp(
    async ({ page, fake }) => {
      await listen(page);
      await expect(dot(page)).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
      const first = await connection(fake, 0);
      const second = await connection(fake, 1);
      expect(fake.connections).toHaveLength(2);
      for (const conn of [first, second]) {
        expect(conn.url).toMatch(/^\/v1\/listen\?/);
        expect(conn.url).not.toContain(KEY);
        expect(conn.headers.authorization).toBe(`Token ${KEY}`);
        expect(Object.fromEntries(conn.params)).toMatchObject({ model: 'nova-3', language: 'ru', encoding: 'linear16', sample_rate: '16000', channels: '1', interim_results: 'true', endpointing: '300' });
        await expect.poll(() => conn.audio().length, { timeout: 20_000 }).toBeGreaterThan(16000);
      }
      first.results('первая реплика', { isFinal: true, speechFinal: true });
      second.results('вторая реплика', { isFinal: true, speechFinal: true });
      await expect(lines(page)).toHaveCount(2);
      await expect(page.locator('[data-testid=transcript-line][data-speaker=teacher]')).toHaveCount(1);
      await expect(page.locator('[data-testid=transcript-line][data-speaker=student]')).toHaveCount(1);
      for (const text of await lines(page).allTextContents()) expect(text).toMatch(/^\d\d:\d\d:\d\d (Я|Собеседник): (первая|вторая) реплика( Ответить на это)?$/);
    },
    { system: true },
  );
});

test('метка говорящего по источнику; partial сменяется final в той же строке; задержка на тестовом сервере', async () => {
  await withApp(async ({ page, fake, app }) => {
    await listen(page);
    const conn = await connection(fake);
    await page.evaluate(() => {
      const seen: Record<string, number> = {};
      (window as unknown as { __seen: typeof seen }).__seen = seen;
      new MutationObserver(() => {
        for (const line of document.querySelectorAll('[data-testid=transcript-line]')) {
          const text = line.textContent ?? '';
          if (text.includes('раз два') && line.getAttribute('data-final') === 'false') seen.partial ??= Date.now();
          if (text.includes('Раз, два.') && line.getAttribute('data-final') === 'true') seen.final ??= Date.now();
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await expect.poll(() => conn.audio().length, { timeout: 20_000 }).toBeGreaterThan(16000);

    const partialSent = Date.now();
    conn.results('раз два');
    await expect(page.locator('[data-testid=transcript-line][data-final=false]')).toContainText('Я: раз два');
    const finalSent = Date.now();
    conn.results('Раз, два.', { isFinal: true, speechFinal: true });
    await expect(page.locator('[data-testid=transcript-line][data-final=true]')).toContainText('Раз, два.');
    await expect(lines(page)).toHaveCount(1);

    const seen = await page.evaluate(() => (window as unknown as { __seen: { partial: number; final: number } }).__seen);
    const delays = { partialMs: seen.partial - partialSent, finalMs: seen.final - finalSent };
    console.log('Задержка приложения на тестовом сервере:', delays);
    expect(delays.partialMs).toBeLessThanOrEqual(1000);
    expect(delays.finalMs).toBeLessThanOrEqual(2000);

    const stored = await seam(app, (s) => s.transcript());
    expect(stored.map((e) => ({ speaker: e.speaker, text: e.text }))).toEqual([{ speaker: 'teacher', text: 'Раз, два.' }]);
  });
});

test('конец фразы, сервер не прислал final: через ≤ 2 с реплика закрыта, приложение просило Finalize', async () => {
  await withApp(
    async ({ page, fake }) => {
      await listen(page);
      const conn = await connection(fake);
      conn.results('без финала');
      await expect(lines(page)).toHaveCount(1);
      await expect.poll(() => conn.audio().length, { timeout: 20_000 }).toBeGreaterThan(16000);
      const before = conn.audio().length;
      await expect.poll(() => conn.audio().length, { timeout: 5000, intervals: [100] }).toBe(before);
      await expect(page.locator('[data-testid=transcript-line][data-final=true]')).toContainText('без финала', { timeout: 4000 });
      expect(conn.controls.map((c) => c.type)).toContain('Finalize');
    },
    { vad: 'burst' },
  );
});

test('обрыв: запись идёт, жёлтый статус, повторы, буфер отправляется; переполнение названо', async () => {
  await withApp(async ({ page, fake, app }) => {
    await listen(page);
    const conn = await connection(fake);
    await expect.poll(() => conn.audio().length, { timeout: 20_000 }).toBeGreaterThan(16000);

    fake.setDown(true);
    const attemptsBefore = fake.attempts.length;
    conn.kill();
    await expect(dot(page)).toHaveAttribute('data-phase', 'reconnecting');
    await expect(page.locator('[data-testid=status]')).toHaveText('Переподключение…');
    await expect(page.locator('[data-testid=stt-reconnecting-teacher]')).toContainText('Запись идёт');
    await expect(page.locator('[data-testid=audio-toggle]')).toHaveAccessibleName('Стоп');
    // 1 и 2 с: две неудачные попытки за четыре секунды, чаще нельзя.
    await page.waitForTimeout(4000);
    const attempts = fake.attempts.slice(attemptsBefore);
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.length).toBeLessThanOrEqual(3);
    expect(attempts[1]!.at - attempts[0]!.at).toBeGreaterThanOrEqual(1800);
    const buffered = await seam(app, (s) => s.sttState().teacher.bufferedSec);
    expect(buffered).toBeGreaterThanOrEqual(3);

    fake.setDown(false);
    const next = await connection(fake, 1);
    // Весь накопленный звук пришёл новому соединению, и статус вернулся.
    await expect.poll(() => next.audio().length, { timeout: 30_000 }).toBeGreaterThan(buffered * 16000 * 2);
    await expect(dot(page)).toHaveAttribute('data-phase', 'listening', { timeout: 40_000 });
    await expect(page.locator('[data-testid=status]')).toHaveText('Слушаю…');
    await expect(page.locator('[data-testid=stt-reconnecting-teacher]')).toHaveCount(0);
    expect(await seam(app, (s) => s.sttState().teacher.lostSec)).toBe(0);

    // Вторая авария, на этот раз долгая: потеря не должна пройти молча.
    fake.setDown(true);
    next.kill();
    await expect(dot(page)).toHaveAttribute('data-phase', 'reconnecting');
    await seam(app, (s) => s.sttPushSilence('teacher', 75));
    const state = await seam(app, (s) => s.sttState().teacher);
    expect(state.bufferedSec).toBeLessThanOrEqual(60);
    expect(state.lostSec).toBeGreaterThanOrEqual(15);
    await expect(page.locator('[data-testid=stt-lost-teacher]')).toContainText('не расшифровано');
  });
});

test('401, 402, 429: понятное сообщение, приложение живо, подсказки работают дальше', async () => {
  const anthropic = await startFakeAnthropic();
  try {
    await withApp(
      async ({ page, fake, app }) => {
        await page.evaluate(() => window.api.saveApiKey('sk-fake-anthropic'));
        let hints = 0;
        for (const [status, testId, text] of [
          [401, 'stt-error-teacher', 'не принял ключ'],
          [402, 'stt-error-teacher', 'кончились средства'],
          [429, 'stt-reconnecting-teacher', 'слишком много запросов'],
        ] as const) {
          fake.rejectNext({ status, body: `rejected ${KEY}` });
          await page.evaluate(() => window.api.audioToggle(true));
          const notice = page.locator(`[data-testid=${testId}]`);
          await expect(notice).toContainText(text, { timeout: 20_000 });
          expect(await notice.textContent()).not.toContain(KEY);
          if (status !== 429) await expect(page.locator('[data-testid=stt-open-settings]')).toBeVisible();
          await page.locator('[data-testid=question]').fill(`вопрос ${status}`);
          await page.locator('[data-testid=ask]').click();
          hints++;
          await expect.poll(() => seam(app, (s) => s.interviewState().answer?.status)).toBe('done');
          expect(await seam(app, (s) => s.interviewState().answer?.question)).toBe(`вопрос ${status}`);
          expect(hints).toBeGreaterThan(0);
          await page.evaluate(() => window.api.audioToggle(false));
        }
      },
      { apiBase: anthropic.url },
    );
  } finally {
    await anthropic.close();
  }
});

test('нет ключа: состояние и кнопка в настройки; ключ сохранён на ходу — расшифровка пошла; языки ru, en, авто', async () => {
  await withApp(
    async ({ page, fake, app }) => {
      const noKey = page.locator('[data-testid=stt-no-key]');
      await expect(noKey).toContainText('Нет ключа Deepgram');
      await listen(page);
      await expect(dot(page)).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
      await page.waitForTimeout(300);
      expect(fake.attempts).toHaveLength(0);
      expect(await seam(app, (s) => s.sttState().teacher)).toMatchObject({ status: 'error', error: 'no-key', bufferedSec: 0 });

      await page.locator('[data-testid=stt-open-settings]').click();
      await expect.poll(() => seam(app, (s) => s.isSettingsOpen())).toBe(true);
      await expect.poll(() => app.windows().find((w) => w.url().includes('settings'))).toBeTruthy();
      const settings = app.windows().find((w) => w.url().includes('settings'))!;
      await expect(settings.locator('[data-testid=stt-key-state]')).toHaveText('Ключа пока нет');
      await expect(settings.locator('[data-testid=stt-language-ru]')).toBeChecked();
      await settings.locator('[data-testid=stt-key]').fill(KEY);
      await settings.locator('[data-testid=save-stt-key]').click();
      await expect(settings.locator('[data-testid=stt-key-state]')).toHaveText('Ключ сохранён');
      await expect(settings.locator('[data-testid=stt-key]')).toHaveValue('');
      expect(await page.evaluate(() => JSON.stringify(window.api.getSettings()))).not.toContain(KEY);
      await expect(noKey).toHaveCount(0);
      const conn = await connection(fake);
      expect(conn.params.get('language')).toBe('ru');

      for (const [language, code, index] of [['en', 'en', 1], ['auto', 'multi', 2]] as const) {
        await settings.locator(`[data-testid=stt-language-${language}]`).click();
        await expect(settings.locator(`[data-testid=stt-language-${language}]`)).toBeChecked();
        await page.evaluate(() => window.api.audioToggle(false));
        await page.evaluate(() => window.api.audioToggle(true));
        expect((await connection(fake, index)).params.get('language')).toBe(code);
      }
      await settings.locator('[data-testid=delete-stt-key]').click();
      await expect(noKey).toBeVisible();
    },
    { key: false },
  );
});

test('вкладка «Подсказки»: лента до 5 строк и раскрывается; источник; Cmd+Shift+R; индикатор записи на обеих вкладках', async () => {
  await withApp(async ({ page, fake, app }) => {
    const toggle = page.locator('[data-testid=audio-toggle]');
    await expect(toggle).toBeVisible();
    await expect(page.locator('.topbar [data-testid=audio-dot]')).toBeVisible();
    await expect(page.locator('.topbar [data-testid=audio-toggle]')).toHaveCount(0);
    await expect(page.locator('[data-testid=transcript] [data-testid=audio-level-teacher]')).toBeVisible();
    await expect(page.locator('[data-testid=transcript-empty]')).toBeVisible();

    // Хоткей включает и выключает: действие то же, что у настоящего нажатия.
    await app.evaluate((_e, accelerator) => (globalThis as unknown as { __lpTest: { hotkey(a: string): void } }).__lpTest.hotkey(accelerator), HOTKEYS.listen);
    await expect(dot(page)).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
    expect(await seam(app, (s) => s.hotkeyNames())).toContain(HOTKEYS.listen);

    const conn = await connection(fake);
    for (let i = 1; i <= 7; i++) conn.results(`реплика номер ${i}`, { isFinal: true, speechFinal: true, start: i });
    await expect(page.locator('[data-testid=transcript-toggle]')).toContainText('7');
    await expect(lines(page)).toHaveCount(5);
    await expect(lines(page).last()).toContainText('реплика номер 7');
    await page.locator('[data-testid=transcript-toggle]').click();
    await expect(lines(page)).toHaveCount(7);
    await expect(page.locator('[data-testid=transcript]')).toHaveAttribute('data-expanded', 'true');
    await page.locator('[data-testid=transcript-toggle]').click();
    await expect(lines(page)).toHaveCount(5);

    // На вкладке конспекта управление скрыто, индикатор остаётся.
    await page.locator('[data-testid=tab-notes]').click();
    await expect(toggle).toBeHidden();
    await expect(page.locator('.topbar [data-testid=audio-dot]')).toBeVisible();
    await page.locator('[data-testid=tab-hints]').click();

    // Переключатель источника действует сразу.
    await expect(page.locator('[data-testid=source-mic]')).toHaveAttribute('aria-checked', 'true');
    await page.locator('[data-testid=source-both]').click();
    await expect(page.locator('[data-testid=source-both]')).toHaveAttribute('aria-checked', 'true');
    await expect.poll(() => seam(app, (s) => s.sttState().student.status), { timeout: 20_000 }).toBe('open');

    await app.evaluate((_e, accelerator) => (globalThis as unknown as { __lpTest: { hotkey(a: string): void } }).__lpTest.hotkey(accelerator), HOTKEYS.listen);
    await expect(dot(page)).toHaveAttribute('data-phase', 'off', { timeout: 20_000 });
    await expect.poll(() => fake.connections.every((c) => c.socket.readyState === c.socket.CLOSED)).toBe(true);
  });
});

test('падение интерфейса: расшифровка на месте; на диске нет ни текста, ни ключа открытым текстом', async () => {
  await withApp(async ({ page, fake, app, data }) => {
    await listen(page);
    const conn = await connection(fake);
    const marker = 'уникальнаяфразадляпоиска';
    conn.results(marker, { isFinal: true, speechFinal: true });
    await expect(lines(page)).toHaveCount(1);
    await expect.poll(() => conn.audio().length, { timeout: 20_000 }).toBeGreaterThan(32000);

    await seam(app, (s) => s.crashRenderer());
    // Страница Playwright умерла вместе с процессом: читаем новое окно напрямую.
    const inWindow = <T,>(code: string) => app.evaluate(({ BrowserWindow }, js) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))!.webContents.executeJavaScript(js) as Promise<T>, code);
    await expect.poll(() => inWindow<string | undefined>(`document.querySelector('[data-testid=transcript-line]')?.textContent`).catch(() => undefined), { timeout: 20_000 }).toContain(marker);

    await inWindow('window.api.audioToggle(false)');
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [];
      return stat.isDirectory() ? walk(path) : [path];
    });
    const files = walk(data);
    expect(files.some((f) => f.endsWith('deepgram-key.enc'))).toBe(true);
    expect(files.filter((f) => /\.(wav|pcm|raw|webm|ogg)$/i.test(f))).toEqual([]);
    for (const file of files) {
      const content = readFileSync(file);
      expect(content.includes(KEY), file).toBe(false);
      expect(content.includes(Buffer.from(marker)), file).toBe(false);
    }
  });
});

test('напоминание о речи показывается и тем, кто закрыл старое, один раз', async () => {
  const data = freshDataDir();
  writeConfig(data, { welcomeShown: true, sttProvider: 'deepgram' });
  let launched = await launch(data);
  try {
    const welcome = launched.page.locator('[data-testid=welcome]');
    await expect(welcome).toContainText('Deepgram');
    await expect(welcome).toContainText('речь собеседника');
    await expect(welcome).toContainText('предупредить собеседников');
    await expect(welcome).toContainText('родителей');
    await launched.page.locator('[data-testid=welcome-ok]').click();
    await expect(welcome).toHaveCount(0);
    await launched.app.close();
    launched = await launch(data);
    await settled(launched.app);
    await expect(launched.page.locator('[data-testid=answer]')).toBeVisible();
    await expect(launched.page.locator('[data-testid=welcome]')).toHaveCount(0);
  } finally {
    await launched.app.close();
    removeDataDir(data);
  }
});
