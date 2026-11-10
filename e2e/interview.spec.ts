import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { HOTKEYS } from '../src/shared/hotkeys';
import { INTERVIEW_LENGTH_RULES, INTERVIEW_SYSTEM_PROMPT } from '../src/shared/interview';
import { DEFAULT_SYSTEM_PROMPT } from '../src/shared/llm';
import { SCREEN_ABSENT_NOTE } from '../src/main/hints/context';
import { META_RETRY_NOTE } from '../src/main/interview/interview-context';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

// Подставное значение для тестового сервера, настоящим ключом не является.
const API_KEY = 'sk-e2e-fake-key-INTERVIEW-0123456789';
const CANDIDATE = {
  name: 'Анна',
  targetRole: 'Руководитель разработки',
  salary: 'от 250 000 рублей',
  relocation: 'готова к переезду в Казань',
  experience: [{ company: 'DERUFA', role: 'Тимлид', period: '2021–2024', duties: 'вела команду из 6 человек', results: 'сократила релизный цикл вдвое' }],
};
const INTERVIEW_CONFIG = { welcomeVersion: WELCOME_VERSION, mode: 'interview', interview: { candidate: CANDIDATE } };

let server: FakeAnthropic;
let data: string;
let app: ElectronApplication;
let page: Page;

async function start(config: Record<string, unknown> = INTERVIEW_CONFIG, key = true): Promise<void> {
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
});

let eventSeq = 0;
const injectFinal = (speaker: 'student' | 'teacher', text: string) =>
  app.evaluate((_e, e) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ ...e, ts: Date.now() }), { id: `e2e-${++eventSeq}`, speaker, text });
const voice = (source: 'student' | 'teacher', speaking: boolean) =>
  app.evaluate((_e, a) => (globalThis as never as { __lpTest: { injectVoice(s: string, v: boolean): void } }).__lpTest.injectVoice(a.source, a.speaking), { source, speaking });
/** Интервьюер — системный звук (student): речь, финал распознавания, тишина. */
async function interviewerSays(text: string) {
  await voice('student', true);
  await injectFinal('student', text);
  await voice('student', false);
}
const setListening = (on: boolean | null) => app.evaluate((_e, v) => (globalThis as never as { __lpTest: { setInterviewListening(x: boolean | null): void } }).__lpTest.setInterviewListening(v), on);

