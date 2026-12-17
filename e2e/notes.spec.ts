import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { HOTKEYS } from '../src/shared/hotkeys';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { freshDataDir, launch, removeDataDir, seam, settled } from './helpers';

const LONG_PLAN = [
  '# Первый раздел',
  ...Array.from({ length: 40 }, (_, i) => `Абзац ${i}: дроби складываются после приведения к общему знаменателю.\n`),
  '## Второй раздел',
  '- пункт один',
  '- пункт два',
  '- пункт три',
  ...Array.from({ length: 40 }, (_, i) => `Текст ${i}: сравнение дробей с разными знаменателями.\n`),
  '## Третий раздел',
  'Конец плана.',
].join('\n');

let data: string;
let files: string;
let app: ElectronApplication;
let page: Page;

async function start(options: { apiBase?: string } = {}): Promise<void> {
  ({ app, page } = await launch(data, options));
  await settled(app);
}

test.beforeEach(async () => {
  data = freshDataDir();
  files = realpathSync(mkdtempSync(join(tmpdir(), 'lp-notes-e2e-')));
  await start();
});

test.afterEach(async () => {
  await app.close().catch(() => undefined);
  removeDataDir(data);
  rmSync(files, { recursive: true, force: true });
});

const id = (testId: string) => page.locator(`[data-testid=${testId}]`);
const notes = () => id('notes-tab');
const view = () => id('notes-view');
const editor = () => id('notes-editor');
const hotkey = (accelerator: string) => app.evaluate((_e, a) => (globalThis as never as { __lpTest: { hotkey(x: string): void } }).__lpTest.hotkey(a), accelerator);
const pick = (path: string | null) => app.evaluate((_e, p) => (globalThis as never as { __lpTest: { setNotesPick(x: string | null): void } }).__lpTest.setNotesPick(p), path);
const file = (name: string, content: string | Buffer) => {
  const path = join(files, name);
  writeFileSync(path, content);
  return path;
};
const openVia = async (path: string) => {
  await pick(path);
  await id('notes-open').click();
};
const scrollTop = () => view().evaluate((el) => el.scrollTop);
const openPlan = async () => {
  await hotkey(HOTKEYS.tabNotes);
  const path = file('plan.md', LONG_PLAN);
  await openVia(path);
  await expect(view().locator('h1')).toHaveText('Первый раздел');
  return path;
};

test('вкладки: Cmd+Shift+1/2 и кнопки; пустое состояние объясняет, что положить, и даёт «Открыть файл» и «Вставить текст»', async () => {
  await expect(id('answer')).toBeVisible();
  await expect(notes()).toBeHidden();
  await hotkey(HOTKEYS.tabNotes);
  await expect(notes()).toBeVisible();
  await expect(id('answer')).toBeHidden();
  await expect(id('tab-notes')).toHaveAttribute('aria-selected', 'true');
  await expect(notes()).toHaveAttribute('data-state', 'empty');
  await expect(id('notes-empty')).toContainText(strings.notes.empty);
  await expect(id('notes-empty')).toContainText(strings.notes.emptyWhat);
  await expect(id('tab-notes')).toHaveText(strings.tabs.notes);
  await expect(id('notes-open')).toBeVisible();
  await expect(id('notes-paste')).toBeVisible();
  await expect(id('notes-empty-open')).toBeVisible();
  await expect(id('notes-edit')).toBeDisabled();
  await expect(id('teleprompter-toggle')).toBeDisabled();

  await hotkey(HOTKEYS.tabHints);
  await expect(id('answer')).toBeVisible();
  await expect(notes()).toBeHidden();
  await id('tab-notes').click();
  await expect(notes()).toBeVisible();

  // Вкладка переживает перезапуск.
  await app.close();
  await start();
  await expect(notes()).toBeVisible();
});

