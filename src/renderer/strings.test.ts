import { afterEach, describe, expect, it } from 'vitest';
import { currentLanguage, dictionaries, hotkeyLabel, reasonText, setLanguage, strings, sttErrorText } from './strings';

type Tree = { [key: string]: unknown };
const isTree = (v: unknown): v is Tree => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Все пути к строкам и функциям; массивы — по длине. */
function paths(tree: Tree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix + key;
    if (isTree(value)) return paths(value, `${path}.`);
    if (Array.isArray(value)) return [`${path}[${value.length}]`];
    return [`${path}:${typeof value}`];
  });
}

const CYRILLIC = /[А-Яа-яЁё]/;
// Названия языков пишутся на самом языке: так их находят, не понимая текущего.
const NATIVE_NAMES = new Set(['settings.languages.ru']);

function cyrillicLeaks(tree: Tree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix + key;
    if (NATIVE_NAMES.has(path)) return [];
    if (typeof value === 'string') return CYRILLIC.test(value) ? [path] : [];
    if (isTree(value)) return cyrillicLeaks(value, `${path}.`);
    if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && CYRILLIC.test(v)).map(() => path);
    return [];
  });
}

afterEach(() => setLanguage('ru'));

describe('тексты интерфейса: русский и английский', () => {
  it('наборы ключей совпадают: ничего не осталось без перевода', () => {
    expect(paths(dictionaries.en as unknown as Tree).sort()).toEqual(paths(dictionaries.ru as unknown as Tree).sort());
  });

  it('проверка звука на обоих языках не обещает «никуда не отправляется»: у облачного провайдера это неправда', () => {
    expect(dictionaries.ru.settings.soundTestHelp).not.toMatch(/никуда/);
    expect(dictionaries.en.settings.soundTestHelp).not.toMatch(/sent anywhere/);
    expect(dictionaries.en.settings.soundTestHelp).toMatch(/not saved/);
  });

  // G04: снимок — переключателем, по умолчанию выключен; без нажатия ничего не уходит.
  it('предупреждение говорит: только по нажатию, снимок — только если включить; меток урока и автоподсказки нет', () => {
    expect(dictionaries.ru.welcome.cloud).toMatch(/Только когда вы нажимаете «Дать ответ»/);
    expect(dictionaries.ru.welcome.cloud).toMatch(/Снимок основного монитора уходит .*только если вы включите «Снимок к ответу»/s);
    expect(dictionaries.ru.welcome.cloud).toMatch(/Anthropic/);
    expect(dictionaries.ru.welcome.cloud).not.toMatch(/Автоподсказк/);
    expect(dictionaries.en.welcome.cloud).toMatch(/Only when you press "Get answer".*only if you turn on "Screenshot with answer"/s);
    expect(dictionaries.ru.tips.ask('X')).not.toMatch(/снимок/);
  });

  it('лента и экспорт подписаны «Я/Собеседник»; пустое поле без собеседника — понятный отказ', () => {
    expect(dictionaries.ru.audio.source).toEqual({ teacher: 'Я', student: 'Собеседник' });
    expect([dictionaries.ru.exportDoc.teacher, dictionaries.ru.exportDoc.student]).toEqual(['Я', 'Собеседник']);
    expect(dictionaries.en.audio.source).toEqual({ teacher: 'Me', student: 'Other side' });
    expect(dictionaries.ru.interview.refused['no-question']).toBe('Пока нечего отвечать: собеседник ещё ничего не сказал. Впишите вопрос в поле.');
  });

  it('повреждённая модель: понятный текст с действием, на обоих языках', () => {
    expect(sttErrorText('model-damaged', 'gigaam')).toMatch(/не загружается.*заново/s);
    expect(sttErrorText('model-damaged', 'gigaam')).toMatch(/никуда не передаётся/);
    setLanguage('en');
    expect(sttErrorText('model-damaged', 'gigaam')).toMatch(/does not load.*again/s);
  });

  it('в английском нет русских букв, кроме названия самого русского языка', () => {
    expect(cyrillicLeaks(dictionaries.en as unknown as Tree)).toEqual([]);
  });

  it('английский не копия русского: каждая непустая строка переведена (кроме общих названий)', () => {
    const same: string[] = [];
    const walk = (ru: Tree, en: Tree, prefix: string) => {
      for (const [key, value] of Object.entries(ru)) {
        const other = en[key];
        if (typeof value === 'string' && value !== '' && value === other && /[А-Яа-я]/.test(value) && !NATIVE_NAMES.has(prefix + key)) same.push(prefix + key);
        else if (isTree(value) && isTree(other)) walk(value, other, `${prefix}${key}.`);
      }
    };
    walk(dictionaries.ru as unknown as Tree, dictionaries.en as unknown as Tree, '');
    expect(same).toEqual([]);
  });

  it('функции-тексты английского при вызове тоже без русских букв', () => {
    const en = dictionaries.en;
    const samples = [
      en.tips.ask('Cmd+K'), en.interview.numbersMark('5'), en.stt.retrying(3, 4), en.stt.lost(5), en.settings.hotkeysBusy('toggle'), en.settings.hotkeyErrors.duplicate('x'),
      en.settings.exportDone('a.md'), en.exported('a.md'), en.wizard.step(1, 4), en.exportDoc.counts(1, 2), en.settings.soundFailed('Teacher', 'no access'),
      en.notes.emptyHelp('Open', 'a', 'b', 'c'), en.interview.tips.generate('Cmd+Enter'),
    ];
    for (const text of samples) expect(CYRILLIC.test(text), text).toBe(false);
  });

  it('смена языка меняет тексты на месте: ссылка, взятая заранее, видит новый язык', () => {
    const section = strings.settings;
    const before = section.title;
    expect(before).toBe('Настройки');
    setLanguage('en');
    expect(currentLanguage()).toBe('en');
    expect(strings.settings).toBe(section);
    expect(section.title).toBe('Settings');
    expect(strings.tips.ask('X')).toContain('From anywhere');
    expect(strings.wizard.steps).toEqual(['Where answers come from', 'Permissions', 'Sound check', 'Invisibility check']);
    setLanguage('ru');
    expect(section.title).toBe('Настройки');
    expect(strings.wizard.steps[0]).toBe('Откуда брать ответы');
  });

  it('функции, которые строят текст из живого набора, следуют за языком', () => {
    setLanguage('en');
    expect(reasonText('ok', true)).toContain('did not see the window');
    expect(hotkeyLabel('CommandOrControl+Shift+Left', true)).toBe('Cmd+Shift+←');
  });

  it('словари не портятся при переключениях', () => {
    setLanguage('en');
    setLanguage('ru');
    setLanguage('en');
    expect(dictionaries.ru.settings.title).toBe('Настройки');
    expect(dictionaries.en.settings.title).toBe('Settings');
  });
  it('несохранённый урок: три выбора на обоих языках, вопрос про сохранение в файл', () => {
    for (const lang of ['ru', 'en'] as const) {
      const t = dictionaries[lang].lessonGuard;
      expect(new Set([t.save, t.discard, t.cancel]).size).toBe(3);
      expect(t.startDetail.length).toBeGreaterThan(20);
      expect(t.quitDetail.length).toBeGreaterThan(20);
    }
    expect(dictionaries.ru.lessonGuard.save).toBe('Сохранить урок');
    expect(dictionaries.ru.lessonGuard.discard).toBe('Не сохранять');
    expect(dictionaries.ru.lessonGuard.cancel).toBe('Отмена');
  });

  it('отчёт об ошибке честно говорит: ничего не отправляется, ключей и урока в нём нет', () => {
    expect(dictionaries.ru.settings.reportHelp).toMatch(/ничего не отправляет/);
    expect(dictionaries.en.settings.reportHelp).toMatch(/sends nothing/);
    expect(dictionaries.ru.settings.reportExcludes).toMatch(/ключи.*расшифровка.*вопросы.*ответы.*конспект.*снимки/);
    expect(dictionaries.en.settings.reportExcludes).toMatch(/keys.*transcript.*questions.*answers.*notes.*screenshots/);
    expect(dictionaries.ru.settings.reportIncludes).toHaveLength(dictionaries.en.settings.reportIncludes.length);
  });

  it('сообщение о восстановленных настройках есть для обоих исходов', () => {
    for (const lang of ['ru', 'en'] as const) {
      expect(dictionaries[lang].startupNotice['settings-restored']).not.toBe(dictionaries[lang].startupNotice['settings-reset']);
    }
  });
});