const phase = () => page.locator('[data-testid=interview-phase]');
const reply = () => page.locator('[data-testid=interview-reply]');
const body = (i: number) => server.requests[i]!.body as { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
const userText = (i: number): string => {
  const content = body(i).messages[0]!.content;
  return typeof content === 'string' ? content : (content as { type: string; text?: string }[]).find((p) => p.type === 'text')!.text!;
};
const latestQuestion = (i: number) => /<latest_question>\n([\s\S]*?)\n<\/latest_question>/.exec(userText(i))?.[1];

test('переключатель в шапке: панель собеседования, выбор переживает перезапуск, обратно в урок', async () => {
  await start({ welcomeVersion: WELCOME_VERSION }, false);
  await expect(page.locator('[data-testid=interview-panel]')).toHaveCount(0);
  await page.locator('[data-testid=mode-interview]').click();
  await expect(page.locator('[data-testid=mode-interview]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-testid=tab-hints]').click();
  await expect(page.locator('[data-testid=interview-panel]')).toBeVisible();
  await expect(phase()).toHaveText(strings.interview.phases.waiting);

  await app.close();
  ({ app, page } = await launch(data, { apiBase: server.url }));
  await settled(app);
  await expect(page.locator('[data-testid=mode-interview]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-testid=mode-lesson]').click();
  await expect(page.locator('[data-testid=interview-panel]')).toHaveCount(0);
});

// Сценарии брифа 1 и 14: вопрос об опыте из расшифровки, без снимка.
test('ручная генерация: вопрос из расшифровки, запрос без снимка, поток, задержки, копирование', async () => {
  await start();
  await interviewerSays('Расскажите о своём профессиональном опыте');
  await expect(page.locator('[data-testid=interview-question]')).toHaveText('Расскажите о своём профессиональном опыте');
  // Пока реплика открыта, это ещё не вопрос: ждём конца по паузе.
  await expect.poll(() => seam(app, (s) => s.interviewState().question?.text ?? null)).toBe('Расскажите о своём профессиональном опыте');
  await expect(phase()).toHaveText(strings.interview.phases.waiting);
  server.queue({ chunks: ['Последние три года ', 'я тимлид в DERUFA.'], firstDelayMs: 300, chunkDelayMs: 300 });
  await page.locator('[data-testid=interview-generate]').click();
  await expect(phase()).toHaveText(strings.interview.phases.generating);
  await expect(reply()).toHaveText('Последние три года я тимлид в DERUFA.');
  await expect(phase()).toHaveText(strings.interview.phases.ready);

  expect(server.requests).toHaveLength(1);
  const b = body(0);
  expect(b.system[0]!.text).toBe(INTERVIEW_SYSTEM_PROMPT);
  expect(b.system[1]!.text).toContain('<candidate_profile>');
  expect(b.system[1]!.text).toContain('DERUFA');
  expect(b.system[1]!.cache_control).toEqual({ type: 'ephemeral' });
  expect(b.max_tokens).toBe(800);
  expect(typeof b.messages[0]!.content).toBe('string');
  expect(JSON.stringify(b)).not.toContain('"image"');
  expect(userText(0)).not.toContain(SCREEN_ABSENT_NOTE);
  expect(latestQuestion(0)).toBe('Расскажите о своём профессиональном опыте');
  expect(userText(0)).toContain(INTERVIEW_LENGTH_RULES.normal);
  expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);

  const timings = page.locator('[data-testid=interview-timings]');
  await expect(timings).toBeVisible();
  const measured = await seam(app, (s) => s.interviewState().answer?.timings);
  expect(measured?.firstTokenMs).toBeGreaterThan(0);
  expect(measured?.totalMs).toBeGreaterThanOrEqual(measured?.firstTokenMs ?? 0);
  expect(measured?.classifyMs).not.toBeNull();

  await page.locator('[data-testid=interview-copy]').click();
  await expect(page.locator('[data-testid=interview-copied]')).toBeVisible();
  expect(await seam(app, (s) => s.clipboardText())).toBe('Последние три года я тимлид в DERUFA.');
});

// Сценарии брифа 7, 9 и 19: неполный вопрос ждёт продолжения, потом ответ сам.
test('авто: неполный вопрос ждёт продолжения, законченный — ответ без нажатия и без снимка', async () => {
  await start({ ...INTERVIEW_CONFIG, interview: { candidate: CANDIDATE, autoAnswer: true, withScreen: true } });
  await setListening(true);
  await seam(app, (s) => s.setScreenMode('synthetic'));
  server.queue({ chunks: ['Конфликты я разбираю один на один.'] });
  await interviewerSays('Расскажите как вы');
  await expect(phase()).toHaveText(strings.interview.phases.listening);
  await page.waitForTimeout(1500);
  expect(server.requests).toHaveLength(0);

  await interviewerSays('справлялись с конфликтами в команде');
  await expect(reply()).toHaveText('Конфликты я разбираю один на один.');
  expect(server.requests).toHaveLength(1);
  expect(latestQuestion(0)).toBe('Расскажите как вы справлялись с конфликтами в команде');
  expect(JSON.stringify(body(0))).not.toContain('"image"');
  expect(await seam(app, (s) => s.screenCaptureCount())).toBe(0);
  expect(await seam(app, (s) => s.interviewState().answer?.origin)).toBe('auto');

  // Тот же вопрос второй раз автоответ не запускает.
  await interviewerSays('Расскажите как вы справлялись с конфликтами в команде');
  await page.waitForTimeout(1500);
  expect(server.requests).toHaveLength(1);
});

test('авто без прослушивания не срабатывает; продолжение речи отменяет идущий автоответ', async () => {
  await start({ ...INTERVIEW_CONFIG, interview: { candidate: CANDIDATE, autoAnswer: true } });
  await setListening(false);
  await interviewerSays('Расскажите о своём опыте работы');
  await page.waitForTimeout(1500);
  expect(server.requests).toHaveLength(0);

  await setListening(true);
  server.queue({ chunks: ['Долгий'], firstDelayMs: 200, stall: true });
  await interviewerSays('Почему вы хотите работать у нас?');
  await expect.poll(() => server.requests.length).toBe(1);
  // Речь без финала (шум, «угу») автоответ не отменяет; отменяет распознанное продолжение.
  await voice('student', true);
  await page.waitForTimeout(300);
  expect(server.requests[0]!.aborted).toBe(false);
  await injectFinal('student', 'и коротко про зарплату');
  await expect.poll(() => server.requests[0]!.aborted).toBe(true);
  await expect(phase()).toHaveText(strings.interview.phases.listening);
});

// Сценарий брифа 12.
test('«Короче» и «Подробнее»: тот же вопрос, другой max_tokens; на краю кнопка недоступна', async () => {
  await start();
  await page.locator('[data-testid=question]').fill('Как вы управляете командой?');
  await page.locator('[data-testid=question]').press('Enter');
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
  expect(server.requests.map((_, i) => latestQuestion(i))).toEqual(Array(4).fill('Как вы управляете командой?'));
  // Длина — только в сообщении пользователя: кэшируемая часть одна и та же.
  expect(body(1).system).toEqual(body(0).system);
});

// Сценарии брифа 8 и 13.
test('отмена устаревшего: новый вопрос обрывает идущий запрос, на экране только новый ответ', async () => {
  await start();
  server.queue({ chunks: ['Старый ', 'ответ ', 'про ', 'опыт'], firstDelayMs: 200, chunkDelayMs: 1500 }, { chunks: ['Новый ответ про зарплату.'], firstDelayMs: 200 });
  await page.locator('[data-testid=question]').fill('Расскажите о своём опыте');
  await page.locator('[data-testid=question]').press('Enter');
  await expect(reply()).toContainText('Старый');
  await page.locator('[data-testid=question]').fill('Какие у вас зарплатные ожидания?');
  await page.locator('[data-testid=question]').press('Enter');
  await expect(reply()).toHaveText('Новый ответ про зарплату.');
  await expect.poll(() => server.requests[0]!.aborted).toBe(true);
  await page.waitForTimeout(1800);
  await expect(reply()).toHaveText('Новый ответ про зарплату.');
  // Сценарий 4: зарплата из профиля в запросе.
  expect(body(1).system[1]!.text).toContain('от 250 000 рублей');
});

test('хоткей отмены останавливает генерацию собеседования', async () => {
  await start();
  server.queue({ chunks: ['Начало'], firstDelayMs: 200, stall: true });
  await page.locator('[data-testid=question]').fill('Расскажите о релокации');
  await page.locator('[data-testid=question]').press('Enter');
  await expect(reply()).toHaveText('Начало');
  await app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), HOTKEYS.cancel);
  await expect(page.locator('[data-testid=interview-cancelled]')).toBeVisible();
  await expect.poll(() => server.requests[0]!.aborted).toBe(true);
  // Сценарий 5: условия релокации из профиля в запросе.
  expect(body(0).system[1]!.text).toContain('готова к переезду в Казань');
});