test('«Вставить текст»: редактор, набранное само ложится в userData/notes/Конспект ДД.ММ ЧЧ-ММ.md, есть в недавних и идёт в ответ', async () => {
  const server: FakeAnthropic = await startFakeAnthropic();
  try {
    await app.close();
    await start({ apiBase: server.url });
    expect(await page.evaluate(() => window.api.saveApiKey('sk-e2e-fake-key-MARKER-0123456789'))).toEqual({ ok: true });
    await hotkey(HOTKEYS.tabNotes);
    await id('notes-paste').click();
    await expect(editor()).toBeFocused();
    await expect(notes()).toHaveAttribute('data-state', 'edit');
    const name = (await page.evaluate(() => window.api.notesState())).name ?? '';
    expect(name).toMatch(/^Конспект \d\d\.\d\d \d\d-\d\d\.md$/);
    await editor().fill('Я преподаю химию, 8 класс. ВСТАВКА-МЕТКА');
    const path = join(data, 'notes', name);
    await expect.poll(() => readFileSync(path, 'utf8')).toBe('Я преподаю химию, 8 класс. ВСТАВКА-МЕТКА');
    await expect(id('notes-save-state')).toHaveText(strings.notes.saved);
    expect((await page.evaluate(() => window.api.notesRecent())).map((r) => r.name)).toContain(name);

    server.queue({ chunks: ['Ответ'] });
    await id('question').fill('вопрос');
    await id('question').press('Enter');
    await expect.poll(() => server.requests.length).toBe(1);
    expect(JSON.stringify(server.requests[0]?.body)).toContain('ВСТАВКА-МЕТКА');
  } finally {
    await server.close();
  }
});

test('«Вставить текст» больше 1 МБ: та же ошибка too-large, текст в редакторе не теряется, на диск не ушёл', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await id('notes-paste').click();
  await expect(editor()).toBeVisible();
  const name = (await page.evaluate(() => window.api.notesState())).name ?? '';
  const big = 'я'.repeat(600 * 1024);
  await page.evaluate((text) => window.api.notesEdit(text), big);
  await expect(id('notes-save-error')).toHaveText(strings.notes.saveErrors['too-large']);
  expect((await page.evaluate(() => window.api.notesState())).text).toHaveLength(big.length);
  expect(readFileSync(join(data, 'notes', name), 'utf8')).toBe('');
});

test('хоткей вкладки показывает скрытое окно', async () => {
  await seam(app, (s) => s.toggle());
  expect(await seam(app, (s) => s.isVisible())).toBe(false);
  await hotkey(HOTKEYS.tabNotes);
  await expect.poll(() => seam(app, (s) => s.isVisible())).toBe(true);
});

test('открытие .md и .txt: Markdown рендерится, текст показывается как есть', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await openVia(file('lesson.md', '# Заголовок\n\n## Подзаголовок\n\n- один\n- два\n\n1. раз\n\n**жирный** и `код`\n\n```\nблок кода\n```\n'));
  await expect(notes()).toHaveAttribute('data-state', 'view');
  await expect(id('notes-name')).toHaveText('lesson.md');
  await expect(view().locator('h1')).toHaveText('Заголовок');
  await expect(view().locator('h2')).toHaveText('Подзаголовок');
  await expect(view().locator('ul li')).toHaveCount(2);
  await expect(view().locator('ol li')).toHaveCount(1);
  await expect(view().locator('strong')).toHaveText('жирный');
  await expect(view().locator('p code')).toHaveText('код');
  await expect(view().locator('pre code')).toContainText('блок кода');

  await openVia(file('plain.txt', '# не заголовок\n**не жирный** <b>тег</b>\n\n- пункт плана\n'));
  await expect(id('notes-name')).toHaveText('plain.txt');
  await expect(view().locator('h1')).toHaveCount(0);
  await expect(view().locator('strong')).toHaveCount(0);
  await expect(view().locator('b')).toHaveCount(0);
  await expect(view()).toContainText('# не заголовок');
  await expect(view()).toContainText('**не жирный** <b>тег</b>');
  await expect(view().locator('li')).toHaveText('пункт плана');
});

test('плохие файлы: понятное сообщение, текущий конспект цел; отмена диалога ничего не меняет', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await openVia(file('good.md', '# Хороший'));
  await expect(view().locator('h1')).toHaveText('Хороший');

  const cases: [string, string | Buffer, string][] = [
    ['big.md', 'x'.repeat(1024 * 1024 + 1), strings.notes.openErrors['too-large']],
    ['binary.txt', Buffer.from([0x50, 0x4b, 0x00, 0x03]), strings.notes.openErrors['not-text']],
    ['photo.png', 'нет', strings.notes.openErrors['bad-extension']],
  ];
  for (const [name, content, message] of cases) {
    await openVia(file(name, content));
    await expect(id('notes-error')).toHaveText(message);
    await expect(id('notes-name')).toHaveText('good.md');
    await expect(view().locator('h1')).toHaveText('Хороший');
  }

  const locked = file('locked.md', 'тайна');
  chmodSync(locked, 0o000);
  await openVia(locked);
  await expect(id('notes-error')).toHaveText(strings.notes.openErrors.unreadable);
  chmodSync(locked, 0o600);

  await pick(null);
  await id('notes-open').click();
  await expect(id('notes-error')).toHaveCount(0);
  await expect(id('notes-name')).toHaveText('good.md');
});

