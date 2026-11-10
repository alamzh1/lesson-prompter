import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { hintErrorText, strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { DEFAULT_MODEL, DEFAULT_SYSTEM_PROMPT, SCREEN_DEFAULT_QUESTION } from '../src/shared/llm';
import { SCREEN_ABSENT_NOTE, SCREEN_MISSING_NOTE } from '../src/main/hints/context';
import { SCREEN_CAPTURE_TIMEOUT_MS } from '../src/main/screen-service';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { cgWindows, freshDataDir, launch, removeDataDir, seam, settled, writeConfig } from './helpers';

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

/** В тестах снимка по умолчанию нет (режим denied): просили, не вышло, и модель об этом знает. */
const withoutShot = (text: string) => `${text}\n${SCREEN_ABSENT_NOTE}`;
const saveKey = async () => {
  expect(await page.evaluate((key) => window.api.saveApiKey(key), API_KEY)).toEqual({ ok: true });
};
const question = () => page.locator('[data-testid=question]');
const answer = () => page.locator('[data-testid=answer]');
const answerText = () => page.locator('[data-testid=answer-text]');
const status = () => page.locator('[data-testid=status]');
const state = (s: string) => expect(answer()).toHaveAttribute('data-state', s);
const hotkey = (accelerator: string) => app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), accelerator);

async function ask(text: string) {
  await question().fill(text);
  await question().press('Enter');
}

