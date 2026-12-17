import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { hintErrorText, strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { DEFAULT_MODEL } from '../src/shared/llm';
import { SESSION_SYSTEM_PROMPT } from '../src/shared/interview';
import { SCREEN_CAPTURE_TIMEOUT_MS } from '../src/main/screen-service';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { cgWindows, freshDataDir, launch, removeDataDir, seam, settled, writeConfig } from './helpers';

// Окно ответа сеанса: поле, «Дать ответ», поток, ошибки, снимок по переключателю, хоткеи, вид окна, настройки ключа.

const isMac = process.platform === 'darwin';
// Подставное значение для тестового сервера, настоящим ключом не является.
const API_KEY = 'sk-e2e-fake-key-MARKER-0123456789';

let server: FakeAnthropic;
let data: string;
let app: ElectronApplication;
let page: Page;
let logs: string;

async function start(dir: string): Promise<void> {
  ({ app, page } = await launch(dir, { apiBase: server.url }));
  logs = '';
  app.process().stdout?.on('data', (d) => (logs += String(d)));
  app.process().stderr?.on('data', (d) => (logs += String(d)));
  await settled(app);
}

test.beforeEach(async () => {
  server = await startFakeAnthropic();
  data = freshDataDir();
  await start(data);
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await server.close();
  removeDataDir(data);
});

const saveKey = async () => {
  expect(await page.evaluate((key) => window.api.saveApiKey(key), API_KEY)).toEqual({ ok: true });
};
const question = () => page.locator('[data-testid=question]');
const answer = () => page.locator('[data-testid=answer]');
const reply = () => page.locator('[data-testid=interview-reply]');
const status = () => page.locator('[data-testid=status]');
const phase = (p: string) => expect(answer()).toHaveAttribute('data-state', p);
const hotkey = (accelerator: string) => app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), accelerator);
type Body = { system: { text: string }[]; messages: { role: string; content: unknown }[]; model: string; max_tokens: number; thinking?: unknown };
const body = (i: number) => server.requests[i]!.body as unknown as Body;
const userText = (i: number): string => {
  const content = body(i).messages[0]!.content;
  return typeof content === 'string' ? content : (content as { type: string; text?: string }[]).find((p) => p.type === 'text')!.text!;
};
const asked = (i: number) => /<question>\n([\s\S]*?)\n<\/question>/.exec(userText(i))?.[1];

async function ask(text: string) {
  await question().fill(text);
  await question().press('Enter');
}

test('Enter отправляет: «Пишу ответ», поток, готово; запрос — промпт сеанса и вопрос из поля', async () => {
  await saveKey();
  server.queue({ chunks: ['Дробь — ', 'это часть целого.'], firstDelayMs: 700, chunkDelayMs: 150 });
  await expect(reply()).toHaveText(strings.interview.replyEmpty);
  await ask('Что такое дробь?');
  await phase('generating');
  await expect(status()).toHaveText(strings.chat.thinking);
  await expect(question()).toHaveValue('');
  await expect(page.locator('[data-testid=stop]')).toBeVisible();
  await expect(status()).toHaveText(strings.chat.streaming);
  await phase('ready');
  await expect(reply()).toHaveText('Дробь — это часть целого.');
  await expect(status()).toHaveText(strings.chat.ready);
  await expect(page.locator('[data-testid=stop]')).toHaveCount(0);

  const seen = server.requests[0];
  expect(seen?.path).toBe('/v1/messages');
  expect(seen?.headers['x-api-key']).toBe(API_KEY);
  expect(seen?.headers['anthropic-version']).toBe('2023-06-01');
  expect(seen?.body).toMatchObject({ model: DEFAULT_MODEL, max_tokens: 800, stream: true, thinking: { type: 'disabled' } });
  expect(body(0).system[0]!.text).toBe(SESSION_SYSTEM_PROMPT);
  expect(body(0).messages).toHaveLength(1);
  expect(asked(0)).toBe('Что такое дробь?');
});