test('Markdown недоверенный: ссылки и картинки не загружаются, HTML не исполняется', async () => {
  const seen: string[] = [];
  page.on('request', (request) => {
    if (!request.url().startsWith('file:')) seen.push(request.url());
  });
  await hotkey(HOTKEYS.tabNotes);
  await openVia(file('evil.md', '[ссылка](https://example.com/a)\n\n![картинка](https://example.com/b.png)\n\n<img src="https://example.com/c.png" onerror="window.__evil=1">\n\n<script>window.__evil=1</script>\n'));
  await expect(view()).toContainText('ссылка');
  await expect(view().locator('a')).toHaveCount(0);
  await expect(view().locator('img')).toHaveCount(0);
  await expect(view().locator('script')).toHaveCount(0);
  await expect(view()).toContainText('картинка');
  await page.waitForTimeout(200);
  expect(seen).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __evil?: number }).__evil)).toBeUndefined();
});

test('редактор: моноширинный, автосохранение и «не сохранено», обратно к просмотру по Esc', async () => {
  await hotkey(HOTKEYS.tabNotes);
  const path = file('edit.md', '# Было\n');
  await openVia(path);
  await id('notes-edit').click();
  await expect(notes()).toHaveAttribute('data-state', 'edit');
  await expect(editor()).toBeFocused();
  await expect(editor()).toHaveValue('# Было\n');
  expect(await editor().evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/mono|Menlo|Consolas/i);

  await editor().fill('# Стало\n');
  await expect(notes()).toHaveAttribute('data-state', 'unsaved');
  await expect(id('notes-save-state')).toHaveText(strings.notes.unsaved);
  expect(readFileSync(path, 'utf8')).toBe('# Было\n');

  await expect(notes()).toHaveAttribute('data-state', 'edit');
  await expect(id('notes-save-state')).toHaveText(strings.notes.saved);
  expect(readFileSync(path, 'utf8')).toBe('# Стало\n');

  await editor().press('Escape');
  await expect(notes()).toHaveAttribute('data-state', 'view');
  await expect(view().locator('h1')).toHaveText('Стало');
});

test('внешнее изменение: без правок показывается новая версия; с правками ничего не затирается', async () => {
  await hotkey(HOTKEYS.tabNotes);
  const path = file('shared.md', '# Первая версия\n');
  await openVia(path);
  await expect(view().locator('h1')).toHaveText('Первая версия');

  writeFileSync(path, '# Вторая версия\n');
  await expect(view().locator('h1')).toHaveText('Вторая версия');
  await expect(id('notes-info')).toHaveText(strings.notes.reloaded);

  await id('notes-edit').click();
  await editor().fill('# Мои правки\n');
  await expect(notes()).toHaveAttribute('data-state', 'unsaved');
  writeFileSync(path, '# Третья версия\n');
  await expect(id('notes-conflict')).toContainText(strings.notes.conflict.changed);
  await page.waitForTimeout(1200);
  expect(readFileSync(path, 'utf8'), 'автосохранение не затёрло файл').toBe('# Третья версия\n');
  await expect(editor()).toHaveValue('# Мои правки\n');
  await expect(notes()).toHaveAttribute('data-state', 'unsaved');

  await id('conflict-disk').click();
  await expect(id('notes-conflict')).toHaveCount(0);
  await expect(editor()).toHaveValue('# Третья версия\n');
  await expect(notes()).toHaveAttribute('data-state', 'edit');

  await editor().fill('# Снова мои\n');
  writeFileSync(path, '# Четвёртая версия\n');
  await expect(id('notes-conflict')).toBeVisible();
  await id('conflict-mine').click();
  await expect(id('notes-conflict')).toHaveCount(0);
  expect(readFileSync(path, 'utf8')).toBe('# Снова мои\n');
});