test('Enter отправляет: скелетон, поток, Markdown, готово; запрос в нужном виде', async () => {
  await saveKey();
  server.queue({ chunks: ['**Кратко:** ', 'дробь\n\n', '- первый\n', '- второй'], firstDelayMs: 700, chunkDelayMs: 150 });
  await expect(page.locator('[data-testid=answer-empty]')).toBeVisible();
  await state('empty');

  await ask('Что такое дробь?');
  await state('pending');
  await expect(page.locator('[data-testid=answer-skeleton]')).toBeVisible();
  await expect(status()).toHaveText(strings.chat.thinking);
  await expect(question()).toHaveValue('');

  await state('streaming');
  await expect(status()).toHaveText(strings.chat.streaming);
  await expect(page.locator('[data-testid=answer-skeleton]')).toHaveCount(0);
  await expect(page.locator('[data-testid=stop]')).toBeVisible();

  await state('done');
  await expect(status()).toHaveText(strings.chat.ready);
  await expect(page.locator('[data-testid=stop]')).toHaveCount(0);
  await expect(answerText().locator('strong')).toHaveText('Кратко:');
  await expect(answerText().locator('li')).toHaveCount(2);
  await expect(page.locator('[data-testid=answer-question]')).toContainText('Что такое дробь?');

  const seen = server.requests[0];
  expect(seen?.path).toBe('/v1/messages');
  expect(seen?.headers['x-api-key']).toBe(API_KEY);
  expect(seen?.headers['anthropic-version']).toBe('2023-06-01');
  expect(seen?.body).toMatchObject({ model: DEFAULT_MODEL, max_tokens: 800, stream: true, thinking: { type: 'disabled' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: withoutShot('Что такое дробь?') }] });
  expect(seen?.body.system).toEqual([{ type: 'text', text: DEFAULT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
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
  expect(server.requests[0]?.body.messages).toEqual([{ role: 'user', content: withoutShot('раз\nдва') }]);
});

for (const [name, send] of [
  ['Enter', () => question().press('Enter')],
  ['кнопка в поле', () => page.locator('[data-testid=ask]').click()],
  ['кнопка в строке действий', () => page.locator('[data-testid=ask-action]').click()],
] as const) {
  test(`пустое поле, вопроса ученика нет, ${name}: запрос уходит со снимком и просьбой разобрать экран`, async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await question().focus();
    await send();
    await state('done');
    const content = (server.requests[0]?.body.messages as { content: { type: string; text?: string }[] }[])[0]?.content;
    expect(content?.[0]?.type).toBe('image');
    expect(content?.[1]?.text).toBe(SCREEN_DEFAULT_QUESTION);
    await expect(page.locator('[data-testid=answer-question]')).toContainText(SCREEN_DEFAULT_QUESTION);
    await expect(question(), 'просьба по умолчанию в поле не подставляется').toHaveValue('');
  });
}

test('нет ключа: та же ошибка no-key, снимок не делается, просьба по умолчанию в поле не возвращается', async () => {
  await seam(app, (s) => s.setScreenMode('synthetic'));
  await page.locator('[data-testid=ask-action]').click();
  await state('error');
  await expect(status()).toContainText(strings.errors.noKey);
  await expect(page.locator('[data-testid=answer-no-screen]')).toHaveCount(0);
  expect((await seam(app, (s) => s.hintHistory()))[0]).toMatchObject({ withScreen: false, error: { code: 'no-key' } });
  expect((await seam(app, (s) => s.hintHistory()))[0]?.screenSkipped).toBeUndefined();
  expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
  await expect(question()).toHaveValue('');
  expect(server.requests).toHaveLength(0);
});

test('«Стоп» и хоткей рвут поток: текст остаётся с пометкой «отменено»', async () => {
  await saveKey();
  server.queue({ chunks: ['Начало ответа'], stall: true }, { chunks: ['Второй'], stall: true });
  await ask('первый');
  await expect(answerText()).toContainText('Начало ответа');
  await page.locator('[data-testid=stop]').click();
  await state('cancelled');
  await expect(page.locator('[data-testid=answer-cancelled]')).toBeVisible();
  await expect(answerText()).toContainText('Начало ответа');
  await expect(status()).toHaveText(strings.chat.cancelled);
  await expect.poll(() => server.requests[0]?.aborted).toBe(true);

  await ask('второй');
  await expect(answerText()).toContainText('Второй');
  await hotkey(HOTKEYS.cancel);
  await state('cancelled');
  await expect.poll(() => server.requests[1]?.aborted).toBe(true);
});

test('новый вопрос отменяет прежний; уточнение идёт с прошлыми сообщениями; листание и «Завершить сессию»', async () => {
  await saveKey();
  server.queue({ chunks: ['Незаконченный'], stall: true }, { chunks: ['Второй ответ'] }, { chunks: ['Третий ответ'] });
  await ask('один');
  await expect(answerText()).toContainText('Незаконченный');
  await ask('два');
  await expect(answerText()).toHaveText('Второй ответ');
  await state('done');
  await expect.poll(() => server.requests[0]?.aborted).toBe(true);
  await expect(page.locator('[data-testid=position]')).toHaveText('2 из 2');

  await ask('уточни');
  await expect(answerText()).toHaveText('Третий ответ');
  expect(server.requests[2]?.body.messages).toEqual([
    { role: 'user', content: 'один' },
    { role: 'assistant', content: 'Незаконченный' },
    { role: 'user', content: 'два' },
    { role: 'assistant', content: 'Второй ответ' },
    { role: 'user', content: withoutShot('уточни') },
  ]);

  const previous = page.locator('[data-testid=previous]');
  const next = page.locator('[data-testid=next]');
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(answerText()).toHaveText('Второй ответ');
  await hotkey(HOTKEYS.previous);
  await expect(answerText()).toContainText('Незаконченный');
  await expect(page.locator('[data-testid=answer-cancelled]')).toBeVisible();
  await expect(page.locator('[data-testid=position]')).toHaveText('1 из 3');
  await expect(previous).toBeDisabled();
  await hotkey(HOTKEYS.next);
  await expect(answerText()).toHaveText('Второй ответ');
  await next.click();
  await expect(answerText()).toHaveText('Третий ответ');

  await page.locator('[data-testid=end-session]').click();
  await state('empty');
  await expect(page.locator('[data-testid=position]')).toHaveText('');
  expect(await seam(app, (s) => s.hintHistory())).toEqual([]);
  await ask('заново');
  await expect.poll(() => server.requests.length).toBe(4);
  expect(server.requests[3]?.body.messages).toEqual([{ role: 'user', content: withoutShot('заново') }]);
});

test('длинный ответ: начало остаётся на виду, хоткеи прокручивают шагом 120 px без фокуса, текст доступен целиком', async () => {
  await saveKey();
  const lines = Array.from({ length: 40 }, (_, i) => `- пункт ${i + 1}`).join('\n');
  server.queue({ chunks: [lines] });
  await ask('длинно');
  await state('done');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await answer().evaluate((el) => el.scrollTop)).toBe(0);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(120);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(240);
  await hotkey(HOTKEYS.scrollUp);
  await expect.poll(() => answer().evaluate((el) => el.scrollTop)).toBe(120);
  await answer().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(answerText().locator('li').last()).toBeInViewport();
  await expect(answerText().locator('li')).toHaveCount(40);
});