test('Shift+Enter — новая строка; кнопка отправки работает', async () => {
  await saveKey();
  await question().focus();
  await question().pressSequentially('раз');
  await question().press('Shift+Enter');
  await question().pressSequentially('два');
  await expect(question()).toHaveValue('раз\nдва');
  expect(server.requests).toHaveLength(0);
  await page.locator('[data-testid=ask]').click();
  await expect.poll(() => server.requests.length).toBe(1);
  expect(asked(0)).toBe('раз\nдва');
});

for (const [name, send] of [
  ['Enter', () => question().press('Enter')],
  ['кнопка в поле', () => page.locator('[data-testid=ask]').click()],
  ['кнопка в строке действий', () => page.locator('[data-testid=ask-action]').click()],
] as const) {
  test(`пустое поле и пустая лента, ${name}: «Пока нечего отвечать», запроса и снимка нет`, async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await question().focus();
    await send();
    await expect(page.locator('[data-testid=interview-refused]')).toHaveText(strings.interview.refused['no-question']);
    await page.waitForTimeout(200);
    expect(server.requests).toHaveLength(0);
    expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
  });
}

test('нет ключа: понятный текст с кнопкой в настройки, вопрос остаётся в поле, запроса нет', async () => {
  await ask('вопрос без ключа');
  await expect(page.locator('[data-testid=interview-refused]')).toContainText(strings.interview.refused['no-key']);
  await expect(question()).toHaveValue('вопрос без ключа');
  expect(server.requests).toHaveLength(0);
  const [settingsPage] = await Promise.all([app.waitForEvent('window'), page.locator('[data-testid=error-settings]').click()]);
  await settingsPage.locator('[data-testid=settings]').waitFor();
  expect(await seam(app, (s) => s.isSettingsOpen())).toBe(true);
});

test('«Стоп» и хоткей рвут поток: текст остаётся с пометкой «отменено»; новый вопрос отменяет прежний', async () => {
  await saveKey();
  server.queue({ chunks: ['Начало ответа'], stall: true }, { chunks: ['Второй'], stall: true }, { chunks: ['Незаконченный'], stall: true }, { chunks: ['Новый ответ'] });
  await ask('первый');
  await expect(reply()).toContainText('Начало ответа');
  await page.locator('[data-testid=stop]').click();
  await expect(page.locator('[data-testid=interview-cancelled]')).toBeVisible();
  await expect(reply()).toContainText('Начало ответа');
  await expect(status()).toHaveText(strings.chat.cancelled);
  await expect.poll(() => server.requests[0]?.aborted).toBe(true);

  await ask('второй');
  await expect(reply()).toContainText('Второй');
  await hotkey(HOTKEYS.cancel);
  await expect(page.locator('[data-testid=interview-cancelled]')).toBeVisible();
  await expect.poll(() => server.requests[1]?.aborted).toBe(true);

  await ask('третий');
  await expect(reply()).toContainText('Незаконченный');
  await ask('четвёртый');
  await expect(reply()).toHaveText('Новый ответ');
  await expect.poll(() => server.requests[2]?.aborted).toBe(true);
  // Прежний ответ — в прежних ответах, а не отдельной перепиской.
  expect(body(3).messages).toHaveLength(1);
});

test('длинный ответ: начало остаётся на виду, хоткеи прокручивают шагом 120 px без фокуса', async () => {
  await saveKey();
  const long = Array.from({ length: 40 }, (_, i) => `Предложение ${i + 1} длинного ответа.`).join(' ');
  server.queue({ chunks: [long] });
  await ask('длинно');
  await phase('ready');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await answer().evaluate((el) => el.scrollTop)).toBe(0);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(120);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(240);
  await hotkey(HOTKEYS.scrollUp);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(120);
});

