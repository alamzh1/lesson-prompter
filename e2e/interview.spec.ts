import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { INTERVIEW_LENGTH_RULES, SESSION_SYSTEM_PROMPT } from '../src/shared/interview';
import { META_RETRY_NOTE } from '../src/main/interview/interview-context';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

// Единый сеанс (ADR 0011): режимов нет, лента «Я/Собеседник», ответ только по нажатию — фраза и опоры.

// Подставное значение для тестового сервера, настоящим ключом не является.
const API_KEY = 'sk-e2e-fake-key-SESSION-0123456789';

let server: FakeAnthropic;
let data: string;
let exportDir: string | null = null;
let app: ElectronApplication;
let page: Page;

async function start(config: Record<string, unknown> = { welcomeVersion: WELCOME_VERSION }, key = true): Promise<void> {
  server = await startFakeAnthropic();
  data = freshDataDir(config);
  ({ app, page } = await launch(data, { apiBase: server.url }));
  await settled(app);
  if (key) expect(await page.evaluate((k) => window.api.saveApiKey(k), API_KEY)).toEqual({ ok: true });
}

test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  await server?.close();
  if (data) removeDataDir(data);
  if (exportDir) rmSync(exportDir, { recursive: true, force: true });
  exportDir = null;
});

let eventSeq = 0;
const injectFinal = (speaker: 'student' | 'teacher', text: string) =>
  app.evaluate((_e, e) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ ...e, ts: Date.now() }), { id: `e2e-${++eventSeq}`, speaker, text });
const voice = (source: 'student' | 'teacher', speaking: boolean) =>
  app.evaluate((_e, a) => (globalThis as never as { __lpTest: { injectVoice(s: string, v: boolean): void } }).__lpTest.injectVoice(a.source, a.speaking), { source, speaking });
/** Собеседник — системный звук (student): речь, финал распознавания, тишина. */
async function otherSays(text: string) {
  await voice('student', true);
  await injectFinal('student', text);
  await voice('student', false);
}
async function iSay(text: string) {
  await voice('teacher', true);
  await injectFinal('teacher', text);
  await voice('teacher', false);
}
const hotkey = (accelerator: string) => app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), accelerator);