test('вредный Markdown не выполняется, не загружается, не открывается', async () => {
  await saveKey();
  const base = server.url;
  server.queue({
    chunks: [
      `# Заголовок\n\n<script>window.__pwned = 1</script>\n\n<img src="${base}/raw.png" onerror="window.__pwned = 2">\n\n`,
      `![подпись](${base}/md.png)\n\n[ссылка](${base}/link) [js](javascript:window.__pwned=3)\n\n<iframe src="${base}/frame"></iframe>\n\n`,
      `<a href="${base}/a" onclick="window.__pwned=4">html-ссылка</a> ${base}/auto\n`,
    ],
  });
  await ask('вред');
  await state('done');
  const text = answerText();
  await expect(text).toContainText('ссылка');
  await expect(text).toContainText('подпись');
  for (const tag of ['script', 'img', 'a', 'iframe', 'style', 'svg']) await expect(text.locator(tag)).toHaveCount(0);
  expect(await text.evaluate((el) => [...el.querySelectorAll('*')].flatMap((n) => [...n.attributes].map((a) => a.name)).filter((n) => n !== 'class'))).toEqual([]);

  const url = page.url();
  await text.locator('.md-link').first().click();
  await page.waitForTimeout(400);
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(server.otherHits).toEqual([]);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});

test.describe('сбои: понятное сообщение в статусе, вопрос в поле, приложение живо', () => {
  test('нет ключа: кнопка ведёт в настройки, запроса нет', async () => {
    await ask('вопрос без ключа');
    await state('error');
    await expect(status()).toHaveText(strings.errors.noKey);
    await expect(question()).toHaveValue('вопрос без ключа');
    expect(server.requests).toHaveLength(0);
    const [settingsPage] = await Promise.all([app.waitForEvent('window'), page.locator('[data-testid=error-settings]').click()]);
    await settingsPage.locator('[data-testid=settings]').waitFor();
    expect(await seam(app, (s) => s.isSettingsOpen())).toBe(true);
  });

  test('401 с заголовками в теле ответа: ни ключа, ни заголовков нигде', async () => {
    await saveKey();
    server.queue({ status: 401, echoHeaders: true });
    await ask('вопрос');
    await state('error');
    await expect(status()).toHaveText(strings.errors.badKey);
    await expect(question()).toHaveValue('вопрос');
    await expect(page.locator('[data-testid=error-settings]')).toBeVisible();
    const dom = await page.locator('body').innerHTML();
    expect(dom).not.toContain(API_KEY);
    expect(dom).not.toContain('x-api-key');
    const history = JSON.stringify(await seam(app, (s) => s.hintHistory()));
    expect(history).not.toContain(API_KEY);
    expect(history).not.toContain('x-api-key');
    expect(logs).not.toContain(API_KEY);
  });

  test('429 с большим retry-after: повтора нет, в статусе сказано через сколько, «Повторить» работает', async () => {
    await saveKey();
    server.queue({ status: 429, headers: { 'retry-after': '42' } }, { chunks: ['После повтора'] });
    await ask('вопрос');
    await state('error');
    await expect(status()).toHaveText(hintErrorText({ code: 'rate-limited', retryAfterSec: 42 }));
    await expect(status()).toContainText('42');
    expect(server.requests).toHaveLength(1);
    await expect(question()).toHaveValue('вопрос');
    await question().fill('');
    await page.locator('[data-testid=retry]').click();
    await expect(answerText()).toHaveText('После повтора');
    await expect(page.locator('[data-testid=position]')).toHaveText('1 из 1');
  });

  test('429 в пределах 10 с: один тихий повтор, ответ доходит', async () => {
    await saveKey();
    server.queue({ status: 429, headers: { 'retry-after': '1' } }, { chunks: ['После паузы'] });
    await ask('вопрос');
    await expect(answerText()).toHaveText('После паузы');
    expect(server.requests).toHaveLength(2);
  });

  test('529 и 500: сообщение в статусе', async () => {
    await saveKey();
    server.queue({ status: 529, headers: { 'retry-after': '99' } }, { status: 500 });
    await ask('а');
    await expect(status()).toContainText(strings.errors.overloaded);
    await expect(status()).toContainText('99');
    await question().fill('б');
    await question().press('Enter');
    await expect(status()).toHaveText(strings.errors.server);
  });

  test('думание съело лимит, текста нет: не «Готово», вопрос в поле, «Повторить» работает', async () => {
    await saveKey();
    server.queue({ thinking: true, chunks: [], stopReason: 'max_tokens' }, { thinking: true, chunks: ['После повтора'] });
    await ask('вопрос');
    await state('error');
    await expect(status()).toHaveText(strings.errors.emptyResponse);
    await expect(question()).toHaveValue('вопрос');
    await question().fill('');
    await page.locator('[data-testid=retry]').click();
    await expect(answerText()).toHaveText('После повтора');
    await expect(page.locator('[data-testid=position]')).toHaveText('1 из 1');
  });

  test('обрыв потока: полученный текст остаётся, есть «Повторить»', async () => {
    await saveKey();
    server.queue({ chunks: ['Часть ответа'], abort: true, chunkDelayMs: 100 });
    await ask('вопрос');
    await state('error');
    await expect(answerText()).toContainText('Часть ответа');
    await expect(status()).toHaveText(strings.errors.interrupted);
    await expect(page.locator('[data-testid=retry]')).toBeVisible();
  });

  test('нет сети: сообщение, вопрос сохранён', async () => {
    await saveKey();
    await server.close();
    await ask('без сети');
    await state('error');
    await expect(status()).toHaveText(strings.errors.network);
    await expect(question()).toHaveValue('без сети');
    server = await startFakeAnthropic();
  });
});

