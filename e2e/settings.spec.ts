import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { strings } from '../src/renderer/strings';
import { HOTKEYS } from '../src/shared/hotkeys';
import { SETTINGS_SCHEMA_VERSION } from '../src/main/settings-migrations';
import { WELCOME_VERSION } from '../src/main/window-geometry';
import { startFakeAnthropic, type FakeAnthropic } from './fake-anthropic';
import { startFakeDeepgram } from './fake-deepgram';
import { freshDataDir, launch, removeDataDir, ROOT, seam, settled } from './helpers';

// Только тестовые серверы и подставные источники: настоящих запросов, нажатий, микрофона и снимков экрана нет.
const API_KEY = 'sk-e2e-fake-key-MARKER-0123456789';
const STT_KEY = 'dg-e2e-fake-key-MARKER-0123456789';
const FAKE_MIC = ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${join(ROOT, 'e2e/fixtures/speech-ru-16k.wav')}`, '--no-sandbox'];
const CYRILLIC = /[А-Яа-яЁё]/;

let data: string;
let app: ElectronApplication;
let page: Page;
let scratch: string;
const extraClose: (() => Promise<void>)[] = [];

const id = (name: string, on: Page = page) => on.locator(`[data-testid=${name}]`);
type Seam = import('../src/main/test-seam').TestSeam;
const call = <T>(fn: (s: Seam) => T | Promise<T>) => seam(app, fn);
/** Вызов шва с аргументом: функция сериализуется, замыкания недоступны, значение едет отдельно. */
const callWith = <T>(arg: string | null, fn: (s: Seam, a: string | null) => T | Promise<T>): Promise<T> =>
  app.evaluate(
    (_e, payload: { source: string; arg: string | null }) => {
      const run = new Function('s', 'a', `return (${payload.source})(s, a)`);
      return run((globalThis as unknown as { __lpTest: Seam }).__lpTest, payload.arg);
    },
    { source: fn.toString(), arg },
  ) as Promise<T>;

async function open(config?: Record<string, unknown>, options: Parameters<typeof launch>[1] = {}): Promise<void> {
  data = freshDataDir(config);
  ({ app, page } = await launch(data, options));
  await settled(app);
}

async function openSettings(): Promise<Page> {
  const [settings] = await Promise.all([app.waitForEvent('window'), id('open-settings').click()]);
  await id('settings', settings).waitFor();
  return settings;
}

test.beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'lp-e2e-out-'));
});
test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  for (const close of extraClose.splice(0)) await close();
  if (data) removeDataDir(data);
  rmSync(scratch, { recursive: true, force: true });
});

const hotkeyNames = () => call((s) => s.hotkeyNames());
const failures = () => page.evaluate(async () => (await window.api.getWindowState()).hotkeyFailures);

test('настройки: пять разделов по §5.3, переход по разделам, без системных списков и подсказок', async () => {
  await open();
  const settings = await openSettings();
  for (const name of ['ai', 'speech', 'hotkeys', 'view', 'data']) {
    await expect(id(`section-${name}`, settings), name).toBeVisible();
    await expect(id(`nav-${name}`, settings), name).toBeVisible();
  }
  await expect(id('section-ai', settings)).toHaveText('Ответы');
  await expect(id('section-hotkeys', settings)).toHaveText('Горячие клавиши');
  const top = (section: string) => settings.evaluate((name) => document.getElementById(name)!.getBoundingClientRect().top, `section-${section}`);
  const viewport = await settings.evaluate(() => innerHeight);
  expect(await top('data'), 'раздел «Данные» внизу, не виден').toBeGreaterThan(viewport);
  await id('nav-data', settings).click();
  await expect.poll(() => top('data')).toBeLessThan(viewport);
  await id('nav-ai', settings).click();
  await expect.poll(() => settings.evaluate(() => document.getElementById('section-ai')!.getBoundingClientRect().top)).toBeLessThan(120);
  expect(await settings.locator('select').count()).toBe(0);
  expect(await settings.locator('[title]').count()).toBe(0);
});

test.describe('хоткеи', () => {
  test('переназначение: новая комбинация действует, старая освобождена, после перезапуска на месте', async () => {
    await open();
    const settings = await openSettings();
    await id('hotkey-change-toggle', settings).click();
    await expect(id('hotkey-combo-toggle', settings)).toHaveText(strings.settings.hotkeyListening);
    await settings.keyboard.press('Meta+Shift+KeyG');
    await expect(id('hotkey-combo-toggle', settings)).toHaveText('Cmd+Shift+G');
    await expect(id('hotkeys-saved', settings)).toBeVisible();
    const names = await hotkeyNames();
    expect(names).toContain('CommandOrControl+Shift+G');
    expect(names).not.toContain(HOTKEYS.toggle);
    // Новая комбинация делает то же, что делало нажатие старой.
    await call((s) => s.hotkey('CommandOrControl+Shift+G'));
    expect(await call((s) => s.isVisible())).toBe(false);
    await call((s) => s.hotkey('CommandOrControl+Shift+G'));
    expect(await call((s) => s.isVisible())).toBe(true);
    // Подсказки в окне называют новую комбинацию.
    await expect(page.locator('[data-testid=hint-bar]')).toContainText('Cmd+Shift+G');
    await app.close();
    ({ app, page } = await launch(data));
    await settled(app);
    expect(await hotkeyNames()).toContain('CommandOrControl+Shift+G');
    expect(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8')).hotkeys).toEqual({ toggle: 'CommandOrControl+Shift+G' });
  });

  test('повтор: назначить занятую нашей же комбинацией нельзя, сказано, с каким действием конфликт, ничего не сохранено', async () => {
    await open();
    const settings = await openSettings();
    await id('hotkey-change-toggle', settings).click();
    await settings.keyboard.press(`Meta+Shift+KeyT`);
    await expect(id('hotkeys-error', settings)).toContainText(strings.settings.hotkeyNames.clickThrough);
    await expect(id('hotkey-combo-toggle', settings)).toHaveText('Cmd+Shift+H');
    expect(await hotkeyNames()).toContain(HOTKEYS.toggle);
  });

  test('занято другой программой: при сохранении предупреждение, комбинация сохранена, в окне та же весть', async () => {
    await open();
    expect(await call((s) => s.occupyAccelerator('CommandOrControl+Shift+F'))).toBe(true);
    const settings = await openSettings();
    await id('hotkey-change-scrollUp', settings).click();
    await settings.keyboard.press('Meta+Shift+KeyF');
    await expect(id('hotkeys-busy', settings)).toContainText(strings.settings.hotkeyNames.scrollUp);
    await expect(id('hotkey-combo-scrollUp', settings)).toHaveText('Cmd+Shift+F');
    expect(await failures()).toEqual(['CommandOrControl+Shift+F']);
    await expect(page.locator('[data-testid=hotkey-warning]')).toBeVisible();
    // Остальные действия работают.
    expect(await hotkeyNames()).toContain(HOTKEYS.toggle);
    await call((s) => s.releaseAccelerator('CommandOrControl+Shift+F'));
    await id('hotkeys-reset-all', settings).click();
    await expect(id('hotkeys-saved', settings)).toBeVisible();
    expect(await failures()).toEqual([]);
    expect(await hotkeyNames()).toContain(HOTKEYS.scrollUp);
  });

  test('стрелки отключаются разом и возвращаются; Cmd+Shift+стрелки перестают занимать систему', async () => {
    await open();
    const settings = await openSettings();
    const arrows = [HOTKEYS.scrollUp, HOTKEYS.scrollDown];
    for (const arrow of arrows) expect(await hotkeyNames()).toContain(arrow);
    await id('arrow-hotkeys', settings).click();
    await expect.poll(hotkeyNames).not.toContain(HOTKEYS.scrollUp);
    const off = await hotkeyNames();
    for (const arrow of arrows) expect(off).not.toContain(arrow);
    expect(off).toContain(HOTKEYS.toggle);
    expect(off).toContain(HOTKEYS.askText);
    await expect(id('hotkey-change-scrollUp', settings)).toBeDisabled();
    expect((await page.evaluate(() => window.api.getSettings())).arrowHotkeys).toBe(false);
    await id('arrow-hotkeys', settings).click();
    await expect.poll(hotkeyNames).toContain(HOTKEYS.scrollUp);
  });

  test('ввод: одни модификаторы и клавиша без Cmd/Alt не принимаются; Esc отменяет ввод и не закрывает настройки', async () => {
    await open();
    const settings = await openSettings();
    await id('hotkey-change-focusInput', settings).click();
    await settings.keyboard.press('Shift+KeyG');
    await expect(id('hotkeys-error', settings)).toContainText(strings.settings.hotkeyErrors.invalid);
    expect(await hotkeyNames()).toContain(HOTKEYS.focusInput);
    await settings.keyboard.press('Escape');
    await expect(id('hotkey-combo-focusInput', settings)).toHaveText('Cmd+Shift+K');
    expect(await call((s) => s.isSettingsOpen())).toBe(true);
  });

  test('действие можно отключить: комбинации у него нет, остальные на месте', async () => {
    await open();
    const settings = await openSettings();
    await id('hotkey-off-teleprompter', settings).click();
    await expect(id('hotkey-combo-teleprompter', settings)).toHaveText(strings.settings.hotkeyOff);
    await expect.poll(hotkeyNames).not.toContain(HOTKEYS.teleprompter);
    expect(await hotkeyNames()).toContain(HOTKEYS.markNext);
  });
});

test('вид: тема и язык меняются сразу в обоих окнах, без перезапуска; английский целиком без русских букв', async () => {
  await open();
  const settings = await openSettings();
  await id('theme-light', settings).click();
  await expect.poll(() => settings.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  await id('theme-dark', settings).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');

  await id('language-en', settings).click();
  await expect(id('section-ai', settings)).toHaveText('Answers');
  await expect(id('section-hotkeys', settings)).toHaveText('Hotkeys');
  await expect(id('export-lesson')).toHaveText('Export');
  await expect(id('tab-notes')).toHaveText('Notes / about me');
  expect((await page.evaluate(() => window.api.getSettings())).language).toBe('en');
  // Окно предупреждения и панель проверки тоже по-английски.
  await id('indicator').click();
  await id('check-panel').waitFor();
  for (const [name, view] of [['настройки', settings], ['основное окно', page]] as const) {
    // Без текстовых полей: в них лежит системный промпт модели, он остаётся на языке, на котором его пишут.
    const text = await view.evaluate(() => {
      const copy = document.body.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('textarea, input, style, script').forEach((node) => node.remove());
      return copy.textContent ?? '';
    });
    const rest = text.replace('Русский', '');
    const at = rest.search(CYRILLIC);
    expect(at === -1 ? '' : rest.slice(Math.max(0, at - 30), at + 30), name).toBe('');
  }
  await id('language-ru', settings).click();
  await expect(id('section-ai', settings)).toHaveText('Ответы');
  await expect(id('export-lesson')).toHaveText('Экспорт');
});

test('язык переживает перезапуск, а меню значка говорит на выбранном языке', async () => {
  await open({ welcomeVersion: WELCOME_VERSION, language: 'en' });
  await expect(id('export-lesson')).toHaveText('Export');
  expect((await call((s) => s.trayMenu())).map((i) => i.label)).toEqual(expect.arrayContaining(['Hide window', 'Check invisibility', 'Quit']));
});

test('меню значка отражает видимость окна, даже когда его скрыли мимо наших кнопок', async () => {
  await open();
  const labels = async () => (await call((s) => s.trayMenu())).map((i) => i.label);
  expect(await labels()).toContain(strings.tray.hide);
  await call((s) => s.hideWindowDirectly());
  await expect.poll(labels).toContain(strings.tray.show);
  expect(await labels()).not.toContain(strings.tray.hide);
  await call((s) => s.showWindowDirectly());
  await expect.poll(labels).toContain(strings.tray.hide);
  expect(await labels()).not.toContain(strings.tray.show);
  // Через наш хоткей — то же.
  await call((s) => s.hotkey('CommandOrControl+Shift+H'));
  await expect.poll(labels).toContain(strings.tray.show);
});

test.describe('мастер первого запуска', () => {
  test('четыре шага: откуда брать ответы, разрешения, проверка звука, проверка невидимости; запоминает шаг, завершается', async () => {
    await open({});
    // Предупреждение версии 5 говорит про выбранный источник: у новой установки это подписка ChatGPT.
    await expect(id('welcome-cloud')).toHaveText(strings.welcome.cloudChatgpt);
    await id('welcome-ok').click();
    await expect(id('wizard')).toBeVisible();
    await expect(id('wizard-step')).toContainText(`1 из 4: ${strings.wizard.steps[0]}`);
    // Три варианта, ChatGPT первым и выбран; вход — прямо в мастере.
    expect(await page.locator('[data-testid^="wizard-source-"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')))).toEqual(['wizard-source-chatgpt', 'wizard-source-anthropic', 'wizard-source-openai']);
    await expect(id('wizard-source-chatgpt')).toBeChecked();
    await expect(id('wizard-chatgpt-sign-in')).toBeVisible();
    await id('wizard-source-anthropic').check();
    await expect(id('wizard-key-answer')).toContainText(strings.wizard.keyNo);
    await page.evaluate((key) => window.api.saveApiKey(key), API_KEY);
    await expect(id('wizard-key-answer')).toContainText(strings.wizard.keyOk);
    await id('wizard-next').click();

    await call((s) => s.setAudioPermissions({ microphone: 'not-determined', screen: 'denied' }));
    await id('perm-recheck').click();
    await expect(id('perm-mic')).toContainText(strings.wizard.permStatus['not-determined']!);
    await expect(id('perm-screen')).toContainText(strings.wizard.permStatus.denied!);
    await id('perm-ask').click();
    await expect.poll(() => call((s) => s.audioAskCount())).toBe(1);
    await id('wizard-next').click();

    // Звук: подставной системный источник, микрофон не допущен. Проверяется сигнал, а не распознавание.
    await call((s) => s.setAudioPermissions({ microphone: 'denied', screen: 'granted' }));
    await call((s) => s.setSystemAudioFile('speech-ru-16k.wav'));
    await call((s) => s.setAudioVad('pass'));
    // Новому пользователю по умолчанию локальный движок: предупреждения про облако нет, у облачных оно проверяется ниже.
    await expect(id('wizard-sound-cloud')).toHaveCount(0);
    await id('wizard-sound-test-run').click();
    await expect(id('wizard-sound-student')).toHaveAttribute('data-heard', 'true', { timeout: 10_000 });
    await expect(id('wizard-sound-student')).toContainText(strings.audio.source.student);
    await expect(id('wizard-sound-teacher')).toHaveAttribute('data-heard', 'false');
    await expect(id('wizard-sound-teacher')).toContainText('микрофону');
    expect((await page.evaluate(() => window.api.audioState())).phase).toBe('off');
    await id('wizard-next').click();

    // Невидимость: подставной кадр, настоящий экран не снимается. Вердикт честный: проверить не удалось.
    await id('wizard-check-run').click();
    await expect(id('wizard-check-result')).toHaveAttribute('data-status', 'unverified');
    await expect(id('wizard-instruction')).toContainText('своей программе созвона');
    await expect(id('wizard-final')).toHaveText(strings.wizard.finalHint);
    await id('wizard-finish').click();
    await expect(id('wizard')).toHaveCount(0);
    expect((await page.evaluate(() => window.api.getSettings())).wizardStatus).toBe('done');
  });

  test('можно пропустить и вернуться из «Данных» на тот же шаг; Esc тоже пропускает', async () => {
    await open({});
    await id('welcome-ok').click();
    await id('wizard-next').click();
    await expect(id('wizard-step')).toContainText('2 из 4');
    await id('wizard-skip').click();
    await expect(id('wizard')).toHaveCount(0);
    let current = await page.evaluate(() => window.api.getSettings());
    expect(current).toMatchObject({ wizardStatus: 'skipped', wizardStep: 1 });

    const settings = await openSettings();
    await id('open-wizard', settings).click();
    await expect(id('wizard')).toBeVisible();
    await expect(id('wizard-step')).toContainText('2 из 4');
    await expect.poll(() => call((s) => s.isSettingsOpen())).toBe(false);
    await id('wizard-back').click();
    await expect(id('wizard-step')).toContainText('1 из 4');
    await page.keyboard.press('Escape');
    await expect(id('wizard')).toHaveCount(0);
    current = await page.evaluate(() => window.api.getSettings());
    expect(current.wizardStatus).toBe('skipped');
  });

  test('при перезапуске пропущенный мастер сам не возвращается', async () => {
    await open({});
    await id('welcome-ok').click();
    await id('wizard-skip').click();
    await app.close();
    ({ app, page } = await launch(data));
    await settled(app);
    await expect(id('welcome')).toHaveCount(0);
    await expect(id('wizard')).toHaveCount(0);
  });
});

test('миграция: старый файл настроек читается, версия схемы проставляется, чужие поля целы', async () => {
  data = freshDataDir({ welcomeShown: true, opacity: 70, fontSize: 18, model: 'claude-sonnet-5-5', hotkeys: { toggle: 'cmd+alt+h', askText: 'Shift+K' } });
  ({ app, page } = await launch(data));
  await settled(app);
  const current = await page.evaluate(() => window.api.getSettings());
  expect(current).toMatchObject({ fontSize: 18, model: 'claude-sonnet-5-5', wizardStatus: 'skipped', welcomeShown: false });
  expect(current.hotkeys.toggle).toBe('Command+Alt+H');
  expect(current.hotkeys.askText).toBe(HOTKEYS.askText);
  expect((await page.evaluate(() => window.api.getWindowState())).opacity).toBe(70);
  await app.close();
  const saved = JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
  expect(saved.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
  expect('welcomeShown' in saved).toBe(false);
  expect(saved.welcomeVersion).toBe(1);
});

const OLD_V3 = {
  schemaVersion: 3,
  welcomeVersion: WELCOME_VERSION,
  wizardStatus: 'skipped',
  systemPrompt: 'Отвечай коротко.',
  profiles: [
    { id: 'default', name: 'Общий', vocabulary: ['дробь'] },
    { id: 'p1', name: 'Химия', prompt: 'Формулы словами.', vocabulary: ['моль', 'Дробь'] },
  ],
  activeProfileId: 'p1',
  autoHint: true,
  replicaCount: 8,
  interview: { length: 'long', withScreen: true, autoAnswer: true, context: 'Собеседование в DERUFA', candidate: { name: 'Иван', skills: 'Go, SQL', experience: [{ company: 'DERUFA', role: 'Тимлид' }] } },
  hotkeys: { previous: 'CommandOrControl+Shift+F', toggle: 'CommandOrControl+Alt+H' },
};

test('миграция 3→4: предметы склеены в «Как отвечать» и словарь, профиль — открытый конспект «Обо мне», он идёт в ответ; второй запуск файл не повторяет', async () => {
  const anthropic = await startFakeAnthropic();
  extraClose.push(() => anthropic.close());
  await open({ ...OLD_V3, mode: 'interview' }, { apiBase: anthropic.url });
  const current = await page.evaluate(() => window.api.getSettings());
  expect(current.answerInstructions).toBe('— из предмета «Общий» —\nОтвечай коротко.\n\n— из предмета «Химия» —\nФормулы словами.');
  expect(current.vocabulary).toBe('дробь\nмоль');
  expect(current).toMatchObject({ withScreen: true, interview: { length: 'long', endPauseMs: 900 }, hotkeyOverrides: { toggle: 'CommandOrControl+Alt+H' } });
  for (const gone of ['profiles', 'activeProfileId', 'systemPrompt', 'mode', 'autoHint']) expect(current, gone).not.toHaveProperty(gone);

  const aboutMe = join(data, 'notes', 'Обо мне.md');
  expect(readFileSync(aboutMe, 'utf8')).toBe('# Обо мне\n\nИмя: Иван\n\n## Опыт работы\n\n### DERUFA\n\nДолжность: Тимлид\n\n## Навыки\n\nGo, SQL\n\n## Контекст встречи\n\nСобеседование в DERUFA\n');
  expect((await page.evaluate(() => window.api.notesState())).name).toBe('Обо мне.md');
  await expect(id('startup-notice')).toHaveCount(0);

  const settings = await openSettings();
  await expect(id('answer-instructions', settings)).toHaveValue(current.answerInstructions);
  await expect(id('vocabulary', settings)).toHaveValue('дробь\nмоль');
  await expect(settings.locator('[data-testid^=profile-]')).toHaveCount(0);
  await expect(id('settings-screen', settings)).toBeChecked();
  await expect(id('length-long', settings)).toBeChecked();
  await page.evaluate(() => window.api.closeSettings());

  // Ответ на подставном сервере: текст профиля — в блоке конспекта, «Как отвечать» — в system.
  expect(await page.evaluate((key) => window.api.saveApiKey(key), API_KEY)).toEqual({ ok: true });
  anthropic.queue({ chunks: ['Я Иван, пишу на Go.'] });
  await page.evaluate(() => window.api.interviewGenerate({ question: 'Расскажите о себе' }));
  await expect.poll(() => anthropic.requests.length).toBe(1);
  const body = JSON.stringify(anthropic.requests[0]?.body);
  expect(body).toMatch(/<notes>\\n# Обо мне[^]*Go, SQL[^]*<\/notes>/);
  expect(body).toContain('<user_instructions>\\n— из предмета «Общий» —');

  await app.close();
  ({ app, page } = await launch(data, { apiBase: anthropic.url }));
  await settled(app);
  expect(readdirSync(join(data, 'notes'))).toEqual(['Обо мне.md']);
  expect(JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'))).not.toHaveProperty('profileNoteText');
  expect((await page.evaluate(() => window.api.notesState())).name).toBe('Обо мне.md');
});

test('миграция 3→4 из урока с открытым конспектом: «Обо мне» в недавних, открытый не меняется, одно уведомление; занятое имя — «Обо мне (2)»', async () => {
  const plan = join(realpathSync(scratch), 'plan.md');
  writeFileSync(plan, '# План\n');
  data = freshDataDir({ ...OLD_V3, mode: 'lesson', lastNotePath: plan, recentNotes: [plan] });
  mkdirSync(join(data, 'notes'));
  writeFileSync(join(data, 'notes', 'Обо мне.md'), 'чужое');
  ({ app, page } = await launch(data));
  await settled(app);
  expect((await page.evaluate(() => window.api.notesState())).name).toBe('plan.md');
  const recent = await page.evaluate(() => window.api.notesRecent());
  expect(recent.map((r) => r.name)).toEqual(['Обо мне (2).md', 'plan.md']);
  expect(readFileSync(join(data, 'notes', 'Обо мне.md'), 'utf8')).toBe('чужое');
  await expect(id('startup-notice')).toHaveAttribute('data-notice', 'profile-note');
  await expect(id('startup-notice')).toContainText(strings.startupNotice['profile-note']);
  expect(await page.evaluate(() => window.api.takeStartupNotice())).toBeNull();
});

test('повреждённый ключ не показывается как сохранённый: в настройках сказано, что его нужно вписать заново', async () => {
  data = freshDataDir();
  writeFileSync(join(data, 'api-key.enc'), Buffer.from('это не зашифрованный ключ'));
  writeFileSync(join(data, 'deepgram-key.enc'), Buffer.from('мусор'));
  ({ app, page } = await launch(data));
  await settled(app);
  const current = await page.evaluate(() => window.api.getSettings());
  expect(current.hasApiKey).toBe(false);
  expect(current.damagedKeys).toMatchObject({ anthropic: true, deepgram: true, openai: false });
  const settings = await openSettings();
  await expect(id('key-state', settings)).toHaveText(strings.settings.keyMissing);
  await expect(id('key-damaged', settings)).toBeVisible();
  await expect(id('stt-key-state', settings)).toHaveText(strings.settings.keyMissing);
  await expect(id('stt-key-damaged', settings)).toBeVisible();
  // Вписанный заново ключ чинит: файл заменён, предупреждение уходит.
  await id('api-key', settings).fill(API_KEY);
  await id('save-key', settings).click();
  await expect(id('key-state', settings)).toHaveText(strings.settings.keySaved);
  await expect(id('key-damaged', settings)).toHaveCount(0);
});

test('«Речь»: кнопка теста показывает, есть ли сигнал, и не оставляет запись включённой', async () => {
  await open({ welcomeVersion: WELCOME_VERSION, sttProvider: 'deepgram' });
  await call((s) => s.setAudioPermissions({ microphone: 'denied', screen: 'granted' }));
  await call((s) => s.setSystemAudioFile('speech-en-16k.wav'));
  await call((s) => s.setAudioVad('pass'));
  const settings = await openSettings();
  await expect(id('settings-sound-cloud', settings)).toContainText('уйдёт в облачный сервис распознавания');
  await id('settings-sound-test-run', settings).click();
  await expect(id('settings-sound-test-run', settings)).toBeDisabled();
  await expect(id('settings-sound-student', settings)).toHaveAttribute('data-heard', 'true', { timeout: 10_000 });
  await expect(id('settings-sound-teacher', settings)).toContainText(strings.audio.errors.micDenied.darwin);
  expect((await page.evaluate(() => window.api.audioState())).phase).toBe('off');
  expect(await call((s) => s.audioRecorded('student').frames)).toBeGreaterThan(50);
});

async function startLesson(): Promise<{ anthropic: FakeAnthropic }> {
  const anthropic = await startFakeAnthropic();
  const deepgram = await startFakeDeepgram();
  extraClose.push(() => anthropic.close(), () => deepgram.close());
  await open(undefined, { apiBase: anthropic.url, sttBase: deepgram.url, args: FAKE_MIC });
  await call((s) => s.setAudioPermissions({ microphone: 'granted', screen: 'denied' }));
  await call((s) => s.setAudioVad('pass'));
  expect(await page.evaluate((key) => window.api.saveApiKey(key), API_KEY)).toEqual({ ok: true });
  await page.evaluate(() => window.api.setSettings({ sttProvider: 'deepgram' }));
  await page.evaluate((key) => window.api.saveSttKey('deepgram', key), STT_KEY);
  await page.evaluate(() => window.api.setSettings({ systemAudio: false }));
  return { anthropic };
}

const inject = (speaker: 'teacher' | 'student', text: string, eventId: string) =>
  app.evaluate((_e, e) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ ...e, ts: Date.now() }), { id: eventId, speaker, text });

test('урок целиком: запуск, конспект, сеанс, реплика собеседника, ответ на тестовом API, экспорт в файл', async () => {
  const { anthropic } = await startLesson();
  anthropic.queue({ chunks: ['Умножить ', 'на обратную дробь.'] });
  const notes = join(scratch, 'fractions.md');
  writeFileSync(notes, '# Дроби\n\nДеление дробей: умножить на обратную.\n');
  await callWith(notes, (s, path) => s.setNotesPick(path));
  await page.evaluate(() => window.api.notesPickFile());
  await expect(id('notes-view')).toContainText('Деление дробей');

  await id('session-start').click();
  await expect(id('session-strip')).toBeVisible();
  await inject('teacher', 'Сегодня делим дроби.', 'e1');
  await inject('student', 'Как делить дроби?', 'e2');
  await id('ask').click();
  await expect(id('interview-reply')).toContainText('Умножить на обратную дробь.');
  expect(JSON.stringify(anthropic.requests[0]?.body)).toContain('Деление дробей');
  await page.evaluate(() => window.api.sessionStop());
  await expect(id('session-strip')).toHaveCount(0);

  const out = join(scratch, 'export');
  await page.evaluate((dir) => window.api.setSettings({ exportDir: dir }), out);
  await id('tab-hints').click();
  await id('export-lesson').click();
  await expect(id('status')).toContainText('lesson-');
  const files = readdirSync(out);
  expect(files).toHaveLength(1);
  const text = readFileSync(join(out, files[0]!), 'utf8');
  expect(text).toMatch(/- \*\*\[\d\d:\d\d:\d\d\] Я:\*\* Сегодня делим дроби\./);
  expect(text).toMatch(/- \*\*\[\d\d:\d\d:\d\d\] Собеседник:\*\* Как делить дроби\?/);
  expect(text).toMatch(/### \[\d\d:\d\d:\d\d\] Ответ\n/);
  expect(text).toContain('> Как делить дроби?');
  expect(text).toContain('Умножить на обратную дробь.');
  expect(text).toContain('Конспект: fractions.md');
});

test('экспорт: ошибка записи не теряет урок; папка выбирается диалогом (подставным), после исправления тот же урок сохраняется', async () => {
  await startLesson();
  await inject('teacher', 'Раз два три.', 'a1');
  const blocker = join(scratch, 'plain-file');
  writeFileSync(blocker, 'x');
  await page.evaluate((dir) => window.api.setSettings({ exportDir: dir }), join(blocker, 'nested'));
  await id('export-lesson').click();
  await expect(id('status')).toContainText(strings.exportFailed['write-failed']);
  expect(readdirSync(scratch)).toEqual(['plain-file']);

  const settings = await openSettings();
  await id('nav-data', settings).click();
  await expect(id('export-dir', settings)).toContainText('plain-file');
  const good = join(scratch, 'good');
  mkdirSync(good);
  await callWith(good, (s, path) => s.setExportPick(path));
  await id('export-dir-pick', settings).click();
  await expect(id('export-dir', settings)).toHaveText(good);
  await id('export-now', settings).click();
  await expect(id('export-result', settings)).toHaveAttribute('data-ok', 'true');
  const [name] = readdirSync(good);
  expect(readFileSync(join(good, name!), 'utf8')).toContain('Раз два три.');
  // Отмена диалога ничего не меняет.
  await call((s) => s.setExportPick(null));
  await id('export-dir-pick', settings).click();
  await expect(id('export-dir', settings)).toHaveText(good);
  await id('export-dir-reset', settings).click();
  await expect(id('export-dir-reset', settings)).toHaveCount(0);
});

test('экспорт хранит весь урок, а не только последние 30 минут', async () => {
  await startLesson();
  const old = Date.now() - 50 * 60_000;
  await app.evaluate((_e, ts) => (globalThis as never as { __lpTest: { injectFinal(x: unknown): void } }).__lpTest.injectFinal({ id: 'old', speaker: 'teacher', text: 'Давняя реплика.', ts }), old);
  await inject('student', 'Свежая реплика.', 'new');
  const out = join(scratch, 'whole');
  await page.evaluate((dir) => window.api.setSettings({ exportDir: dir }), out);
  const result = await page.evaluate(() => window.api.exportLesson());
  expect(result).toMatchObject({ ok: true, replicas: 2 });
  const text = readFileSync(join(out, readdirSync(out)[0]!), 'utf8');
  expect(text).toContain('Давняя реплика.');
  expect(text.indexOf('Давняя реплика.')).toBeLessThan(text.indexOf('Свежая реплика.'));
});

test('«Данные»: очистка истории стирает расшифровку, ответы и накопленное для экспорта; с подтверждением', async () => {
  const { anthropic } = await startLesson();
  anthropic.queue({ chunks: ['Ответ.'] });
  await inject('student', 'Что такое дробь?', 'q1');
  await page.evaluate(() => window.api.interviewGenerate({ question: 'Свой вопрос' }));
  await expect(id('interview-reply')).toContainText('Ответ.');
  const settings = await openSettings();
  await id('nav-data', settings).click();
  await id('clear-history', settings).click();
  await id('clear-history-cancel', settings).click();
  expect(await call((s) => s.transcript().length)).toBe(1);
  await expect(id('transcript-line')).toHaveCount(1);
  await id('clear-history', settings).click();
  await id('clear-history-confirm', settings).click();
  await expect(id('history-cleared', settings)).toBeVisible();
  expect(await call((s) => s.transcript().length)).toBe(0);
  expect(await call((s) => s.interviewState().answer)).toBeNull();
  // Данные прошлого собеседника не должны оставаться и на экране: лента и ответ в оверлее пусты.
  await expect(id('transcript-line')).toHaveCount(0);
  await expect(id('interview-reply')).toHaveText(strings.interview.replyEmpty);
  await id('export-now', settings).click();
  await expect(id('export-result', settings)).toHaveAttribute('data-ok', 'false');
  await expect(id('export-result', settings)).toContainText(strings.settings.exportErrors.empty);
  expect(existsSync(join(scratch, 'export'))).toBe(false);
});

test('без мыши: экспорт достижим Tab и срабатывает Enter, мастер проходится Enter от первого шага до «Готово»', async () => {
  await startLesson();
  await inject('teacher', 'Реплика для файла.', 'k1');
  const out = join(scratch, 'keys');
  await page.evaluate((dir) => window.api.setSettings({ exportDir: dir, wizardStatus: null }), out);
  // Мастер ждёт своей очереди после предупреждения; настроенный пользователь его уже прошёл.
  await expect(id('wizard')).toBeVisible();
  for (let step = 0; step < 3; step++) {
    await expect(id('wizard-next')).toBeFocused();
    await page.keyboard.press('Enter');
  }
  await expect(id('wizard-finish')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(id('wizard')).toHaveCount(0);
  await expect(id('question')).toBeFocused();

  // Tab до кнопки «Экспорт».
  let reached = false;
  for (let press = 0; press < 40 && !reached; press++) {
    await page.keyboard.press('Tab');
    reached = (await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))) === 'export-lesson';
  }
  expect(reached, 'Tab дошёл до «Экспорт»').toBe(true);
  await page.keyboard.press('Enter');
  await expect(id('status')).toContainText('lesson-');
  expect(readdirSync(out)).toHaveLength(1);
});