test('разметка в ответе — простой текст: ничего не выполняется, не загружается, не открывается', async () => {
  await saveKey();
  const base = server.url;
  const html = `<script>window.__pwned = 1</script><img src="${base}/raw.png" onerror="window.__pwned = 2"><a href="${base}/a">ссылка</a>`;
  server.queue({ chunks: [html] });
  await ask('вред');
  await phase('ready');
  await expect(reply()).toHaveText(html);
  for (const tag of ['script', 'img', 'a', 'iframe']) await expect(reply().locator(tag)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(server.otherHits).toEqual([]);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});

test.describe('сбои: понятное сообщение, «Повторить» работает, приложение живо', () => {
  test('401 с заголовками в теле ответа: ни ключа, ни заголовков нигде; кнопка в настройки', async () => {
    await saveKey();
    server.queue({ status: 401, echoHeaders: true });
    await ask('вопрос');
    await phase('error');
    await expect(status()).toHaveText(strings.errors.badKey);
    await expect(page.locator('[data-testid=interview-error]')).toContainText(strings.errors.badKey);
    await expect(page.locator('[data-testid=error-settings]')).toBeVisible();
    const dom = await page.locator('body').innerHTML();
    expect(dom).not.toContain(API_KEY);
    expect(dom).not.toContain('x-api-key');
    const state = JSON.stringify(await seam(app, (s) => s.interviewState()));
    expect(state).not.toContain(API_KEY);
    expect(state).not.toContain('x-api-key');
    expect(logs).not.toContain(API_KEY);
  });

  test('429 с большим retry-after: повтора нет, сказано через сколько; «Повторить» — тот же вопрос', async () => {
    await saveKey();
    server.queue({ status: 429, headers: { 'retry-after': '42' } }, { chunks: ['После повтора'] });
    await ask('вопрос');
    await phase('error');
    await expect(status()).toHaveText(hintErrorText({ code: 'rate-limited' }));
    expect(server.requests).toHaveLength(1);
    await page.locator('[data-testid=interview-retry]').click();
    await expect(reply()).toHaveText('После повтора');
    expect(asked(1)).toBe('вопрос');
  });

  test('429 в пределах 10 с: один тихий повтор, ответ доходит', async () => {
    await saveKey();
    server.queue({ status: 429, headers: { 'retry-after': '1' } }, { chunks: ['После паузы'] });
    await ask('вопрос');
    await expect(reply()).toHaveText('После паузы');
    expect(server.requests).toHaveLength(2);
  });

  test('529 и 500: сообщение в статусе', async () => {
    await saveKey();
    server.queue({ status: 529, headers: { 'retry-after': '99' } }, { status: 500 });
    await ask('а');
    await expect(status()).toContainText(strings.errors.overloaded);
    await ask('б');
    await expect(status()).toHaveText(strings.errors.server);
  });

  test('думание съело лимит, текста нет: повтор с удвоенным лимитом, затем понятная ошибка', async () => {
    await saveKey();
    server.queue({ thinking: true, chunks: [], stopReason: 'max_tokens' }, { thinking: true, chunks: [], stopReason: 'max_tokens' });
    await ask('вопрос');
    await phase('error');
    await expect(status()).toHaveText(strings.errors.emptyResponse);
    expect(server.requests.map((_, i) => body(i).max_tokens)).toEqual([800, 1600]);
  });

  test('обрыв потока: понятная ошибка, «Повторить» доступен', async () => {
    await saveKey();
    server.queue({ chunks: ['Часть ответа'], abort: true, chunkDelayMs: 100 });
    await ask('вопрос');
    await phase('error');
    await expect(status()).toHaveText(strings.errors.interrupted);
    await expect(page.locator('[data-testid=interview-retry]')).toBeEnabled();
  });

  test('нет сети: сообщение', async () => {
    await saveKey();
    await server.close();
    await ask('без сети');
    await phase('error');
    await expect(status()).toHaveText(strings.errors.network);
    server = await startFakeAnthropic();
  });
});

test.describe('снимок экрана — переключателем, по умолчанию выключен (G04)', () => {
  const jpegWidth = (base64: string): number => {
    const bytes = Buffer.from(base64, 'base64');
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    for (let i = 2; i < bytes.length; ) {
      const marker = bytes[i + 1] ?? 0;
      if (marker >= 0xc0 && marker <= 0xc3) return bytes.readUInt16BE(i + 7);
      i += 2 + bytes.readUInt16BE(i + 2);
    }
    throw new Error('нет размера в JPEG');
  };

  test('выключен: захват не зовётся, картинки нет; включён — JPEG шириной 1600 только в своём запросе, на диск не попадает', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await expect(page.locator('[data-testid=interview-screen]')).not.toBeChecked();
    await ask('что тут?');
    await phase('ready');
    expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
    expect(JSON.stringify(body(0))).not.toContain('"image"');

    await page.locator('[data-testid=interview-screen]').check();
    await expect.poll(async () => (await page.evaluate(() => window.api.getSettings())).withScreen).toBe(true);
    await ask('а теперь?');
    await phase('ready');
    expect(await seam(app, (s) => s.screenCaptureCount())).toBe(1);
    const content = body(1).messages[0]!.content as { type: string; source?: { media_type: string; data: string }; text?: string }[];
    expect(content[0]?.type).toBe('image');
    expect(content[0]?.source?.media_type).toBe('image/jpeg');
    expect(jpegWidth(content[0]?.source?.data ?? '')).toBe(1600);
    await expect(page.locator('[data-testid=interview-panel]')).toContainText(strings.interview.screenMark);
    expect(await seam(app, (s) => s.interviewState().answer?.withScreen)).toBe(true);

    const images = (readdirSync(data, { recursive: true }) as string[]).filter((f) => /\.(jpe?g|png|bmp|webp)$/i.test(f));
    expect(images).toEqual([]);
  });

  test('нет разрешения или сбой захвата: ответ приходит без снимка, защита окна на месте', async () => {
    await saveKey();
    await page.locator('[data-testid=interview-screen]').check();
    await seam(app, (s) => s.setScreenMode('failed'));
    await ask('вопрос со снимком');
    await phase('ready');
    expect(JSON.stringify(body(0))).not.toContain('"image"');
    expect(await seam(app, (s) => s.interviewState().answer?.withScreen)).toBe(false);
    await expect(page.locator('[data-testid=interview-panel]')).not.toContainText(strings.interview.screenMark);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isContentProtected())).toBe(true);
  });

  test('зависший захват не держит ответ дольше предела; отмена во время захвата запрос не отправляет', async () => {
    await saveKey();
    await page.locator('[data-testid=interview-screen]').check();
    await seam(app, (s) => s.setScreenMode('hung'));
    await ask('отменю');
    await page.locator('[data-testid=stop]').click();
    await page.waitForTimeout(SCREEN_CAPTURE_TIMEOUT_MS + 300);
    expect(server.requests, 'отменённый запрос не ушёл и после предела').toHaveLength(0);

    const started = Date.now();
    await ask('дождусь');
    await phase('ready');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(SCREEN_CAPTURE_TIMEOUT_MS - 200);
    expect(elapsed).toBeLessThan(SCREEN_CAPTURE_TIMEOUT_MS + 2000);
  });
});