test.describe('снимок экрана', () => {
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

  test('один клик «Дать ответ»: JPEG шириной 1600 из настоящего конвейера, только в своём сообщении, на диск не попадает', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await question().fill('что тут?');
    await page.locator('[data-testid=ask-action]').click();
    await state('done');
    expect(server.requests).toHaveLength(1);
    const content = (server.requests[0]?.body.messages as { content: { type: string; source?: { media_type: string; data: string }; text?: string }[] }[])[0]?.content;
    expect(content?.[0]?.type).toBe('image');
    expect(content?.[0]?.source?.media_type).toBe('image/jpeg');
    expect(jpegWidth(content?.[0]?.source?.data ?? '')).toBe(1600);
    expect(content?.[1]).toEqual({ type: 'text', text: 'что тут?' });
    await expect(page.locator('[data-testid=answer-question] .badge'), 'значок больше ничего не сообщает').toHaveCount(0);
    await expect(page.locator('[data-testid=answer-no-screen]')).toHaveCount(0);
    expect((await seam(app, (s) => s.hintHistory()))[0]?.withScreen).toBe(true);
    await expect(page.locator('[data-testid=ask-screen]')).toHaveCount(0);

    await ask('а дальше?');
    await expect.poll(() => server.requests.length).toBe(2);
    const messages = server.requests[1]?.body.messages as { content: unknown }[];
    expect(messages.filter((m) => Array.isArray(m.content)), 'старый снимок заново не уходит, новый только в последнем').toHaveLength(1);
    expect(messages[0]?.content).toContain('что тут?');
    expect(messages[0]?.content, 'снимка уже нет, и модель это знает').toContain('снимок экрана');
    expect(messages.at(-1)?.content).toEqual([expect.objectContaining({ type: 'image' }), { type: 'text', text: 'а дальше?' }]);
    expect(server.requests[1]?.body.system).toEqual(server.requests[0]?.body.system);

    const images = (readdirSync(data, { recursive: true }) as string[]).filter((f) => /\.(jpe?g|png|bmp|webp)$/i.test(f));
    expect(images).toEqual([]);
  });

  test('снимок удался, конспекта и реплик нет: над ответом сказано, что вошёл снимок, а не «только по вопросу»', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await ask('что тут?');
    await state('done');
    const line = page.locator('[data-testid=answer-context]');
    await expect(line).toHaveAttribute('data-context', 'lesson');
    await expect(line).toHaveText(strings.chat.contextUsed([strings.chat.contextScreen]));
  });

  test('сбой снимка на обычный вопрос: модель знает, что снимка нет; над ответом честно «без контекста»', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('failed'));
    await ask('что у меня на экране?');
    await state('done');
    expect(server.requests[0]?.body.messages).toEqual([{ role: 'user', content: withoutShot('что у меня на экране?') }]);
    await expect(page.locator('[data-testid=answer-context]')).toHaveText(strings.chat.contextNone);
  });

  test('двойной клик и два хоткея: один ход с набранным вопросом, один захват; «Стоп» работает, новое нажатие снова запускает', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    server.queue({ chunks: ['часть'], stall: true });
    await question().fill('мой вопрос');
    await page.locator('[data-testid=ask-action]').dblclick();
    await expect(answerText()).toContainText('часть');
    await hotkey(HOTKEYS.askText);
    await page.waitForTimeout(200);
    expect(await seam(app, (s) => s.hintHistory().map((h) => h.question))).toEqual(['мой вопрос']);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.aborted).toBe(false);
    expect(await seam(app, (s) => s.screenCaptureCount())).toBe(1);

    await page.locator('[data-testid=stop]').click();
    await state('cancelled');
    await hotkey(HOTKEYS.askText);
    await expect.poll(() => server.requests.length).toBe(2);
    await state('done');
    await page.locator('[data-testid=ask-action]').click();
    await expect.poll(() => server.requests.length).toBe(3);
    await state('done');
    expect(await seam(app, (s) => s.screenCaptureCount())).toBe(3);
  });

  test('контракт: окно не может отказаться от снимка, решает main', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await page.evaluate(() => window.api.hintRequest({ withScreen: false, question: 'обход' } as never));
    await state('done');
    expect(JSON.stringify(server.requests[0]?.body.messages)).toContain('"image"');
  });

  test('повтор после сбоя: тот же вопрос, снова со снимком', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    server.queue({ status: 401 });
    await ask('что на доске?');
    await state('error');
    await page.locator('[data-testid=retry]').click();
    await state('done');
    expect(server.requests).toHaveLength(2);
    const content = (server.requests[1]?.body.messages as { content: { type: string; text?: string }[] }[]).at(-1)?.content;
    expect(content?.[0]?.type).toBe('image');
    expect(content?.[1]?.text).toBe('что на доске?');
    expect(await seam(app, (s) => s.hintHistory().map((h) => h.withScreen))).toEqual([true]);
  });

  test('хоткей с пустым полем: просьба разобрать, что на экране; скрытое окно показывается без фокуса', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await seam(app, (s) => s.toggle());
    await hotkey(HOTKEYS.askText);
    await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
    await state('done');
    const content = (server.requests[0]?.body.messages as { content: { text?: string }[] }[])[0]?.content;
    expect(content?.[1]?.text).toBe(SCREEN_DEFAULT_QUESTION);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused())).toBe(false);
  });

  test('нет разрешения: ответ приходит без снимка, под ним причина и куда идти; защита окна на месте', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('denied'));
    await question().fill('вопрос со снимком');
    await page.locator('[data-testid=ask-action]').click();
    await state('done');
    await expect(page.locator('[data-testid=answer-no-screen]')).toHaveText(isMac ? strings.chat.screenSkipped.permissionDarwin : strings.chat.screenSkipped.permissionOther);
    await expect(answerText()).toBeVisible();
    expect(server.requests[0]?.body.messages).toEqual([{ role: 'user', content: withoutShot('вопрос со снимком') }]);
    expect((await seam(app, (s) => s.hintHistory()))[0]).toMatchObject({ withScreen: false, screenSkipped: 'no-screen-permission' });
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isContentProtected())).toBe(true);

    await ask('следом');
    await expect.poll(() => server.requests.length).toBe(2);
    expect((server.requests[1]?.body.messages as { content: unknown }[])[0]?.content, 'контекст не врёт, что снимок был').toBe('вопрос со снимком');
  });

  test('сбой захвата: ответ приходит с пометкой; пустое поле предупреждает модель, что снимка нет', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('failed'));
    await page.locator('[data-testid=ask-action]').click();
    await state('done');
    await expect(page.locator('[data-testid=answer-no-screen]')).toHaveText(strings.chat.screenSkipped.failed);
    expect(server.requests[0]?.body.messages).toEqual([{ role: 'user', content: `${SCREEN_DEFAULT_QUESTION}\n${SCREEN_MISSING_NOTE}` }]);
    await expect(page.locator('[data-testid=answer-question]')).toHaveText(SCREEN_DEFAULT_QUESTION);
    expect((await seam(app, (s) => s.hintHistory()))[0]).toMatchObject({ withScreen: false, screenSkipped: 'screen-failed' });
  });

  test('зависший захват не держит ответ дольше предела; отмена во время захвата запрос не отправляет', async () => {
    await saveKey();
    await seam(app, (s) => s.setScreenMode('hung'));
    await ask('отменю');
    await page.locator('[data-testid=stop]').click();
    await state('cancelled');
    await page.waitForTimeout(SCREEN_CAPTURE_TIMEOUT_MS + 300);
    expect(server.requests, 'отменённый запрос не ушёл и после предела').toHaveLength(0);
    await expect(page.locator('[data-testid=answer-no-screen]')).toHaveCount(0);

    const started = Date.now();
    await ask('дождусь');
    await state('done');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(SCREEN_CAPTURE_TIMEOUT_MS - 200);
    expect(elapsed).toBeLessThan(SCREEN_CAPTURE_TIMEOUT_MS + 2000);
    await expect(page.locator('[data-testid=answer-no-screen]')).toHaveText(strings.chat.screenSkipped.failed);
  });
});