test('файл не записывается: состояние «не сохранено» и причина на виду', async () => {
  await hotkey(HOTKEYS.tabNotes);
  const path = file('readonly.md', 'было');
  await openVia(path);
  chmodSync(path, 0o400);
  await id('notes-edit').click();
  await editor().fill('правка');
  await expect(id('notes-save-error')).toHaveText(strings.notes.saveErrors['write-failed']);
  await expect(notes()).toHaveAttribute('data-state', 'unsaved');
  await expect(editor()).toHaveValue('правка');
  chmodSync(path, 0o600);
});

test('прокрутка хоткеями: 120 px на «Конспекте», ответ при этом стоит; переход по заголовкам', async () => {
  await openPlan();
  expect(await scrollTop()).toBe(0);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(scrollTop).toBe(120);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(scrollTop).toBe(240);
  await hotkey(HOTKEYS.scrollUp);
  await expect.poll(scrollTop).toBe(120);

  const headingTop = (text: string) => view().locator('h1, h2', { hasText: text }).evaluate((el) => (el as HTMLElement).offsetTop);
  await hotkey(HOTKEYS.headingNext);
  await expect.poll(scrollTop).toBe(await headingTop('Второй раздел'));
  await hotkey(HOTKEYS.headingPrevious);
  await expect.poll(scrollTop).toBe(0);
  await hotkey(HOTKEYS.headingNext);
  await hotkey(HOTKEYS.headingNext);
  const maxScroll = await view().evaluate((el) => el.scrollHeight - el.clientHeight);
  await expect.poll(scrollTop).toBe(Math.min(maxScroll, await headingTop('Третий раздел')));

  // На «Подсказках» те же хоткеи конспект не двигают.
  await hotkey(HOTKEYS.headingPrevious);
  await expect.poll(scrollTop).toBeLessThan(maxScroll);
  const before = await scrollTop();
  await hotkey(HOTKEYS.tabHints);
  await hotkey(HOTKEYS.scrollDown);
  await hotkey(HOTKEYS.headingNext);
  await page.waitForTimeout(100);
  await hotkey(HOTKEYS.tabNotes);
  await expect(view()).toBeVisible();
  expect(await scrollTop(), 'положение то же после смены вкладки').toBe(before);
});

test('шрифт: A−/A+ в пределах 10–40 px, переживает перезапуск', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await openVia(file('font.md', 'текст'));
  const size = () => view().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(await size()).toBe(14);
  await id('font-larger').click();
  await expect.poll(size).toBe(16);
  for (let i = 0; i < 20 && (await id('font-larger').isEnabled()); i++) await id('font-larger').click();
  await expect.poll(size).toBe(40);
  await expect(id('font-larger')).toBeDisabled();
  for (let i = 0; i < 20 && (await id('font-smaller').isEnabled()); i++) await id('font-smaller').click();
  await expect.poll(size).toBe(10);
  await expect(id('font-smaller')).toBeDisabled();
  await id('font-larger').click();
  await expect.poll(size).toBe(12);
  await app.close();
  await start();
  await expect.poll(size).toBe(12);
});

test('недавние: до 10, свежий сверху; пропавший файл убирается с сообщением', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await id('notes-recent').click();
  await expect(id('recent-panel')).toContainText(strings.notes.recentEmpty);
  await page.keyboard.press('Escape');
  await expect(id('recent-panel')).toHaveCount(0);

  const paths = Array.from({ length: 12 }, (_, i) => file(`note-${i}.md`, `# Файл ${i}`));
  for (const [i, path] of paths.entries()) {
    await openVia(path);
    await expect(id('notes-name')).toHaveText(`note-${i}.md`);
  }
  await id('notes-recent').click();
  const items = id('recent-item');
  await expect(items).toHaveCount(10);
  await expect(items.first()).toContainText('note-11.md');
  await expect(items.first()).toBeFocused();

  await items.nth(1).click();
  await expect(id('recent-panel')).toHaveCount(0);
  await expect(id('notes-name')).toHaveText('note-10.md');

  unlinkSync(paths[9] as string);
  await id('notes-recent').click();
  await page.locator('[data-testid=recent-item]', { hasText: 'note-9.md' }).click();
  await expect(id('notes-error')).toHaveText(strings.notes.openErrors.missing);
  await expect(id('notes-name')).toHaveText('note-10.md');
  await id('notes-recent').click();
  await expect(id('recent-item')).toHaveCount(9);
  await expect(page.locator('[data-testid=recent-item]', { hasText: 'note-9.md' })).toHaveCount(0);
});