// Сценарий брифа 10.
test('«Недостаточно данных»: маркер без реплики — понятная пометка и фаза', async () => {
  await start();
  server.queue({ chunks: ['[мало данных]'] });
  await page.locator('[data-testid=question]').fill('Какой у вас опыт с Kubernetes?');
  await page.locator('[data-testid=question]').press('Enter');
  await expect(page.locator('[data-testid=interview-insufficient]')).toHaveText(strings.interview.noData);
  await expect(phase()).toHaveText(strings.interview.phases.insufficient);
});

// Сценарии брифа 2 и 6: компания русскими буквами в вопросе, ответ — анализ экрана.
// Истории 26 и 29: дважды комментарий — один автоматический повтор, текст скрыт до «Показать всё равно».
test('мета-ответ дважды: повтор с напоминанием, текст скрыт, компания и числа помечены', async () => {
  await start();
  const meta = 'На экране открыт ChatGPT. Ошибок в вопросе нет, рост был 40%.';
  server.queue({ chunks: [meta] }, { chunks: [meta] });
  await page.locator('[data-testid=question]').fill('чем вы занимались в деруфе');
  await page.locator('[data-testid=question]').press('Enter');
  await expect(page.locator('[data-testid=interview-meta-show]')).toBeVisible();
  await expect(reply()).toHaveText(strings.interview.metaHidden);
  await expect(reply()).not.toContainText('На экране');
  expect(server.requests).toHaveLength(2);
  expect(userText(0)).not.toContain(META_RETRY_NOTE);
  expect(userText(1)).toContain(META_RETRY_NOTE);
  expect(body(1).system).toEqual(body(0).system);
  await expect(page.locator('[data-testid=interview-company-warning]')).toContainText('DERUFA');
  await expect(page.locator('[data-testid=interview-numbers-warning]')).toContainText('40%');
  await expect(page.locator('[data-testid=interview-copy]')).toBeDisabled();
  expect(await page.evaluate(() => window.api.interviewCopy())).toBe(false);

  await page.locator('[data-testid=interview-meta-show]').click();
  await expect(reply()).toHaveText(meta);
  await expect(page.locator('[data-testid=interview-meta-warning]')).toBeVisible();
  await page.waitForTimeout(500);
  expect(server.requests).toHaveLength(2);
});