test.describe('хоткеи', () => {
  test('Cmd+Shift+Enter: текст уходит; пустое поле — окно показывается, запрос уходит, курсор в поле не прыгает', async () => {
    await saveKey();
    await seam(app, (s) => s.toggle());
    await hotkey(HOTKEYS.askText);
    await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
    await expect.poll(() => server.requests.length).toBe(1);
    await state('done');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).not.toBe('question');

    await question().fill('из поля');
    await hotkey(HOTKEYS.askText);
    await expect.poll(() => server.requests.length).toBe(2);
    expect(server.requests[1]?.body.messages).toMatchObject([{ content: expect.stringContaining(SCREEN_DEFAULT_QUESTION) }, { role: 'assistant' }, { role: 'user', content: withoutShot('из поля') }]);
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

  test('все комбинации зарегистрированы настоящим globalShortcut и подписаны в окне', async () => {
    const registered = await app.evaluate(({ globalShortcut }, names) => names.map((n) => globalShortcut.isRegistered(n)), Object.values(HOTKEYS));
    expect(registered.every(Boolean), Object.values(HOTKEYS).join(', ')).toBe(true);
    expect(await app.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('CommandOrControl+Shift+Space')), 'спрашивает одна комбинация').toBe(false);
    await expect(page.locator('[data-testid=hotkey-warning]')).toHaveCount(0);
    const text = await page.locator('[data-testid=overlay]').innerText();
    for (const label of [/Shift\+Enter/, /Shift\+K/, /Shift\+←/, /Shift\+→/, /Shift\+↑/, /Shift\+H/, /Shift\+T/]) expect(text).toMatch(label);
  });

  test('без мыши: все кнопки доступны по Tab, фокус виден, Esc закрывает панель', async () => {
    await saveKey();
    server.queue({ chunks: ['a'], stall: true });
    await ask('вопрос');
    await expect(page.locator('[data-testid=stop]')).toBeVisible();
    await page.locator('[data-testid=indicator]').focus();
    const reached = new Set<string>();
    for (let i = 0; i < 18; i++) {
      await page.keyboard.press('Tab');
      const id = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? '');
      reached.add(id);
    }
    for (const id of ['opacity', 'open-settings', 'close', 'end-session', 'ask-action', 'stop', 'question', 'ask', 'hint-bar-dismiss', 'answer']) expect([...reached]).toContain(id);

    await page.locator('[data-testid=ask-action]').focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    const outline = await page.locator('[data-testid=ask-action]').evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline).toBe('solid');

    await page.locator('[data-testid=indicator]').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-testid=check-panel]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid=check-panel]')).toHaveCount(0);
  });
});