test('телесуфлёр: старт, стоп, скорость; останавливается в конце и при смене вкладки', async () => {
  await openPlan();
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStart);
  await id('teleprompter-toggle').click();
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStop);
  await expect.poll(scrollTop).toBeGreaterThan(5);

  const distance = async () => {
    const from = await scrollTop();
    await page.waitForTimeout(500);
    return (await scrollTop()) - from;
  };
  const speedTo = (value: number) => id('teleprompter-speed').evaluate((el, v) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, String(v));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  await speedTo(5);
  await expect(id('teleprompter-speed-value')).toHaveText(strings.notes.speedValue(5));
  const slow = await distance();
  await speedTo(120);
  const fast = await distance();
  expect(slow).toBeLessThan(10);
  expect(fast, 'при 120 px/с за 0,5 с заметно больше, чем при 5 px/с').toBeGreaterThan(slow * 3);

  await id('teleprompter-toggle').click();
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStart);
  const stopped = await scrollTop();
  await page.waitForTimeout(200);
  expect(await scrollTop()).toBe(stopped);

  await hotkey(HOTKEYS.teleprompter);
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStop);
  await hotkey(HOTKEYS.tabHints);
  await hotkey(HOTKEYS.tabNotes);
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStart);

  await view().evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await hotkey(HOTKEYS.teleprompter);
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStart);

  // Скорость помнится.
  await app.close();
  await start();
  await expect(id('teleprompter-speed-value')).toHaveText(strings.notes.speedValue(120));
});

test('отметки пунктов: щелчок и хоткей, сохраняются для файла, другой файл свои', async () => {
  const plan = await openPlan();
  const boxes = () => view().locator('input[type=checkbox]');
  await expect(boxes()).toHaveCount(3);
  await boxes().nth(1).check();
  await expect(view().locator('li').nth(1)).toHaveClass(/md-done/);
  await hotkey(HOTKEYS.markNext);
  await expect(boxes().nth(0)).toBeChecked();
  await expect.poll(() => seam(app, (s) => s.notesState().marks.length)).toBe(2);

  await openVia(file('other.md', '- пункт один\n'));
  await expect(view().locator('input[type=checkbox]')).not.toBeChecked();
  await openVia(plan);
  await expect(boxes().nth(0)).toBeChecked();

  await app.close();
  await start();
  await expect(id('notes-name')).toHaveText('plan.md');
  await expect(boxes().nth(0)).toBeChecked();
  await expect(boxes().nth(1)).toBeChecked();
  await expect(boxes().nth(2)).not.toBeChecked();
  await expect(view().locator('li').nth(0)).toHaveClass(/md-done/);
});

test('урок по плану без мыши: Tab и хоткеи от открытия файла до правки и возврата к подсказкам', async () => {
  // В тесте нет ни одного page.mouse и click: только клавиатура внутри окна и действия глобальных хоткеев.
  const path = file('plan.md', LONG_PLAN);
  await pick(path);
  await hotkey(HOTKEYS.tabNotes);
  await hotkey(HOTKEYS.focusInput);
  await expect(id('question')).toBeFocused();

  const tabTo = async (testId: string, key: 'Tab' | 'Shift+Tab' = 'Tab') => {
    for (let i = 0; i < 40; i++) {
      if ((await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))) === testId) return;
      await page.keyboard.press(key);
    }
    throw new Error(`Tab не дошёл до ${testId}`);
  };
  await tabTo('notes-open', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(view().locator('h1')).toHaveText('Первый раздел');

  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(scrollTop).toBe(120);
  await hotkey(HOTKEYS.headingNext);
  await expect.poll(scrollTop).toBeGreaterThan(120);
  await hotkey(HOTKEYS.markNext);
  await expect(view().locator('input[type=checkbox]').first()).toBeChecked();

  await hotkey(HOTKEYS.teleprompter);
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStop);
  await hotkey(HOTKEYS.teleprompter);
  await expect(id('teleprompter-toggle')).toHaveText(strings.notes.teleprompterStart);

  // Отметка и скорость доступны с клавиатуры.
  await tabTo('teleprompter-speed', 'Shift+Tab');
  const speed = await id('teleprompter-speed').inputValue();
  await page.keyboard.press('ArrowRight');
  await expect(id('teleprompter-speed')).not.toHaveValue(speed);
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-testid=notes-view]') !== null)).toBe(true);

  await hotkey(HOTKEYS.focusInput);
  await tabTo('notes-edit', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(editor()).toBeFocused();
  await page.keyboard.type('Правка без мыши. ');
  await expect(notes()).toHaveAttribute('data-state', 'unsaved');
  await page.keyboard.press('Escape');
  await expect(notes()).toHaveAttribute('data-state', 'view');
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('Правка без мыши. ');

  await tabTo('tab-hints', 'Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(id('answer')).toBeVisible();
  await expect(notes()).toBeHidden();
  await hotkey(HOTKEYS.tabNotes);
  await expect(notes()).toBeVisible();
});