test.describe('хоткеи', () => {
  test('Cmd+Shift+Enter: текст из поля уходит; скрытое окно показывается без фокуса', async () => {
    await saveKey();
    await question().fill('из поля');
    await seam(app, (s) => s.toggle());
    await hotkey(HOTKEYS.askText);
    await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
    await expect.poll(() => server.requests.length).toBe(1);
    expect(asked(0)).toBe('из поля');
    await phase('ready');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused())).toBe(false);
  });

  test('Cmd+Shift+K снимает сквозные клики, показывает скрытое окно и ставит курсор', async () => {
    await seam(app, (s) => s.toggleClickThrough());
    await expect(page.locator('[data-testid=overlay]')).toHaveClass(/overlay-click-through/);
    await seam(app, (s) => s.toggle());
    await hotkey(HOTKEYS.focusInput);
    await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
    await expect(page.locator('[data-testid=overlay]')).not.toHaveClass(/overlay-click-through/);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('question');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isContentProtected())).toBe(true);
  });

  test('все комбинации зарегистрированы настоящим globalShortcut', async () => {
    const registered = await app.evaluate(({ globalShortcut }, names) => names.map((n) => globalShortcut.isRegistered(n)), Object.values(HOTKEYS));
    expect(registered.every(Boolean), Object.values(HOTKEYS).join(', ')).toBe(true);
    await expect(page.locator('[data-testid=hotkey-warning]')).toHaveCount(0);
    const text = await page.locator('[data-testid=overlay]').innerText();
    for (const label of [/Shift\+Enter/, /Shift\+K/, /Shift\+↑/, /Shift\+H/, /Shift\+T/]) expect(text).toMatch(label);
  });

  test('без мыши: кнопки доступны по Tab, фокус виден, Esc закрывает панель', async () => {
    await saveKey();
    server.queue({ chunks: ['a'], stall: true });
    await ask('вопрос');
    await expect(page.locator('[data-testid=stop]')).toBeVisible();
    await page.locator('[data-testid=indicator]').focus();
    const reached = new Set<string>();
    for (let i = 0; i < 18; i++) {
      await page.keyboard.press('Tab');
      reached.add(await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? ''));
    }
    for (const id of ['opacity', 'open-settings', 'close', 'ask-action', 'stop', 'question', 'ask', 'hint-bar-dismiss']) expect([...reached]).toContain(id);

    await page.locator('[data-testid=ask-action]').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    expect(await page.locator('[data-testid=ask-action]').evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');

    await page.locator('[data-testid=indicator]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-testid=check-panel]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid=check-panel]')).toHaveCount(0);
  });
});

