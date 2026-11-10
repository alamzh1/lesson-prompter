import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { HOTKEYS } from '../src/shared/hotkeys';
import { DEFAULT_SYSTEM_PROMPT, SCREEN_DEFAULT_QUESTION } from '../src/shared/llm';
import { SCREEN_ABSENT_NOTE } from '../src/main/hints/context';
import { COMPACT_SIZE, WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { startFakeDeepgram } from './fake-deepgram';
import { freshDataDir, frontPid, launch, removeDataDir, ROOT, seam, settled } from './helpers';

// Подставные значения для тестовых серверов, настоящими ключами не являются.
const API_KEY = 'sk-e2e-fake-key-MARKER-0123456789';
const STT_KEY = 'dg-e2e-fake-key-MARKER-0123456789';
const electronBinary = createRequire(import.meta.url)('electron') as unknown as string;
const SECTIONS = Array.from({ length: 6 }, (_, i) => `# Раздел ${i + 1}\n\nМЕТКА-${i + 1}\n\n${`Текст раздела номер ${i + 1}. `.repeat(120)}\n`).join('\n');

let server: FakeAnthropic;
let data: string;
let files: string;
let app: ElectronApplication;
let page: Page;
let deepgram: Awaited<ReturnType<typeof startFakeDeepgram>> | null = null;

const FAKE_MIC = ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${join(ROOT, 'e2e/fixtures/speech-ru-16k.wav')}`, '--no-sandbox'];
// Страница могла быть в середине перезапуска: тогда опрос просто повторится.
const inWindow = <T>(code: string) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.webContents.executeJavaScript(c) as Promise<T>, code).catch(() => null);

const id = (name: string) => page.locator(`[data-testid=${name}]`);
const hotkey = (accelerator: string) => app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), accelerator);
const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.getBounds());
const injectFinal = (speaker: 'student' | 'teacher', text: string, eventId: string) =>
  app.evaluate((_e, e) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ ...e, ts: Date.now() }), { id: eventId, speaker, text });
const saveKey = async () => {
  expect(await page.evaluate((key) => window.api.saveApiKey(key), API_KEY)).toEqual({ ok: true });
};
const setSettings = (patch: Record<string, unknown>) => page.evaluate((p) => window.api.setSettings(p), patch);
const openNotes = async (text = SECTIONS) => {
  const path = join(files, 'lesson.md');
  writeFileSync(path, text);
  await app.evaluate((_e, p) => (globalThis as never as { __lpTest: { setNotesPick(x: string): void } }).__lpTest.setNotesPick(p), path);
  await page.evaluate(() => window.api.notesPickFile());
};
const startSession = async () => {
  await id('session-start').click();
  await expect(id('session-strip')).toBeVisible();
};
/** Новый сеанс поверх неэкспортированного урока: сначала вопрос (e2e/lesson-guard.spec.ts), здесь — «Не сохранять». */
const startSessionDiscarding = async () => {
  await id('session-start').click();
  await id('lesson-guard-discard').click();
  await expect(id('session-strip')).toBeVisible();
};
const lastBody = () => server.requests.at(-1)?.body as { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
const lastUserText = () => String(lastBody().messages.at(-1)?.content);

/** Всё работает: подставной микрофон и Deepgram, ошибок нет, поэтому полоска в одну строку. */
async function startClean(dir: string): Promise<void> {
  deepgram = await startFakeDeepgram();
  await start(dir, { sttBase: deepgram.url, args: FAKE_MIC });
  await seam(app, (s) => s.setAudioPermissions({ microphone: 'granted', screen: 'denied' }));
  await seam(app, (s) => s.setAudioVad('pass'));
  await page.evaluate(() => window.api.setSettings({ sttProvider: 'deepgram' }));
  await page.evaluate((key) => window.api.saveSttKey('deepgram', key), STT_KEY);
  await expect.poll(() => page.evaluate(async () => (await window.api.sttState()).hasKey)).toBe(true);
}

async function start(dir: string, options: { sttBase?: string; args?: string[] } = {}): Promise<void> {
  ({ app, page } = await launch(dir, { apiBase: server.url, ...options }));
  await settled(app);
}

test.beforeEach(async () => {
  server = await startFakeAnthropic();
  files = mkdtempSync(join(tmpdir(), 'lp-e2e-session-'));
  // Только микрофон, и тот запрещён швом: настоящая запись не начинается ни при каких условиях.
  data = freshDataDir({ welcomeVersion: WELCOME_VERSION, systemAudio: false });
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  await server.close();
  await deepgram?.close();
  deepgram = null;
  removeDataDir(data);
  rmSync(files, { recursive: true, force: true });
});

test.describe('полоска', () => {
  test('«Начать сеанс»: полоска сверху по центру с нужными кнопками; «Развернуть» и «Завершить» возвращают прежнее окно', async () => {
    await startClean(data);
    const full = { x: 200, y: 180, width: 640, height: 300 };
    await app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setBounds(b), full);
    await startSession();
    await expect(id('audio-dot'), 'прослушивание стартует').toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.bar);

    const strip = await bounds();
    const area = await app.evaluate(({ screen, BrowserWindow }) => screen.getDisplayMatching(BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))!.getBounds()).workArea);
    expect(strip?.height).toBe(COMPACT_SIZE.bar);
    expect(strip?.width).toBe(COMPACT_SIZE.width);
    expect((strip?.x ?? 0) - area.x).toBe(Math.round((area.width - COMPACT_SIZE.width) / 2));
    expect((strip?.y ?? 0) - area.y).toBeLessThan(20);
    expect(await seam(app, (s) => s.savedBounds())).toEqual(full);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.isContentProtected())).toBe(true);

    for (const name of ['ask', 'session-expand', 'session-end', 'record-indicator', 'question']) await expect(id(name), name).toBeVisible();
    for (const name of ['tab-notes', 'open-settings', 'answer', 'notes-tab']) await expect(id(name), name).toBeHidden();
    const box = await id('session-end').boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0), 'кнопки целиком в полоске').toBeLessThanOrEqual(COMPACT_SIZE.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await id('session-expand').click();
    await expect.poll(bounds).toEqual(full);
    await expect(id('session-collapse')).toBeVisible();
    expect((await seam(app, (s) => s.sessionState())).active, 'сеанс идёт дальше').toBe(true);

    // Новый размер в развёрнутом окне запоминается, а не теряется при следующем сжатии.
    const changed = { ...full, width: 700 };
    await app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setBounds(b), changed);
    await page.waitForTimeout(400);
    await id('session-collapse').click();
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.bar);
    await id('session-end').click();
    await expect.poll(bounds).toEqual(changed);
    await expect(id('session-start')).toBeVisible();
    expect(await seam(app, (s) => s.sessionState())).toMatchObject({ active: false, compact: false });
  });

  test('падение процесса в полоске: при следующем запуске окно полного размера', async () => {
    await start(data);
    const full = { x: 150, y: 120, width: 720, height: 320 };
    await app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setBounds(b), full);
    await startSession();
    await expect.poll(async () => (await bounds())?.height).toBeLessThanOrEqual(COMPACT_SIZE.preview);
    // Подождать дольше отложенного сохранения: оно не должно записать размер полоски.
    await page.waitForTimeout(600);
    app.process().kill('SIGKILL');
    await app.waitForEvent('close').catch(() => undefined);

    expect(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).bounds).toEqual(full);
    await start(data);
    expect(await bounds()).toEqual(full);
    await expect(id('session-start')).toBeVisible();
  });

  test('выход из полоски: сохранён полный размер', async () => {
    await start(data);
    const full = { x: 150, y: 120, width: 720, height: 320 };
    await app.evaluate(({ BrowserWindow }, b) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.setBounds(b), full);
    await startSession();
    await app.close();
    expect(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).bounds).toEqual(full);
    await start(data);
    expect(await bounds()).toEqual(full);
  });

  test('полоску всегда можно вернуть: значок, сквозные клики снимаются, падение интерфейса не теряет сеанс', async () => {
    await start(data);
    const before = await bounds();
    await seam(app, (s) => s.toggleClickThrough());
    await startSession();
    await expect(id('overlay')).not.toHaveClass(/overlay-click-through/);

    await seam(app, (s) => s.crashRenderer());
    await expect.poll(() => seam(app, (s) => s.lifecycle().includes('renderer-restart'))).toBe(true);
    await expect.poll(() => inWindow<boolean>(`document.querySelector('[data-testid=session-strip]') !== null`), { timeout: 15_000 }).toBe(true);
    expect((await bounds())?.height).toBeLessThanOrEqual(COMPACT_SIZE.preview);

    const labels = await seam(app, (s) => s.trayItems().map((i) => i.label));
    expect(labels).toContain(strings.tray.expand);
    expect(labels).toContain(strings.tray.endSession);
    await app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(x: string): void } }).__lpTest.trayClick(label), strings.tray.expand);
    await expect.poll(bounds).toEqual(before);
    await app.evaluate((_e, label) => (globalThis as never as { __lpTest: { trayClick(x: string): void } }).__lpTest.trayClick(label), strings.tray.endSession);
    await expect.poll(() => inWindow<boolean>(`document.querySelector('[data-testid=session-start]') !== null`)).toBe(true);
    expect((await seam(app, (s) => s.trayItems().map((i) => i.label)))).not.toContain(strings.tray.endSession);
  });

  test('новый сеанс очищает чат и расшифровку; завершение их не очищает', async () => {
    await start(data);
    await saveKey();
    await startSession();
    await injectFinal('student', 'Почему небо голубое?', 's1');
    await id('question').fill('первый');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory().length)).toBe(1);
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    await id('session-end').click();
    await expect(id('session-start')).toBeVisible();
    expect(await seam(app, (s) => s.transcript().length)).toBe(1);
    expect(await seam(app, (s) => s.hintHistory().length)).toBe(1);
    await expect(id('position')).toHaveText('1 из 1');

    // Урок не экспортирован: новый сеанс сначала спрашивает (e2e/lesson-guard.spec.ts), здесь — «Не сохранять».
    await id('session-start').click();
    await id('lesson-guard-discard').click();
    await expect(id('session-strip')).toBeVisible();
    expect(await seam(app, (s) => s.transcript().length)).toBe(0);
    expect(await seam(app, (s) => s.hintHistory().length)).toBe(0);
    await id('session-end').click();
    await expect(id('position')).toHaveText('');
    await expect(id('transcript-line')).toHaveCount(0);
  });
});

test.describe('ответ под полоской', () => {
  test('раскрывается потоком; Esc сворачивает; 1–3 строки при свёрнутом; глобальный Esc занят только на это время', async () => {
    await start(data);
    await saveKey();
    await startSession();
    expect(await seam(app, (s) => s.escapeRegistered())).toBe(false);
    server.queue({ chunks: ['Первая часть. ', 'Вторая часть. ', 'Строка.\n'.repeat(30)], firstDelayMs: 300, chunkDelayMs: 200 });
    await id('question').fill('что такое дробь?');
    await id('question').press('Enter');

    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.answer);
    await expect(id('answer')).toBeVisible();
    await expect(id('answer-text')).toContainText('Первая часть.');
    await expect(id('answer')).toHaveAttribute('data-state', 'streaming');
    await expect(id('answer')).toHaveAttribute('data-state', 'done');
    await expect(id('question')).toHaveValue('');
    expect(await seam(app, (s) => s.escapeRegistered())).toBe(true);

    await seam(app, (s) => s.pressGlobalEscape());
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.preview);
    await expect(id('answer')).toBeHidden();
    expect(await seam(app, (s) => s.escapeRegistered()), 'Esc снова у других программ').toBe(false);
    const preview = id('session-preview');
    await expect(preview).toContainText('Первая часть.');
    const lines = await preview.evaluate((el) => {
      const text = el.querySelector('[data-testid=session-preview-text]') as HTMLElement;
      return text.clientHeight / parseFloat(getComputedStyle(text).lineHeight);
    });
    expect(Math.round(lines)).toBeGreaterThanOrEqual(1);
    expect(Math.round(lines)).toBeLessThanOrEqual(3);

    await preview.click();
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.answer);
    await page.locator('body').click({ position: { x: 400, y: 200 } });
    await page.keyboard.press('Escape');
    // Глобальный Esc перехватил бы нажатие в настоящем запуске; в окне работает тот же путь.
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.preview);
    await expect.poll(() => seam(app, (s) => s.sessionState().compact)).toBe(true);
  });

  test('Cmd+Shift+Enter и кнопка без фокуса: активное приложение не меняется, окно фокус не берёт', async () => {
    test.skip(process.platform !== 'darwin', 'активное приложение спрашивается средствами macOS');
    await start(data);
    await saveKey();
    await startSession();
    await injectFinal('student', 'Почему дробь не сокращается?', 's1');

    const dir = mkdtempSync(join(tmpdir(), 'lp-e2e-target-'));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child: ChildProcess = spawn(electronBinary, [join(ROOT, 'e2e/fixtures/focus-target/main.cjs'), `--user-data-dir=${dir}`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      const pid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('тестовое приложение не запустилось')), 20_000);
        child.stdout?.setEncoding('utf8').on('data', (text: string) => {
          const line = text.split('\n').find((l) => l.startsWith('READY:'));
          if (line) {
            clearTimeout(timer);
            resolve(Number(line.slice(6)));
          }
        });
      });
      await expect.poll(frontPid, { timeout: 8000 }).toBe(pid);
      const focused = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.isFocused());
      expect(await focused()).toBe(false);

      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(1);
      expect(lastUserText()).toContain('Почему дробь не сокращается?');
      await expect(id('answer')).toHaveAttribute('data-state', 'done');
      expect(frontPid(), 'активным осталось то же приложение').toBe(pid);
      expect(await focused(), 'окно не взяло фокус').toBe(false);
      expect((await bounds())?.height).toBe(COMPACT_SIZE.answer);

      // Мышь и Enter: панель стала ключевым окном, но после отправки ввод возвращается созвону.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('index.html'))?.focus());
      await expect.poll(focused).toBe(true);
      expect(frontPid(), 'панель не делает приложение активным').toBe(pid);
      await id('question').fill('с клавиатуры');
      await id('question').press('Enter');
      await expect.poll(() => server.requests.length).toBe(2);
      await expect.poll(focused, { timeout: 5000 }).toBe(false);
      expect(frontPid()).toBe(pid);
      await expect(id('answer')).toHaveAttribute('data-state', 'done');

      // Окно показано без фокуса: из скрытого состояния тот же путь.
      await seam(app, (s) => s.toggle());
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(3);
      await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
      expect(frontPid()).toBe(pid);
      expect(await focused()).toBe(false);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('одинаково в сеансе и вне его: просьба разобрать экран, потом вопрос ученика, потом свой текст', async () => {
    await start(data);
    await saveKey();

    for (const inSession of [false, true]) {
      const before = server.requests.length;
      if (inSession) await startSessionDiscarding();
      await seam(app, (s) => s.toggleClickThrough());
      await seam(app, (s) => s.toggleClickThrough());
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length, 'нет вопроса и расшифровки — уходит просьба разобрать экран').toBe(before + 1);
      expect(lastUserText()).toContain(SCREEN_DEFAULT_QUESTION);
      await expect(id('answer')).toHaveAttribute('data-state', 'done');

      await injectFinal('student', 'Как найти общий знаменатель?', `s-${String(inSession)}`);
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(before + 2);
      expect(lastUserText()).toContain('Вопрос: Как найти общий знаменатель?');
      await expect(id('answer-question')).toContainText(strings.chat.fromStudent);
      await expect(id('answer')).toHaveAttribute('data-state', 'done');

      await id('question').fill('свой вопрос');
      await hotkey(HOTKEYS.askText);
      await expect.poll(() => server.requests.length).toBe(before + 3);
      expect(lastUserText()).toContain('Вопрос: свой вопрос');
      await expect(id('answer')).toHaveAttribute('data-state', 'done');
      await expect(id('question')).toHaveValue('');
      if (inSession) await id('session-end').click();
      else await id('end-session').click();
    }
  });
});

test.describe('контекст, записанный сервером', () => {
  test('профиль, конспект с cache_control, последние 8 реплик, память чата, вопрос; реплики и вопрос после точки кэша', async () => {
    await start(data);
    await saveKey();
    await openNotes('# Дроби\n\nКОНСПЕКТ-МЕТКА\n');
    await startSession();
    for (let i = 0; i < 10; i++) await injectFinal(i % 2 ? 'teacher' : 'student', `реплика-номер-${i}`, `r${i}`);
    await id('question').fill('первый вопрос');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    await id('question').fill('второй вопрос');
    await id('question').press('Enter');
    await expect.poll(() => server.requests.length).toBe(2);

    const body = lastBody();
    expect(body.system).toHaveLength(2);
    expect(body.system[0]?.text).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(body.system[0]?.cache_control).toBeUndefined();
    expect(body.system[1]?.text).toContain('КОНСПЕКТ-МЕТКА');
    expect(body.system[1]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(JSON.stringify(body.system)).not.toContain('реплика-номер');
    expect(JSON.stringify(body.system)).not.toContain('второй вопрос');

    expect(body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(body.messages[0]?.content).toBe('первый вопрос');
    expect(body.messages[1]?.content).toBe('Ответ 1');
    const last = lastUserText();
    for (let i = 2; i < 10; i++) expect(last).toContain(`реплика-номер-${i}`);
    expect(last).not.toContain('реплика-номер-1\n');
    expect(last).not.toContain('реплика-номер-0');
    expect(last.indexOf('реплика-номер-9')).toBeLessThan(last.indexOf('второй вопрос'));

    // Честная подпись: что на самом деле ушло.
    await id('session-expand').click();
    await expect(id('answer-context')).toHaveAttribute('data-context', 'lesson');
    await expect(id('answer-context')).toContainText('реплик: 8');
    await expect(id('answer-context')).toContainText(strings.chat.contextNotes);
  });

  test('запрос без контекста не выдаётся за ответ по контексту', async () => {
    await start(data);
    await saveKey();
    await startSession();
    await id('question').fill('просто вопрос');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1);
    expect(server.requests[0]?.body.messages).toEqual([{ role: 'user', content: `просто вопрос\n${SCREEN_ABSENT_NOTE}` }]);
    await expect(id('answer-context')).toHaveAttribute('data-context', 'none');
    await expect(id('answer-context')).toHaveText(strings.chat.contextNone);
    await page.keyboard.press('Escape');
    await seam(app, (s) => s.pressGlobalEscape());
    await expect(id('session-preview')).toContainText(strings.chat.contextNone);
  });

  test('число реплик настраивается', async () => {
    await start(data);
    await saveKey();
    await setSettings({ replicaCount: 2 });
    await injectFinal('student', 'реплика-а', 'a');
    await injectFinal('teacher', 'реплика-б', 'b');
    await injectFinal('teacher', 'реплика-в', 'c');
    await id('question').fill('q');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1);
    expect(lastUserText()).not.toContain('реплика-а');
    expect(lastUserText()).toContain('реплика-б');
    expect(lastUserText()).toContain('реплика-в');
  });

  test('прокрутка к разделу: в запросе выдержка этого раздела; и в просмотре, и в редакторе', async () => {
    await start(data);
    await saveKey();
    await openNotes();
    await hotkey(HOTKEYS.tabNotes);
    await expect(id('notes-view').locator('h1').first()).toHaveText('Раздел 1');

    const excerpt = () => lastBody().system[1]?.text ?? '';
    await id('notes-view').evaluate((el) => {
      const heading = [...el.querySelectorAll('h1')].find((h) => h.textContent === 'Раздел 5') as HTMLElement;
      el.scrollTop = heading.offsetTop;
    });
    await expect.poll(() => seam(app, (s) => s.notesState().position.line)).toBeGreaterThan(0);
    await id('question').fill('по разделу');
    await id('question').press('Enter');
    await expect.poll(() => server.requests.length).toBe(1);
    expect(excerpt().length).toBeLessThanOrEqual(8200);
    expect(excerpt()).toContain('МЕТКА-5');
    expect(excerpt()).not.toContain('МЕТКА-1');
    await expect(id('answer')).toHaveAttribute('data-state', 'done');

    // Редактор: курсор в начале файла, на экране раздел 3. Важно то, что видно.
    await hotkey(HOTKEYS.tabNotes);
    await id('notes-edit').click();
    await expect(id('notes-editor')).toBeVisible();
    const scrolled = await id('notes-editor').evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(0, 0);
      const ratio = el.value.indexOf('# Раздел 3') / el.value.length;
      el.scrollTop = ratio * el.scrollHeight;
      return el.scrollTop;
    });
    expect(scrolled).toBeGreaterThan(0);
    await expect.poll(() => seam(app, (s) => s.notesState().position.editorScrollTop)).toBeGreaterThan(0);
    await page.waitForTimeout(250);
    await id('question').fill('по редактору');
    await id('question').press('Enter');
    await expect.poll(() => server.requests.length).toBe(2);
    expect(excerpt()).toContain('Раздел 3');
    expect(excerpt()).toContain('Раздел 2');
    expect(excerpt(), 'не начало файла по курсору').not.toContain('МЕТКА-6');
  });

  test('снимок в каждом ответе, только в текущем сообщении; конспект приоритетнее; геометрия полоски цела; кнопки «+ экран» нет', async () => {
    await start(data);
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await openNotes('# Дроби\n\nКОНСПЕКТ-МЕТКА\n');
    await startSession();
    await expect(id('session-screen')).toHaveCount(0);
    expect(await id('session-strip').evaluate((el) => el.scrollWidth <= el.clientWidth), 'полоска без переполнения').toBe(true);
    await expect(id('ask')).toBeVisible();

    await injectFinal('student', 'Почему дробь не сокращается?', 's1');
    await id('question').fill('первый');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    const images = () => lastBody().messages.filter((m) => Array.isArray(m.content));
    expect(images()).toHaveLength(1);
    expect(lastBody().messages.at(-1)).toBe(images()[0]);
    const parts = images()[0]?.content as { type: string; text?: string }[];
    expect(parts[0]?.type).toBe('image');
    expect(parts[1]?.text).toContain('опирайся на конспект');
    expect((await bounds())?.height).toBe(COMPACT_SIZE.answer);
    const system = lastBody().system;
    expect(system.at(-1)?.cache_control, 'точка кэша на месте').toEqual({ type: 'ephemeral' });
    expect(JSON.stringify(system), 'снимок после точки кэша').not.toContain('"image"');

    await id('question').fill('следом');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory()[1]?.status)).toBe('done');
    expect(images(), 'старый снимок заново не уходит').toHaveLength(1);
    expect(lastBody().messages.at(-1)).toBe(images()[0]);
    expect(lastBody().messages[0]?.content).toContain('снимок экрана');
    expect(lastBody().system).toEqual(system);
    expect((await seam(app, (s) => s.hintHistory())).map((h) => h.withScreen)).toEqual([true, true]);
  });

  test('в полоске снимок удался без конспекта и реплик: в превью нет «только по вопросу»', async () => {
    await start(data);
    await saveKey();
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await startSession();
    await id('question').fill('вопрос');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    await expect(id('answer-context')).toHaveText(strings.chat.contextUsed([strings.chat.contextScreen]));
    await id('session-answer-collapse').click();
    await expect(id('session-preview')).toBeVisible();
    await expect(id('session-preview')).not.toContainText(strings.chat.contextNone);
  });

  test('в полоске ход без снимка: пометка видна и в свёрнутом ответе, геометрия цела', async () => {
    await start(data);
    await saveKey();
    await startSession();
    await id('question').fill('вопрос');
    await id('ask').click();
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    await expect(id('answer-no-screen')).toBeVisible();
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.answer);
    await id('session-answer-collapse').click();
    await expect(id('session-preview-no-screen')).toBeVisible();
    await expect.poll(async () => (await bounds())?.height).toBe(COMPACT_SIZE.preview);
  });
});

test.describe('автоподсказка', () => {
  test('выключена по умолчанию: вопрос ученика денег не тратит', async () => {
    await start(data);
    await saveKey();
    await startSession();
    await injectFinal('student', 'Почему дробь не сокращается?', 's1');
    await page.waitForTimeout(400);
    expect(server.requests).toHaveLength(0);
  });

  test('включена: только вопрос ученика, пауза от повторов, без снимка; вкладка и телесуфлёр на месте; предупреждение о расходах', async () => {
    await start(data);
    await saveKey();
    await openNotes();
    await setSettings({ autoHint: true });
    await hotkey(HOTKEYS.tabNotes);
    await id('session-start').click();
    await expect(id('session-strip')).toBeVisible();
    await id('session-expand').click();
    await hotkey(HOTKEYS.tabNotes);
    await expect(id('notes-view')).toBeVisible();
    await id('teleprompter-toggle').click();
    await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStop);

    // Подставной экран доступен: снимка нет потому, что автоподсказка его не просит, а не из-за отказа.
    await seam(app, (s) => s.setScreenMode('synthetic'));
    await injectFinal('teacher', 'Почему дробь не сокращается?', 't1');
    await injectFinal('student', 'Да, понятно, спасибо большое.', 's0');
    await page.waitForTimeout(200);
    expect(server.requests).toHaveLength(0);

    await injectFinal('student', 'Почему дробь не сокращается?', 's1');
    await expect.poll(() => server.requests.length).toBe(1);
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
    expect(lastUserText()).toContain('Вопрос: Почему дробь не сокращается?');
    expect(JSON.stringify(lastBody().messages)).not.toContain('"image"');
    expect((await seam(app, (s) => s.hintHistory()))[0]).toMatchObject({ origin: 'auto', withScreen: false });
    expect((await seam(app, (s) => s.hintHistory()))[0]?.screenSkipped).toBeUndefined();
    expect(await seam(app, (s) => s.screenCaptureCount()), 'захват даже не вызывался').toBe(0);
    await expect(id('answer-no-screen'), 'пометка не врёт: снимка никто не просил').toHaveCount(0);

    await expect(id('notes-view'), 'вкладка не сменилась').toBeVisible();
    await expect(id('teleprompter-toggle'), 'телесуфлёр идёт').toHaveText(strings.notes.teleprompterStop);
    const first = await id('notes-view').evaluate((el) => el.scrollTop);
    await expect.poll(() => id('notes-view').evaluate((el) => el.scrollTop)).toBeGreaterThan(first);

    // Вопросы подряд и повторы одной реплики: больше ни одного запроса.
    await injectFinal('student', 'Как найти общий знаменатель?', 's2');
    await injectFinal('student', 'Почему дробь не сокращается?', 's1');
    await page.waitForTimeout(300);
    expect(server.requests).toHaveLength(1);
  });

  test('в полоске: подсказка видна коротко, ответ сам не раскрывается; запрос преподавателя не отменяется', async () => {
    await start(data);
    await saveKey();
    await setSettings({ autoHint: true });
    await startSession();
    await injectFinal('student', 'Почему дробь не сокращается?', 's1');
    await expect.poll(() => server.requests.length).toBe(1);
    await expect(id('session-preview-text')).toContainText('Ответ 1');
    expect((await bounds())?.height).toBe(COMPACT_SIZE.preview);
    expect((await seam(app, (s) => s.sessionState())).answerOpen).toBe(false);

    await id('session-end').click();
    await startSessionDiscarding();
    server.queue({ chunks: ['медленно'], firstDelayMs: 800 });
    await id('question').fill('мой вопрос');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1 + 1);
    await injectFinal('student', 'Как найти общий знаменатель?', 's2');
    await page.waitForTimeout(200);
    expect(server.requests, 'занято: авто не сработало').toHaveLength(2);
    expect(server.requests[1]?.aborted).toBe(false);
    await expect.poll(() => seam(app, (s) => s.hintHistory()[0]?.status)).toBe('done');
  });

  test('настройка предупреждает о расходах', async () => {
    await start(data);
    const [settings] = await Promise.all([app.waitForEvent('window'), page.evaluate(() => void window.api.openSettings())]);
    await settings.locator('[data-testid=settings]').waitFor();
    await expect(settings.locator('[data-testid=auto-hint]')).not.toBeChecked();
    await expect(settings.locator('[data-testid=auto-hint-warning]')).toHaveText(strings.settings.autoHintWarning);
    await settings.locator('[data-testid=auto-hint]').check();
    await expect.poll(() => page.evaluate(async () => (await window.api.getSettings()).autoHint)).toBe(true);
    await settings.close();
  });
});

test.describe('профили и расходы', () => {
  test('профиль: свой промпт, длина и формат доходят до запроса; счётчик по usage в настройках', async () => {
    await start(data);
    await saveKey();
    const [settings] = await Promise.all([app.waitForEvent('window'), page.evaluate(() => void window.api.openSettings())]);
    const s = (name: string) => settings.locator(`[data-testid=${name}]`);
    await s('settings').waitFor();
    await s('profile-new-name').fill('Математика');
    await s('profile-add').click();
    await expect(s('profile-p1')).toBeChecked();
    await s('system-prompt').fill('Ты помогаешь учителю математики.');
    await s('save-prompt').click();
    await s('length-long').check();
    await s('format-steps').check();
    await s('replica-count').fill('3');
    await expect.poll(() => page.evaluate(async () => (await window.api.getSettings()).replicaCount)).toBe(3);

    server.queue({ chunks: ['ответ'], usage: { input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 4000 }, outputTokens: 500 });
    await id('question').fill('q');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1);
    const body = lastBody();
    expect(body.system[0]?.text).toContain('Ты помогаешь учителю математики.');
    expect(body.system[0]?.text).toContain('шаги');
    expect(body.max_tokens).toBe(1600);

    await expect.poll(() => seam(app, (a) => a.cost().requests)).toBe(1);
    // Haiku: 1000×0,10 + 2000×0,125 + 4000×0,01 + 500×0,50 = 640 на миллион.
    expect((await seam(app, (a) => a.cost())).llmUsd).toBeCloseTo(0.00064, 8);
    await expect(s('cost-total')).toContainText('$0.0006', { timeout: 5000 });
    await expect(s('cost-tokens')).toContainText('2000');

    // Вернуться на общий профиль: прежний промпт на месте.
    await s('profile-default').check();
    await expect(s('system-prompt')).toHaveValue(DEFAULT_SYSTEM_PROMPT);
    await s('profile-p1').check();
    await s('profile-delete').click();
    await expect(s('profile-default')).toBeChecked();
    await settings.close();
  });
});

test.describe('нет ключа или разрешения', () => {
  test('сеанс открывается, ответы работают по конспекту и вводу, ошибки в строке статуса', async () => {
    await start(data);
    // Проверяется отсутствие ключа: нужен провайдер с ключом, по умолчанию теперь локальный GigaAM.
    await page.evaluate(() => window.api.setSettings({ sttProvider: 'deepgram' }));
    await saveKey();
    await openNotes('# Дроби\n\nКОНСПЕКТ-МЕТКА\n');
    await startSession();
    await expect(id('audio-dot')).toHaveAttribute('data-phase', 'error');
    const notice = id('session-notice');
    await expect(notice.first()).toBeVisible();
    await expect(page.locator('[data-testid=session-notice]', { hasText: strings.stt.noKey })).toBeVisible();
    await expect(page.locator('[data-testid=session-notice]', { hasText: strings.audio.errors.micDenied.darwin })).toBeVisible();
    expect((await bounds())?.height, 'под ошибку есть место').toBe(COMPACT_SIZE.preview);

    await id('question').fill('по конспекту');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1);
    expect(lastBody().system[1]?.text).toContain('КОНСПЕКТ-МЕТКА');
    await expect(id('answer-text')).toHaveText('Ответ 1');
  });

  test('нет ключа Anthropic: ошибка на виду, полоска работает', async () => {
    await start(data);
    await startSession();
    await id('question').fill('вопрос');
    await id('ask').click();
    await expect(id('answer-error')).toBeVisible();
    await expect(id('answer-error')).toContainText(strings.errors.noKey);
    expect(server.requests).toHaveLength(0);
  });
});

test('весь путь: подставной микрофон и Deepgram, реплика из расшифровки уходит в ответ', async () => {
  await startClean(data);
  await saveKey();
  const fake = deepgram!;
  {
    await startSession();
    await expect(id('audio-dot')).toHaveAttribute('data-phase', 'listening', { timeout: 20_000 });
    await expect.poll(() => fake.connections.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect.poll(() => seam(app, (s) => s.cost().speechSeconds), { timeout: 20_000 }).toBeGreaterThan(0);
    fake.connections[0]?.results('реплика из настоящего пути', { isFinal: true, speechFinal: true });
    await expect.poll(() => seam(app, (s) => s.transcript().length)).toBe(1);
    await id('question').fill('что сказал преподаватель?');
    await id('ask').click();
    await expect.poll(() => server.requests.length).toBe(1);
    expect(lastUserText()).toContain('Преподаватель: реплика из настоящего пути');
    await id('session-end').click();
    await expect(id('audio-dot')).toHaveAttribute('data-phase', 'off');
  }
});

test('20 вопросов: от нажатия до первого токена в окне не больше 2 с, со снимком 3,5 с; на тестовом сервере', async () => {
  test.setTimeout(180_000);
  await start(data);
  await saveKey();
  await openNotes();
  await startSession();
  const measure = (question: string) =>
    page.evaluate(
      (question) =>
        new Promise<number>((resolve) => {
          const started = performance.now();
          const off = window.api.onHintChunk(() => {
            off();
            resolve(performance.now() - started);
          });
          void window.api.hintRequest({ question });
        }),
      question,
    );
  const times: number[] = [];
  const shots: number[] = [];
  for (let i = 0; i < 20; i++) {
    const shot = i % 2 === 1;
    // Ход без снимка теперь только при отказе захвата: кадр не снимается и не кодируется.
    if (shot) await seam(app, (s) => s.setScreenMode('synthetic'));
    else await seam(app, (s) => s.setScreenMode('denied'));
    const ms = await measure(`вопрос ${i}`);
    (shot ? shots : times).push(ms);
    await expect.poll(() => seam(app, (s) => s.hintHistory().at(-1)?.status)).toBe('done');
  }
  console.log(`Первый токен на тестовом сервере: без снимка макс. ${Math.round(Math.max(...times))} мс, со снимком макс. ${Math.round(Math.max(...shots))} мс`);
  expect(times).toHaveLength(10);
  expect(Math.max(...times)).toBeLessThan(2000);
  expect(Math.max(...shots)).toBeLessThan(3500);
});