/** Playwright считает страницу мёртвой навсегда после падения процесса: смотрим в новый интерфейс средствами самого Electron. */
const inWindow = <T,>(source: string) =>
  app.evaluate(({ BrowserWindow }, js) => BrowserWindow.getAllWindows()[0]?.webContents.executeJavaScript(js).catch(() => undefined), source) as Promise<T>;
const restarts = () => seam(app, (s) => s.lifecycle().filter((step) => step === 'renderer-restart').length);
const q = (testId: string) => `document.querySelector('[data-testid=${testId}]')`;

test('убитый процесс интерфейса: окно поднимается само, вкладка, конспект, отметки и положение на месте', async () => {
  await openPlan();
  await hotkey(HOTKEYS.markNext);
  await hotkey(HOTKEYS.scrollDown);
  await hotkey(HOTKEYS.scrollDown);
  await expect.poll(scrollTop).toBe(240);
  await expect.poll(() => seam(app, (s) => s.notesState().position.scrollTop)).toBe(240);

  await seam(app, (s) => s.crashRenderer());
  await expect.poll(restarts).toBe(1);
  await expect.poll(() => inWindow<string | undefined>(`${q('notes-view')}?.querySelector('h1')?.textContent`), { timeout: 15_000 }).toBe('Первый раздел');
  expect(await inWindow<boolean>(`${q('notes-tab')}.hidden`), 'вкладка та же').toBe(false);
  expect(await inWindow<string>(`${q('notes-name')}.textContent`)).toBe('plan.md');
  await expect.poll(() => inWindow<number>(`${q('notes-view')}.scrollTop`)).toBe(240);
  expect(await inWindow<boolean>(`${q('notes-view')}.querySelector('input[type=checkbox]').checked`)).toBe(true);
  expect(await seam(app, (s) => s.isVisible())).toBe(true);
  const lifecycle = await seam(app, (s) => s.lifecycle());
  expect(lifecycle.filter((step) => step === 'content-protection'), 'окно то же, защита не снималась').toHaveLength(1);
});

test('убитый процесс интерфейса в редакторе: правка, ещё не попавшая на диск, курсор и прокрутка на месте', async () => {
  const path = await openPlan();
  await id('notes-edit').click();
  const typed = `${LONG_PLAN}\nСвежая правка`;
  await editor().fill(typed);
  await editor().evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(5, 5));
  await editor().evaluate((el) => el.scrollTo({ top: 200 }));
  await expect.poll(() => seam(app, (s) => s.notesState().position.editorScrollTop)).toBe(200);
  // Сразу после правки следующая тоже не успевает на диск: падение приходит раньше автосохранения.
  await editor().fill(`${typed}!`);
  await editor().evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(5, 5));
  await expect.poll(() => seam(app, (s) => s.notesState().position.cursor), { intervals: [20] }).toBe(5);
  await seam(app, (s) => s.crashRenderer());
  expect(readFileSync(path, 'utf8'), 'на диск правка ещё не ушла').not.toContain('Свежая правка!');

  await expect.poll(restarts).toBe(1);
  await expect.poll(() => inWindow<string | undefined>(`${q('notes-editor')}?.value`), { timeout: 15_000 }).toBe(`${typed}!`);
  await expect.poll(() => inWindow<number>(`${q('notes-editor')}.scrollTop`)).toBe(200);
  expect(await inWindow<number>(`${q('notes-editor')}.selectionStart`)).toBe(5);
  expect(await inWindow<string>(`${q('notes-tab')}.dataset.state`)).toMatch(/^(unsaved|edit)$/);
  await expect.poll(() => readFileSync(path, 'utf8')).toContain('Свежая правка!');
  await expect.poll(() => inWindow<string>(`${q('notes-tab')}.dataset.state`)).toBe('edit');
});