test.describe('окно по образцу', () => {
  test('800×240: нет переключателя режима; строки на месте; самопроверка открывается панелью; подсказка скрывается навсегда', async () => {
    const overlay = await page.locator('[data-testid=overlay]').boundingBox();
    expect([overlay?.width, overlay?.height]).toEqual([800, 240]);
    for (const gone of ['mode-lesson', 'mode-interview', 'end-session', 'previous', 'next', 'interview-auto']) await expect(page.locator(`[data-testid=${gone}]`), gone).toHaveCount(0);
    for (const id of ['status', 'indicator', 'opacity', 'open-settings', 'close', 'ask-action', 'question', 'ask', 'hint-bar', 'answer']) {
      await expect(page.locator(`[data-testid=${id}]`), id).toBeVisible();
    }
    const answerBox = await answer().boundingBox();
    expect(answerBox?.height).toBeGreaterThan(60);
    expect((await question().boundingBox())?.y, 'поле над ответом').toBeLessThan(answerBox?.y ?? 0);

    await page.locator('[data-testid=indicator]').click();
    await expect(page.locator('[data-testid=check-panel]')).toBeVisible();
    await page.locator('[data-testid=check-panel-close]').click();
    await expect(page.locator('[data-testid=check-panel]')).toHaveCount(0);

    await page.locator('[data-testid=hint-bar-dismiss]').click();
    await expect(page.locator('[data-testid=hint-bar]')).toHaveCount(0);
    await app.close();
    await start(data);
    await expect(answer()).toBeVisible();
    await expect(page.locator('[data-testid=hint-bar]')).toHaveCount(0);
  });

  test('320×240: ничего не срезано, ввод работает', async () => {
    await saveKey();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ width: 320, height: 240 }));
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([320, 240]);
    for (const id of ['status', 'indicator', 'opacity', 'open-settings', 'close', 'ask-action', 'question', 'ask', 'answer']) {
      const box = await page.locator(`[data-testid=${id}]`).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box?.x ?? -1, `${id} слева`).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0), `${id} справа`).toBeLessThanOrEqual(320);
      expect((box?.y ?? 0) + (box?.height ?? 0), `${id} снизу`).toBeLessThanOrEqual(240);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    server.queue({ chunks: ['Ответ в узком окне'] });
    await ask('вопрос');
    await expect(reply()).toHaveText('Ответ в узком окне');
  });

  test('прежний размер 460×640 сбрасывается один раз; выбранный потом сохраняется', async () => {
    await app.close();
    const old = freshDataDir();
    writeConfig(old, { welcomeVersion: WELCOME_VERSION, opacity: 70, bounds: { x: 100, y: 100, width: 460, height: 640 } });
    await start(old);
    const size = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getBounds());
    expect(await size()).toMatchObject({ width: 800, height: 240 });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getOpacity())).toBeCloseTo(0.7, 2);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 100, y: 100, width: 460, height: 640 }));
    await app.close();
    await start(old);
    expect(await size()).toMatchObject({ width: 460, height: 640 });
    await app.close();
    removeDataDir(old);
    await start(data);
  });

  for (const [who, config] of [
    ['обновившийся с сохранённым ключом', { welcomeVersion: 2, wizardStatus: 'skipped' }],
    ['новый пользователь', {}],
  ] as const) {
    test(`${who}: пока предупреждение открыто, запрос не идёт и снимка нет; решает main`, async () => {
      await app.close();
      const dir = freshDataDir(config);
      await start(dir);
      await saveKey();
      // Новая установка начинает с подписки ChatGPT: здесь проверяется предупреждение, источник — ключ Anthropic.
      await page.evaluate(() => window.api.setSettings({ answerSource: 'anthropic' }));
      await seam(app, (s) => s.setScreenMode('synthetic'));
      await expect(page.locator('[data-testid=welcome]')).toBeVisible();
      await expect(page.locator('[data-testid=welcome]')).toContainText(strings.welcome.cloud);
      await seam(app, (s) => s.toggle());
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => seam(app, (s) => s.isVisible()), 'хоткей показывает окно с предупреждением').toBe(true);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused()), 'фокус у созвона').toBe(false);
      expect(await page.evaluate(() => window.api.interviewGenerate({ question: 'в обход окна' })), 'main отказывает сам').toEqual({ refused: 'welcome' });
      await question().evaluate((el) => (el as HTMLTextAreaElement).focus());
      await question().fill('черновик');
      await question().press('Enter');
      await expect(question(), 'текст не пропал').toHaveValue('черновик');
      await page.waitForTimeout(200);
      expect(server.requests).toHaveLength(0);
      expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);

      await page.locator('[data-testid=welcome-ok]').click();
      await expect(page.locator('[data-testid=welcome]')).toHaveCount(0);
      if (await page.locator('[data-testid=wizard]').count()) await page.keyboard.press('Escape');
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(1);
      expect(asked(0)).toBe('черновик');
      expect(JSON.stringify(body(0)), 'снимок по умолчанию выключен').not.toContain('"image"');
      await app.close();
      removeDataDir(dir);
      await start(data);
    });
  }

  test('предупреждение первого запуска: один раз, закрывается с клавиатуры; про снимок — «если включите»', async () => {
    await app.close();
    const fresh = freshDataDir({});
    await start(fresh);
    const welcome = page.locator('[data-testid=welcome]');
    // Версия 5: новая установка отвечает через подписку ChatGPT — текст называет её, а не Anthropic.
    await expect(welcome).toContainText('через вашу подписку ChatGPT');
    await expect(welcome).toContainText('только если вы включите «Снимок к ответу»');
    await expect(page.locator('[data-testid=welcome-speech]')).toContainText('на этом компьютере');
    await expect(welcome).toContainText('предупредить собеседников');
    await expect(page.locator('[data-testid=welcome-ok]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(welcome).toHaveCount(0);
    await expect(page.locator('[data-testid=wizard]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid=wizard]')).toHaveCount(0);
    await expect(question()).toBeFocused();
    await app.close();
    await start(fresh);
    await expect(answer()).toBeVisible();
    await expect(page.locator('[data-testid=welcome]')).toHaveCount(0);
    await app.close();
    removeDataDir(fresh);
    await start(data);
  });
});