test('мета-ответ, затем реплика: видна нормальная реплика', async () => {
  await start();
  server.queue({ chunks: ['На экране открыт ChatGPT, ', 'вопрос про опыт.'], chunkDelayMs: 800 }, { chunks: ['Я три года вела команду в DERUFA.'], firstDelayMs: 800 });
  await page.locator('[data-testid=question]').fill('Расскажите о своём опыте');
  await page.locator('[data-testid=question]').press('Enter');
  // Пока идёт комментарий, в области реплики — фаза, а не его текст.
  await expect(reply()).toHaveText(strings.interview.phases.generating);
  await expect(reply()).not.toContainText('На экране');
  await expect(reply()).toHaveText('Я три года вела команду в DERUFA.');
  await expect(phase()).toHaveText(strings.interview.phases.ready);
  expect(server.requests).toHaveLength(2);
  await expect(page.locator('[data-testid=interview-meta-show]')).toHaveCount(0);
  await expect(page.locator('[data-testid=interview-meta-warning]')).toHaveCount(0);
});

// Сценарий брифа 15.
test('режим урока: прежний запрос с промптом урока, фраза ученика не идёт в менеджер диалога', async () => {
  await start({ welcomeVersion: WELCOME_VERSION });
  await injectFinal('student', 'Расскажите про дроби?');
  await page.locator('[data-testid=question]').fill('Что такое дробь?');
  await page.locator('[data-testid=question]').press('Enter');
  await expect.poll(() => seam(app, (s) => s.hintHistory().at(-1)?.status)).toBe('done');
  expect(body(0).system[0]!.text).toBe(DEFAULT_SYSTEM_PROMPT);
  expect(JSON.stringify(body(0))).not.toContain('<latest_question>');
  const state = await seam(app, (s) => s.interviewState());
  expect(state.history).toHaveLength(0);
  expect(await page.evaluate(() => window.api.interviewGenerate({ question: 'Кто вы?' }))).toEqual({ refused: 'mode' });
});