test('после падения ответы чата тоже на месте', async () => {
  const server: FakeAnthropic = await startFakeAnthropic();
  try {
    await app.close();
    await start({ apiBase: server.url });
    expect(await page.evaluate(() => window.api.saveApiKey('sk-e2e-fake-key-MARKER-0123456789'))).toEqual({ ok: true });
    server.queue({ chunks: ['Ответ до падения'] });
    await id('question').fill('вопрос');
    await id('question').press('Enter');
    await expect(id('interview-reply')).toContainText('Ответ до падения');
    await seam(app, (s) => s.crashRenderer());
    await expect.poll(restarts).toBe(1);
    await expect.poll(() => inWindow<string | undefined>(`${q('interview-reply')}?.textContent`), { timeout: 15_000 }).toContain('Ответ до падения');
  } finally {
    await server.close();
  }
});

test('выход с несохранёнными правками: файл записан без ожидания паузы', async () => {
  await hotkey(HOTKEYS.tabNotes);
  const path = file('quit.md', 'было');
  await openVia(path);
  await id('notes-edit').click();
  await editor().fill('успел перед выходом');
  await app.close();
  expect(readFileSync(path, 'utf8')).toBe('успел перед выходом');
});

test('чат с вкладки «Конспект»: вопрос уходит и открывается ответ; самопроверка работает', async () => {
  const server: FakeAnthropic = await startFakeAnthropic();
  try {
    await app.close();
    await start({ apiBase: server.url });
    expect(await page.evaluate(() => window.api.saveApiKey('sk-e2e-fake-key-MARKER-0123456789'))).toEqual({ ok: true });
    await hotkey(HOTKEYS.tabNotes);
    await openVia(file('n.md', '# План'));
    await expect(id('question')).toBeVisible();
    server.queue({ chunks: ['Ответ на вопрос'] });
    await id('question').fill('вопрос');
    await id('question').press('Enter');
    await expect(id('answer')).toBeVisible();
    await expect(id('interview-reply')).toContainText('Ответ на вопрос');
    await hotkey(HOTKEYS.tabNotes);
    await expect(view().locator('h1')).toHaveText('План');

    await id('indicator').click();
    await expect(id('check-panel')).toBeVisible();
    await id('check-panel-close').click();
    await expect(id('check-panel')).toHaveCount(0);
  } finally {
    await server.close();
  }
});

test('320×240: на вкладке «Конспект» ничего не срезано', async () => {
  await hotkey(HOTKEYS.tabNotes);
  await openVia(file('n.md', LONG_PLAN));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ width: 320, height: 240 }));
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([320, 240]);
  for (const testId of ['tab-notes', 'tab-hints', 'indicator', 'font-smaller', 'font-larger', 'opacity', 'open-settings', 'close', 'notes-open', 'notes-recent', 'notes-edit', 'teleprompter-toggle', 'notes-view', 'question', 'ask']) {
    const box = await id(testId).boundingBox();
    expect(box, testId).not.toBeNull();
    expect(box?.x ?? -1, `${testId} слева`).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0), `${testId} справа`).toBeLessThanOrEqual(320);
    expect((box?.y ?? 0) + (box?.height ?? 0), `${testId} снизу`).toBeLessThanOrEqual(240);
  }
  expect((await view().boundingBox())?.height, 'конспект можно читать').toBeGreaterThanOrEqual(50);
  // Панели внутри окна начинаются на 36 px: кнопки верхнего ряда обязаны уместиться выше.
  expect(((await id('close').boundingBox())?.y ?? 99) + ((await id('close').boundingBox())?.height ?? 0), 'верхний ряд не переносится').toBeLessThanOrEqual(36);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