test.describe('настройки', () => {
  async function openSettings(): Promise<Page> {
    const [settingsPage] = await Promise.all([app.waitForEvent('window'), page.locator('[data-testid=open-settings]').click()]);
    await settingsPage.locator('[data-testid=settings]').waitFor();
    return settingsPage;
  }

  function filesOf(dir: string): string[] {
    return (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f)).filter((f) => lstatSync(f).isFile());
  }

  test('окно защищено до показа; title и системных выпадающих списков нет; раздела «Собеседование» нет', async () => {
    const settingsPage = await openSettings();
    const lifecycle = await seam(app, (s) => s.lifecycle());
    expect(lifecycle.indexOf('settings-content-protection')).toBeGreaterThanOrEqual(0);
    expect(lifecycle.indexOf('settings-content-protection')).toBeLessThan(lifecycle.indexOf('settings-show'));
    const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ protected: w.isContentProtected() })));
    expect(windows).toHaveLength(2);
    expect(windows.every((w) => w.protected)).toBe(true);
    expect(await settingsPage.locator('[title]').count()).toBe(0);
    expect(await settingsPage.locator('select').count()).toBe(0);
    for (const gone of ['nav-interview', 'section-interview', 'mode-setting', 'auto-hint', 'interview-auto-setting', 'replica-count']) await expect(settingsPage.locator(`[data-testid=${gone}]`), gone).toHaveCount(0);
    await expect(settingsPage.locator('[data-testid=settings-screen]')).not.toBeChecked();
    if (isMac) {
      const pid = await app.evaluate(() => process.pid);
      const row = cgWindows(pid).find((c) => c.width === 520 && c.height === 560);
      expect(row?.sharing, 'WindowServer: окно настроек закрыто от захвата').toBe(0);
    }
    await settingsPage.keyboard.press('Escape').catch(() => undefined);
    await expect.poll(() => seam(app, (s) => s.isSettingsOpen())).toBe(false);
  });

  test('ключ: сохраняется зашифрованным, в renderer не возвращается, нет в файлах и логах; можно удалить', async () => {
    const settingsPage = await openSettings();
    const keyState = settingsPage.locator('[data-testid=key-state]');
    await expect(keyState).toHaveText(strings.settings.keyMissing);
    await settingsPage.locator('[data-testid=api-key]').fill(API_KEY);
    await settingsPage.locator('[data-testid=save-key]').click();
    await expect(keyState).toHaveText(strings.settings.keySaved);
    await expect(settingsPage.locator('[data-testid=api-key]')).toHaveValue('');

    const fromIpc = await settingsPage.evaluate(() => window.api.getSettings());
    expect(fromIpc.hasApiKey).toBe(true);
    expect(JSON.stringify(fromIpc)).not.toContain(API_KEY);
    expect(await settingsPage.locator('body').innerHTML()).not.toContain(API_KEY);

    server.queue({ chunks: ['ок'] });
    await ask('проверка');
    await phase('ready');
    expect(server.requests[0]?.headers['x-api-key']).toBe(API_KEY);

    await settingsPage.keyboard.press('Escape').catch(() => undefined);
    await app.close();
    const needles = [API_KEY, Buffer.from(API_KEY).toString('base64'), Buffer.from(API_KEY).toString('hex'), Buffer.from(API_KEY, 'utf16le').toString('latin1')];
    const files = filesOf(data);
    expect(files.some((f) => f.endsWith('api-key.enc'))).toBe(true);
    for (const file of files) {
      const content = readFileSync(file).toString('latin1');
      for (const needle of needles) expect(content.includes(needle), file).toBe(false);
    }
    expect(logs).not.toContain(API_KEY);

    await start(data);
    server.queue({ chunks: ['после перезапуска'] });
    await ask('снова');
    await phase('ready');
    expect(server.requests[1]?.headers['x-api-key']).toBe(API_KEY);
    await page.evaluate(() => window.api.deleteApiKey());
    expect((await page.evaluate(() => window.api.getSettings())).hasApiKey).toBe(false);
    expect(filesOf(data).some((f) => f.endsWith('api-key.enc'))).toBe(false);
  });

  test('неверный вид ключа: понятное сообщение, значение не сохранено', async () => {
    const settingsPage = await openSettings();
    await settingsPage.locator('[data-testid=api-key]').fill('ключ с пробелами');
    await settingsPage.locator('[data-testid=save-key]').click();
    await expect(settingsPage.locator('[data-testid=key-error]')).toHaveText(strings.settings.keyErrors['invalid-key']);
    await expect(settingsPage.locator('[data-testid=key-state]')).toHaveText(strings.settings.keyMissing);
  });

  test('модель идёт в запрос; «Как отвечать» — блоком <user_instructions> после встроенного; пустое поле его убирает', async () => {
    await saveKey();
    const settingsPage = await openSettings();
    await expect(settingsPage.locator('[data-testid=answer-instructions]')).toHaveValue('');
    await settingsPage.locator('[data-testid="model-claude-sonnet-5-5"]').check();
    await settingsPage.locator('[data-testid=answer-instructions]').fill('Мой промпт');
    await settingsPage.locator('[data-testid=save-instructions]').click();
    await expect(settingsPage.locator('[data-testid=instructions-saved]')).toHaveText(strings.settings.instructionsSaved);

    await ask('а');
    await phase('ready');
    expect(body(0).model).toBe('claude-sonnet-5-5');
    expect(body(0).thinking).toEqual({ type: 'between_tools' });
    expect(body(0).system[0]!.text).toBe(`${SESSION_SYSTEM_PROMPT}\n\n<user_instructions>\nМой промпт\n</user_instructions>`);

    await settingsPage.locator('[data-testid=answer-instructions]').fill('');
    await settingsPage.locator('[data-testid=save-instructions]').click();
    await expect.poll(async () => (await page.evaluate(() => window.api.getSettings())).answerInstructions).toBe('');
    await ask('б');
    await expect.poll(() => server.requests.length).toBe(2);
    expect(body(1).system[0]!.text).toBe(SESSION_SYSTEM_PROMPT);
  });

  test('«Снимок к ответу» в настройках и в окне — одна настройка', async () => {
    const settingsPage = await openSettings();
    await settingsPage.locator('[data-testid=settings-screen]').check();
    await expect(page.locator('[data-testid=interview-screen]')).toBeChecked();
    await page.locator('[data-testid=interview-screen]').uncheck();
    await expect.poll(async () => (await page.evaluate(() => window.api.getSettings())).withScreen).toBe(false);
  });
});