test.describe('окно по образцу', () => {
  test('800×240: строки на месте, самопроверка открывается панелью и закрывается; подсказка скрывается навсегда', async () => {
    const overlay = await page.locator('[data-testid=overlay]').boundingBox();
    expect([overlay?.width, overlay?.height]).toEqual([800, 240]);
    for (const id of ['status', 'indicator', 'opacity', 'open-settings', 'close', 'end-session', 'ask-action', 'question', 'ask', 'hint-bar', 'answer', 'previous', 'next']) {
      await expect(page.locator(`[data-testid=${id}]`), id).toBeVisible();
    }
    const answerBox = await answer().boundingBox();
    expect(answerBox?.height).toBeGreaterThan(60);
    const questionBox = await question().boundingBox();
    expect(questionBox?.y, 'поле над ответом').toBeLessThan(answerBox?.y ?? 0);

    await expect(page.locator('[data-testid=check-panel]')).toHaveCount(0);
    await page.locator('[data-testid=indicator]').click();
    await expect(page.locator('[data-testid=check-panel]')).toBeVisible();
    await expect(page.locator('[data-testid=instruction]')).toBeVisible();
    await page.locator('[data-testid=check-panel-close]').click();
    await expect(page.locator('[data-testid=check-panel]')).toHaveCount(0);

    await page.locator('[data-testid=hint-bar-dismiss]').click();
    await expect(page.locator('[data-testid=hint-bar]')).toHaveCount(0);
    await app.close();
    await start(data);
    await expect(answer()).toBeVisible();
    await expect(page.locator('[data-testid=hint-bar]')).toHaveCount(0);
  });

  test('320×240: ничего не срезано, ответ читается, ввод работает', async () => {
    await saveKey();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ width: 320, height: 240 }));
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([320, 240]);
    for (const id of ['status', 'indicator', 'opacity', 'open-settings', 'close', 'end-session', 'ask-action', 'question', 'ask', 'answer', 'previous', 'next']) {
      const box = await page.locator(`[data-testid=${id}]`).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box?.x ?? -1, `${id} слева`).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0), `${id} справа`).toBeLessThanOrEqual(320);
      expect((box?.y ?? 0) + (box?.height ?? 0), `${id} снизу`).toBeLessThanOrEqual(240);
    }
    expect((await answer().boundingBox())?.height, 'под ответ остаётся место').toBeGreaterThanOrEqual(50);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    server.queue({ chunks: ['Ответ в узком окне'] });
    await ask('вопрос');
    await expect(answerText()).toBeInViewport();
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

  test('видевший старое предупреждение один раз видит новое: снимок при каждом ответе', async () => {
    await app.close();
    const old = freshDataDir({ welcomeVersion: 2, wizardStatus: 'skipped' });
    await start(old);
    await expect(page.locator('[data-testid=welcome]')).toContainText(strings.welcome.cloud);
    await page.locator('[data-testid=welcome-ok]').click();
    await expect(page.locator('[data-testid=welcome]')).toHaveCount(0);
    await app.close();
    await start(old);
    await expect(answer()).toBeVisible();
    await expect(page.locator('[data-testid=welcome]')).toHaveCount(0);
    await app.close();
    removeDataDir(old);
    await start(data);
  });

  for (const [who, config] of [
    ['обновившийся с сохранённым ключом', { welcomeVersion: 2, wizardStatus: 'skipped' }],
    ['новый пользователь', {}],
  ] as const) {
    test(`${who}: пока предупреждение открыто, ручной запрос не идёт и снимка нет; решает main`, async () => {
      await app.close();
      const dir = freshDataDir(config);
      await start(dir);
      await saveKey();
      await seam(app, (s) => s.setScreenMode('synthetic'));
      await expect(page.locator('[data-testid=welcome]')).toBeVisible();
      await seam(app, (s) => s.toggle());
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => seam(app, (s) => s.isVisible()), 'хоткей показывает окно с предупреждением').toBe(true);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused()), 'фокус у созвона').toBe(false);
      expect(await page.evaluate(() => window.api.hintRequest({ question: 'в обход окна' })), 'main отказывает сам').toBeNull();
      await question().evaluate((el) => (el as HTMLTextAreaElement).focus());
      await question().fill('черновик');
      await question().press('Enter');
      await expect(question(), 'текст не пропал').toHaveValue('черновик');
      await page.waitForTimeout(200);
      expect(server.requests).toHaveLength(0);
      expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
      expect(await seam(app, (s) => s.hintHistory())).toEqual([]);

      await page.locator('[data-testid=welcome-ok]').click();
      await expect(page.locator('[data-testid=welcome]')).toHaveCount(0);
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(1);
      expect(JSON.stringify(server.requests[0]?.body.messages)).toContain('"image"');
      expect(await seam(app, (s) => s.hintHistory().map((h) => h.question))).toEqual(['черновик']);
      await app.close();
      removeDataDir(dir);
      await start(data);
    });
  }

  test('предупреждение первого запуска: один раз, закрывается с клавиатуры', async () => {
    await app.close();
    const fresh = freshDataDir({});
    await start(fresh);
    const welcome = page.locator('[data-testid=welcome]');
    await expect(welcome).toContainText('Anthropic');
    // Новому пользователю по умолчанию локальный движок: напоминание не говорит про облако распознавания.
    await expect(page.locator('[data-testid=welcome-speech]')).toContainText('на этом компьютере');
    await expect(page.locator('[data-testid=welcome-speech]')).not.toContainText('облачн');
    await expect(welcome).toContainText('предупредить учеников');
    await expect(page.locator('[data-testid=welcome-ok]')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(welcome).toHaveCount(0);
    // Новому пользователю после предупреждения предлагается мастер первого запуска; Esc его пропускает.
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

  test('окно защищено до показа; title и системных выпадающих списков нет', async () => {
    const settingsPage = await openSettings();
    const lifecycle = await seam(app, (s) => s.lifecycle());
    expect(lifecycle.indexOf('settings-content-protection')).toBeGreaterThanOrEqual(0);
    expect(lifecycle.indexOf('settings-content-protection')).toBeLessThan(lifecycle.indexOf('settings-show'));
    const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ protected: w.isContentProtected(), onTop: w.isAlwaysOnTop(), focused: w.isFocused() })));
    expect(windows).toHaveLength(2);
    expect(windows.every((w) => w.protected)).toBe(true);
    expect(await settingsPage.locator('[title]').count()).toBe(0);
    expect(await settingsPage.locator('select').count()).toBe(0);
    if (isMac) {
      const pid = await app.evaluate(() => process.pid);
      const row = cgWindows(pid).find((c) => c.width === 520 && c.height === 560);
      expect(row?.sharing, 'WindowServer: окно настроек закрыто от захвата').toBe(0);
    }
    // Окно закрывается прямо по нажатию: отпускать клавишу Playwright уже негде.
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
    expect(Object.keys(await settingsPage.evaluate(() => Object.fromEntries(Object.keys(window.api).map((k) => [k, 1]))))).not.toContain('getApiKey');

    // Запрос с этим ключом проходит: значит, он сохранён настоящим шифрованием и расшифрован в main.
    server.queue({ chunks: ['ок'] });
    await ask('проверка');
    await state('done');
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
    await state('done');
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

  test('модель и системный промпт идут в запрос; «Как было» возвращает промпт; переживают перезапуск', async () => {
    await saveKey();
    const settingsPage = await openSettings();
    await expect(settingsPage.locator('[data-testid=system-prompt]')).toHaveValue(DEFAULT_SYSTEM_PROMPT);
    await expect(settingsPage.locator(`[data-testid="model-${DEFAULT_MODEL}"]`)).toBeChecked();
    await settingsPage.locator('[data-testid="model-claude-sonnet-5-5"]').check();
    await settingsPage.locator('[data-testid=system-prompt]').fill('Мой промпт');
    await settingsPage.locator('[data-testid=save-prompt]').click();
    await expect(settingsPage.locator('[data-testid=save-prompt] ~ .muted')).toHaveText(strings.settings.promptSaved);

    await ask('а');
    await state('done');
    expect(server.requests[0]?.body.model).toBe('claude-sonnet-5-5');
    expect(server.requests[0]?.body.thinking).toEqual({ type: 'between_tools' });
    expect(server.requests[0]?.body.system).toEqual([{ type: 'text', text: 'Мой промпт', cache_control: { type: 'ephemeral' } }]);

    await settingsPage.locator('[data-testid=reset-prompt]').click();
    await expect(settingsPage.locator('[data-testid=system-prompt]')).toHaveValue(DEFAULT_SYSTEM_PROMPT);
    await ask('б');
    await expect.poll(() => server.requests.length).toBe(2);
    await expect.poll(() => (server.requests[1]?.body.system as { text: string }[])[0]?.text).toBe(DEFAULT_SYSTEM_PROMPT);
  });
});