const phase = () => page.locator('[data-testid=interview-phase]');
const reply = () => page.locator('[data-testid=interview-reply]');
const body = (i: number) => server.requests[i]!.body as { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
const userText = (i: number): string => {
  const content = body(i).messages[0]!.content;
  return typeof content === 'string' ? content : (content as { type: string; text?: string }[]).find((p) => p.type === 'text')!.text!;
};
const asked = (i: number) => /<question>\n([\s\S]*?)\n<\/question>/.exec(userText(i))?.[1];
async function ask(text: string) {
  await page.locator('[data-testid=question]').fill(text);
  await page.locator('[data-testid=question]').press('Enter');
}

test('нет переключателя режима; «Начать сеанс» — полоска и прослушивание; лента «Я/Собеседник»; вопрос собеседника сам запроса не делает', async () => {
  await start();
  for (const gone of ['mode-lesson', 'mode-interview', 'interview-auto', 'interview-history', 'interview-swap-role']) await expect(page.locator(`[data-testid=${gone}]`), gone).toHaveCount(0);
  await page.locator('[data-testid=session-start]').click();
  await expect.poll(() => seam(app, (s) => s.sessionState())).toMatchObject({ active: true, compact: true });
  // Прослушивание запущено само, отдельно включать не нужно: в тесте микрофона нет, поэтому запись уходит в ошибку, а не остаётся выключенной.
  await expect.poll(async () => (await page.evaluate(() => window.api.audioState())).phase).not.toBe('off');
  await expect(page.locator('[data-testid=session-strip]')).toBeVisible();

  await otherSays('Расскажите о своём профессиональном опыте');
  await iSay('Да, конечно');
  await expect.poll(() => seam(app, (s) => s.interviewState().question?.text ?? null)).toBe('Расскажите о своём профессиональном опыте');
  await page.waitForTimeout(1200);
  expect(server.requests, 'сама программа не отвечает').toHaveLength(0);
  // Финал «Я» подан до конца речи по VAD: менеджер ждёт более поздний финал до FINAL_WAIT_MS (4 с) и только потом закрывает реплику.
  // Без этого ожидания «Дать ответ» иногда успевал раньше, и <dialogue> уходил пустым.
  await expect.poll(() => seam(app, (s) => s.interviewState().history.some((u) => u.role === 'candidate' && u.text === 'Да, конечно')), { timeout: 8000 }).toBe(true);

  await page.locator('[data-testid=session-expand]').click();
  await page.locator('[data-testid=tab-hints]').click();
  const lines = page.locator('[data-testid=transcript-line]');
  await expect(lines.filter({ hasText: 'Расскажите о своём' })).toContainText(`${strings.audio.source.student}:`);
  await expect(lines.filter({ hasText: 'Да, конечно' })).toContainText(`${strings.audio.source.teacher}:`);
  expect([strings.audio.source.teacher, strings.audio.source.student]).toEqual(['Я', 'Собеседник']);
  await expect(page.locator('[data-testid=interview-question]')).toHaveText('Расскажите о своём профессиональном опыте');

  // «Дать ответ» при пустом поле — ровно один запрос, вопрос собеседника и подписи «Я/Собеседник».
  await page.locator('[data-testid=interview-generate]').click();
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(server.requests).toHaveLength(1);
  expect(asked(0)).toBe('Расскажите о своём профессиональном опыте');
  expect(userText(0)).toMatch(/<dialogue>[\s\S]*Я: Да, конечно[\s\S]*<\/dialogue>/);
  expect(body(0).system[0]!.text).toBe(SESSION_SYSTEM_PROMPT);
});

test('ответ «фраза + Опоры:» — фраза крупно, опоры отдельным блоком; без опор — только фраза; копируется фраза', async () => {
  await start();
  server.queue({ chunks: ['Последние три года я тимлид.', '\n\nОпоры:\n- а\n- б'], chunkDelayMs: 100 }, { chunks: ['Только фраза.'] });
  await ask('Расскажите о себе');
  await expect(reply()).toHaveText('Последние три года я тимлид.');
  await expect(page.locator('[data-testid=interview-support]')).toHaveText(['а', 'б']);
  await expect(page.locator('[data-testid=interview-supports]')).toContainText(strings.interview.supportsLabel);
  expect(userText(0)).toContain(INTERVIEW_LENGTH_RULES.normal);
  await page.locator('[data-testid=interview-copy]').click();
  await expect(page.locator('[data-testid=interview-copied]')).toBeVisible();
  expect(await seam(app, (s) => s.clipboardText())).toBe('Последние три года я тимлид.');

  await ask('А ещё?');
  await expect(reply()).toHaveText('Только фраза.');
  await expect(page.locator('[data-testid=interview-supports]')).toHaveCount(0);
  // Прежний ответ — фразой, без опор.
  expect(userText(1)).toMatch(/<earlier_answers>[\s\S]*Последние три года я тимлид\.[\s\S]*<\/earlier_answers>/);
});

test('пустое поле: пустая лента — «Пока нечего отвечать»; вопроса нет — ответ на реплику собеседника; «Ответить на это»', async () => {
  await start();
  await page.locator('[data-testid=interview-generate]').click();
  await expect(page.locator('[data-testid=interview-refused]')).toHaveText(strings.interview.refused['no-question']);
  expect(server.requests).toHaveLength(0);

  // Утверждение — не вопрос (G01), но ответить на него можно.
  await otherSays('У нас какие-то сервисы на go');
  await expect.poll(() => seam(app, (s) => s.interviewState().history.length)).toBe(1);
  expect(await seam(app, (s) => s.interviewState().question)).toBeNull();
  await page.locator('[data-testid=interview-generate]').click();
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(asked(0)).toBe('У нас какие-то сервисы на go');

  await otherSays('Работаем с чем угодно');
  await otherSays('Сколько лет вы пишете на go?');
  const line = page.locator('[data-testid=transcript-line]').filter({ hasText: 'Работаем с чем угодно' });
  await line.locator('[data-testid=transcript-answer-this]').click();
  await expect.poll(() => server.requests.length).toBe(2);
  expect(asked(1)).toBe('Работаем с чем угодно');
  // Своя реплика ответа на себя не предлагает.
  await iSay('Я пишу на go пять лет');
  await expect(page.locator('[data-testid=transcript-line]').filter({ hasText: 'Я пишу на go' }).locator('[data-testid=transcript-answer-this]')).toHaveCount(0);
});

test('Cmd+Shift+Enter с пустым полем — ответ на последний вопрос собеседника', async () => {
  await start();
  await otherSays('Почему вы ушли с прошлого места?');
  await expect.poll(() => seam(app, (s) => s.interviewState().question?.text ?? null)).toBe('Почему вы ушли с прошлого места?');
  await hotkey(HOTKEYS.askText);
  await expect.poll(() => server.requests.length).toBe(1);
  expect(asked(0)).toBe('Почему вы ушли с прошлого места?');
});

test('«Снимок к ответу» в окне: по умолчанию выключен — 0 снимков; включён — 1', async () => {
  await start();
  await seam(app, (s) => s.setScreenMode('synthetic'));
  await expect(page.locator('[data-testid=interview-screen]')).not.toBeChecked();
  await ask('Что на слайде?');
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
  await page.locator('[data-testid=interview-screen]').check();
  await expect.poll(async () => (await page.evaluate(() => window.api.getSettings())).withScreen).toBe(true);
  await page.locator('[data-testid=interview-retry]').click();
  await expect.poll(() => server.requests.length).toBe(2);
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(await seam(app, (s) => s.screenCaptureCount())).toBe(1);
  expect(JSON.stringify(body(1))).toContain('"image"');
});

test('«Короче» и «Подробнее»: тот же вопрос, другой max_tokens; на краю кнопка недоступна', async () => {
  await start();
  await ask('Как вы управляете командой?');
  await expect(reply()).toHaveText('Ответ 1');
  await page.locator('[data-testid=interview-shorter]').click();
  await expect(reply()).toHaveText('Ответ 2');
  await expect(page.locator('[data-testid=interview-shorter]')).toBeDisabled();
  await page.locator('[data-testid=interview-longer]').click();
  await expect(reply()).toHaveText('Ответ 3');
  await page.locator('[data-testid=interview-longer]').click();
  await expect(reply()).toHaveText('Ответ 4');
  await expect(page.locator('[data-testid=interview-longer]')).toBeDisabled();
  expect(server.requests.map((_, i) => body(i).max_tokens)).toEqual([800, 400, 800, 1400]);
  expect(server.requests.map((_, i) => asked(i))).toEqual(Array(4).fill('Как вы управляете командой?'));
  expect(body(1).system).toEqual(body(0).system);
});

test('новый вопрос обрывает идущий запрос, на экране только новый ответ; хоткей отмены', async () => {
  await start();
  server.queue({ chunks: ['Старый ', 'ответ ', 'про ', 'опыт'], firstDelayMs: 200, chunkDelayMs: 1500 }, { chunks: ['Новый ответ.'], firstDelayMs: 200 }, { chunks: ['Начало'], firstDelayMs: 200, stall: true });
  await ask('Расскажите о своём опыте');
  await expect(reply()).toContainText('Старый');
  await ask('Какие у вас ожидания?');
  await expect(reply()).toHaveText('Новый ответ.');
  await expect.poll(() => server.requests[0]!.aborted).toBe(true);
  await page.waitForTimeout(1800);
  await expect(reply()).toHaveText('Новый ответ.');

  await ask('Расскажите о релокации');
  await expect(reply()).toHaveText('Начало');
  await hotkey(HOTKEYS.cancel);
  await expect(page.locator('[data-testid=interview-cancelled]')).toBeVisible();
  await expect.poll(() => server.requests[2]!.aborted).toBe(true);
});

test('[мало данных]: без фразы — «нет данных в конспекте»; с фразой — пометка «Мало данных в конспекте»', async () => {
  await start();
  server.queue({ chunks: ['[мало данных]'] }, { chunks: ['[мало данных] Честно, с Kubernetes я работал мало.\n\nОпоры:\n- Docker'] });
  await ask('Какой у вас опыт с Kubernetes?');
  await expect(page.locator('[data-testid=interview-insufficient]')).toHaveText(strings.interview.noData);
  await expect(phase()).toHaveText(strings.interview.phases.insufficient);
  await page.locator('[data-testid=interview-retry]').click();
  await expect(reply()).toHaveText('Честно, с Kubernetes я работал мало.');
  await expect(page.locator('[data-testid=interview-insufficient]')).toHaveText(strings.interview.insufficientMark);
  expect(strings.interview.insufficientMark).toMatch(/^Мало данных в конспекте/);
});

test('мета-ответ дважды: повтор с напоминанием, текст скрыт; числа помечены; копировать нечего', async () => {
  await start();
  const meta = 'На экране открыт ChatGPT. Ошибок в вопросе нет, рост был 40%.';
  server.queue({ chunks: [meta] }, { chunks: [meta] });
  await ask('чем вы занимались в деруфе');
  await expect(page.locator('[data-testid=interview-meta-show]')).toBeVisible();
  await expect(reply()).toHaveText(strings.interview.metaHidden);
  expect(server.requests).toHaveLength(2);
  expect(userText(0)).not.toContain(META_RETRY_NOTE);
  expect(userText(1)).toContain(META_RETRY_NOTE);
  expect(body(1).system).toEqual(body(0).system);
  await expect(page.locator('[data-testid=interview-numbers-warning]')).toContainText('40%');
  await expect(page.locator('[data-testid=interview-copy]')).toBeDisabled();
  expect(await page.evaluate(() => window.api.interviewCopy())).toBe(false);

  await page.locator('[data-testid=interview-meta-show]').click();
  await expect(reply()).toHaveText(meta);
  await expect(page.locator('[data-testid=interview-meta-warning]')).toBeVisible();
});

test('мета-ответ, затем фраза: видна нормальная фраза', async () => {
  await start();
  server.queue({ chunks: ['На экране открыт ChatGPT, ', 'вопрос про опыт.'], chunkDelayMs: 800 }, { chunks: ['Я три года вела команду.'], firstDelayMs: 800 });
  await ask('Расскажите о своём опыте');
  await expect(reply()).toHaveText(strings.interview.phases.generating);
  await expect(reply()).toHaveText('Я три года вела команду.');
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(server.requests).toHaveLength(2);
  await expect(page.locator('[data-testid=interview-meta-warning]')).toHaveCount(0);
});

test('экспорт: реплики «Я/Собеседник» и ответы сеанса (вопрос, фраза, опоры, «со снимком»); меток урока нет', async () => {
  exportDir = mkdtempSync(join(tmpdir(), 'lp-e2e-export-'));
  await start({ welcomeVersion: WELCOME_VERSION, exportDir, interview: { withScreen: true } });
  await seam(app, (s) => s.setScreenMode('synthetic'));
  await otherSays('Сколько стоит ваш курс?');
  await iSay('Сейчас расскажу');
  server.queue({ chunks: ['Курс стоит как в конспекте.\n\nОпоры:\n- десять занятий\n- скидка'] });
  await page.locator('[data-testid=interview-generate]').click();
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  const result = await page.evaluate(() => window.api.exportLesson());
  expect(result).toMatchObject({ ok: true, replicas: 2, answers: 1 });
  const [file] = readdirSync(exportDir);
  const text = readFileSync(join(exportDir, file!), 'utf8');
  expect(text).toMatch(/\*\*\[\d\d:\d\d:\d\d\] Собеседник:\*\* Сколько стоит ваш курс\?/);
  expect(text).toMatch(/\*\*\[\d\d:\d\d:\d\d\] Я:\*\* Сейчас расскажу/);
  expect(text).toContain(`${strings.exportDoc.answer} · ${strings.exportDoc.withScreen}`);
  expect(text).toContain('> Сколько стоит ваш курс?');
  expect(text).toContain('Курс стоит как в конспекте.\n\nОпоры:\n- десять занятий\n- скидка');
  expect(text).not.toMatch(/автоподсказк|Подсказка|Преподаватель|Ученик/);
});