test('накладные расходы приложения до первого токена: 20 прогонов без снимка и 20 со снимком', async () => {
  test.setTimeout(120_000);
  await saveKey();
  const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? Number.NaN;

  const measure = async (withScreen: boolean) => {
    await page.evaluate((on) => window.api.setSettings({ withScreen: on }), withScreen);
    await seam(app, (s) => s.setScreenMode('synthetic'));
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      server.queue({ chunks: [`Токен${i}`] });
      const ms = await page.evaluate(
        ({ needle }) =>
          new Promise<number>((resolve) => {
            const started = performance.now();
            const target = document.querySelector('[data-testid=answer]') as HTMLElement;
            const observer = new MutationObserver(() => {
              if (target.querySelector('[data-testid=interview-reply]')?.textContent?.trim() === needle) {
                observer.disconnect();
                resolve(performance.now() - started);
              }
            });
            observer.observe(target, { childList: true, subtree: true, characterData: true });
            void window.api.interviewGenerate({ question: 'замер' });
          }),
        { needle: `Токен${i}` },
      );
      times.push(ms);
      await phase('ready');
    }
    return { median: percentile(times, 0.5), p90: percentile(times, 0.9) };
  };

  const plain = await measure(false);
  const shot = await measure(true);
  console.log(`Накладные расходы до первого токена, тестовый сервер, 20 прогонов: без снимка медиана ${plain.median.toFixed(1)} мс, p90 ${plain.p90.toFixed(1)} мс; со снимком медиана ${shot.median.toFixed(1)} мс, p90 ${shot.p90.toFixed(1)} мс.`);
  expect(plain.p90, 'запас от цели 2 с').toBeLessThan(500);
  expect(shot.p90, 'запас от цели 3,5 с').toBeLessThan(2000);
});