test('накладные расходы приложения до первого токена: 20 прогонов без снимка и 20 со снимком', async () => {
  test.setTimeout(120_000);
  await saveKey();
  const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? Number.NaN;

  // Без снимка теперь только ход, где захват сразу отказал: кадр не снимается и не кодируется.
  const measure = async (withScreen: boolean) => {
    if (withScreen) await seam(app, (s) => s.setScreenMode('synthetic'));
    else await seam(app, (s) => s.setScreenMode('denied'));
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      server.queue({ chunks: [`Токен${i}`] });
      const ms = await page.evaluate(
        ({ needle }) =>
          new Promise<number>((resolve) => {
            const started = performance.now();
            const target = document.querySelector('[data-testid=answer]') as HTMLElement;
            const observer = new MutationObserver(() => {
              // Только текст ответа: вопрос с тем же словом появляется раньше, он не токен.
              if (target.querySelector('[data-testid=answer-text]')?.textContent?.trim() === needle) {
                observer.disconnect();
                resolve(performance.now() - started);
              }
            });
            observer.observe(target, { childList: true, subtree: true, characterData: true });
            void window.api.hintRequest({ question: 'замер' });
          }),
        { needle: `Токен${i}` },
      );
      times.push(ms);
      await page.locator('[data-testid=end-session]').click();
    }
    return { median: percentile(times, 0.5), p90: percentile(times, 0.9) };
  };

  const plain = await measure(false);
  const shot = await measure(true);
  console.log(`Накладные расходы до первого токена, тестовый сервер, 20 прогонов: без снимка медиана ${plain.median.toFixed(1)} мс, p90 ${plain.p90.toFixed(1)} мс; со снимком (кадр 3200×2000 уменьшается до 1600, JPEG 70) медиана ${shot.median.toFixed(1)} мс, p90 ${shot.p90.toFixed(1)} мс. Сетевая задержка Anthropic и настоящий захват в замер не входят.`);
  expect(plain.p90, 'запас от цели 2 с').toBeLessThan(500);
  expect(shot.p90, 'запас от цели 3,5 с').toBeLessThan(2000);
});
