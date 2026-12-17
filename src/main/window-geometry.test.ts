import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL } from '../shared/llm';
import { defaultInterviewSettings } from '../shared/interview';
import {
  clampOpacity,
  COMPACT_SIZE,
  compactBounds,
  controlWindowPosition,
  defaultBounds,
  LAYOUT_VERSION,
  migrateLayout,
  overlayWindowOptions,
  restoreBounds,
  sanitizeSettings,
  settingsWindowOptions,
  WINDOW_MIN,
  WINDOW_SIZE, WELCOME_VERSION, activeHotkeys } from './window-geometry';

const primary = { workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const left = { workArea: { x: -1920, y: 0, width: 1920, height: 1080 } };
const defaults = { x: 760, y: 142, width: 460, height: 640 };

describe('clampOpacity', () => {
  it.each([
    [100, 100],
    [30, 30],
    [29, 30],
    [0, 30],
    [-50, 30],
    [101, 100],
    [999, 100],
    [62, 60],
    [63, 65],
    [85, 85],
    ['80', 100],
    [Number.NaN, 100],
    [undefined, 100],
    [null, 100],
    [{}, 100],
  ])('%o → %i', (input, expected) => {
    expect(clampOpacity(input)).toBe(expected);
  });
});

describe('defaultBounds', () => {
  it('800×240 сверху по центру', () => {
    expect(defaultBounds(primary.workArea)).toEqual({ x: 320, y: 33, width: 800, height: 240 });
    // Отрицательные координаты второго монитора считаются от его края.
    expect(defaultBounds(left.workArea)).toEqual({ x: -1360, y: 8, width: 800, height: 240 });
  });

  it('на маленьком экране не вылезает за край', () => {
    const b = defaultBounds({ x: 0, y: 0, width: 640, height: 200 });
    expect(b).toEqual({ x: 0, y: 0, width: 640, height: 200 });
  });

  it('размеры по ТЗ', () => {
    expect(WINDOW_SIZE).toEqual({ width: 800, height: 240 });
    expect(WINDOW_MIN).toEqual({ width: 320, height: 240 });
  });
});

describe('restoreBounds', () => {
  it('нет сохранённого → значения по умолчанию', () => {
    expect(restoreBounds(undefined, [primary], defaults)).toEqual(defaults);
  });

  it('видимое окно остаётся на месте', () => {
    const saved = { x: 100, y: 100, width: 500, height: 400 };
    expect(restoreBounds(saved, [primary], defaults)).toEqual(saved);
  });

  it('окно на втором мониторе остаётся, пока монитор подключён', () => {
    const saved = { x: -1500, y: 100, width: 500, height: 400 };
    expect(restoreBounds(saved, [primary, left], defaults)).toEqual(saved);
  });

  it('монитор отключён → окно на видимом экране, размер сохранён', () => {
    const saved = { x: -1500, y: 100, width: 500, height: 400 };
    const restored = restoreBounds(saved, [primary], defaults);
    expect(restored).toEqual({ x: defaults.x, y: defaults.y, width: 500, height: 400 });
  });

  it('от окна виден только край → возвращается, панель должна быть достижима', () => {
    const saved = { x: 1435, y: 100, width: 460, height: 640 };
    const restored = restoreBounds(saved, [primary], defaults);
    expect(restored.x + restored.width).toBeLessThanOrEqual(1440);
  });

  it('верхняя панель ушла выше экрана → окно возвращается', () => {
    const saved = { x: 100, y: -600, width: 460, height: 640 };
    const restored = restoreBounds(saved, [primary], defaults);
    expect(restored.y).toBeGreaterThanOrEqual(25);
  });

  it('размер меньше минимума или больше экрана приводится в границы', () => {
    expect(restoreBounds({ x: 10, y: 30, width: 10, height: 10 }, [primary], defaults)).toMatchObject({ width: 320, height: 240 });
    const huge = restoreBounds({ x: 0, y: 25, width: 9000, height: 9000 }, [primary], defaults);
    expect([huge.width, huge.height]).toEqual([1440, 875]);
  });
});

describe('sanitizeSettings', () => {
  it('испорченная прозрачность приводится к диапазону', () => {
    expect(sanitizeSettings({ opacity: 999 }).opacity).toBe(100);
    expect(sanitizeSettings({ opacity: 3 }).opacity).toBe(30);
    expect(sanitizeSettings({ opacity: 'много' }).opacity).toBe(100);
  });

  it('испорченная геометрия отбрасывается, нормальная сохраняется', () => {
    expect(sanitizeSettings({ bounds: { x: 'a', y: 1, width: 2, height: 3 } }).bounds).toBeUndefined();
    expect(sanitizeSettings({ bounds: { x: Number.POSITIVE_INFINITY, y: 1, width: 400, height: 300 } }).bounds).toBeUndefined();
    expect(sanitizeSettings({ bounds: null }).bounds).toBeUndefined();
    expect(sanitizeSettings({ bounds: { x: 1, y: 2, width: 400, height: 300 } }).bounds).toEqual({ x: 1, y: 2, width: 400, height: 300 });
  });

  it('вообще не объект → значения по умолчанию', () => {
    expect(sanitizeSettings('мусор')).toEqual({
      opacity: 100,
      model: DEFAULT_MODEL,
      hintBarDismissed: false,
      welcomeShown: false,
      activeTab: 'hints',
      fontSize: 14,
      teleprompterSpeed: 40,
      recentNotes: [],
      noteMemos: {},
      systemAudio: true,
      sttLanguage: 'ru',
      sttProvider: 'gigaam',
      whisperModel: 'base',
      answerSource: 'chatgpt',
      answerInstructions: '',
      vocabulary: [],
      withScreen: false,
      hotkeys: {},
      arrowHotkeys: true,
      theme: 'dark',
      language: 'ru',
      wizardStep: 0,
      interview: defaultInterviewSettings(),
    });
  });

  it('вид, язык, хоткеи, мастер: мусор из файла не проходит', () => {
    const s = sanitizeSettings({ theme: 'neon', language: 'de', arrowHotkeys: 'no', hotkeys: { toggle: 'cmd+alt+h', next: 'Shift+Z', evil: 'Ctrl+Q', clickThrough: '' }, wizardStatus: 'maybe', wizardStep: 99, exportDir: '   ' });
    expect(s).toMatchObject({ theme: 'dark', language: 'ru', arrowHotkeys: true, hotkeys: { toggle: 'Command+Alt+H', clickThrough: '' }, wizardStep: 3 });
    expect(s.wizardStatus).toBeUndefined();
    expect(s.exportDir).toBeUndefined();
  });

  it('вид, язык, хоткеи, мастер: верные значения сохраняются', () => {
    expect(sanitizeSettings({ theme: 'light', language: 'en', arrowHotkeys: false, wizardStatus: 'done', wizardStep: 2, exportDir: '/tmp/x' })).toMatchObject({ theme: 'light', language: 'en', arrowHotkeys: false, wizardStatus: 'done', wizardStep: 2, exportDir: '/tmp/x' });
  });

  it('провайдер речи и модель whisper: только известные значения', () => {
    expect(sanitizeSettings({ sttProvider: 'openai', whisperModel: 'small' })).toMatchObject({ sttProvider: 'openai', whisperModel: 'small' });
    expect(sanitizeSettings({ sttProvider: 'evil', whisperModel: '../../x' })).toMatchObject({ sttProvider: 'gigaam', whisperModel: 'base' });
  });

  it('словарь: один на всё, чистится, без повторов', () => {
    expect(sanitizeSettings({ vocabulary: [' дробь ', 'Дробь', 5, ''] }).vocabulary).toEqual(['дробь']);
    expect(sanitizeSettings({ vocabulary: 'дробь' }).vocabulary).toEqual([]);
    expect(sanitizeSettings({}).vocabulary).toEqual([]);
  });

  it('язык расшифровки: только известные значения, иначе русский', () => {
    expect(sanitizeSettings({ sttLanguage: 'en' }).sttLanguage).toBe('en');
    expect(sanitizeSettings({ sttLanguage: 'auto' }).sttLanguage).toBe('auto');
    expect(sanitizeSettings({ sttLanguage: 'de' }).sttLanguage).toBe('ru');
    expect(sanitizeSettings({ sttLanguage: 5 }).sttLanguage).toBe('ru');
  });

  it('напоминание с речью показывается и тем, кто закрыл старое: старой отметки мало', () => {
    expect(sanitizeSettings({ welcomeShown: true }).welcomeShown).toBe(false);
    expect(sanitizeSettings({ welcomeVersion: WELCOME_VERSION - 1 }).welcomeShown).toBe(false);
    expect(sanitizeSettings({ welcomeVersion: WELCOME_VERSION }).welcomeShown).toBe(true);
    expect(sanitizeSettings({ welcomeVersion: 'много' }).welcomeShown).toBe(false);
    expect(sanitizeSettings({ welcomeVersion: 2 }).welcomeShown, 'видевший старое напоминание увидит новое: снимок при каждом ответе').toBe(false);
    expect(sanitizeSettings({ welcomeVersion: 3 }).welcomeShown, 'версия 5: куда уходят данные по источнику ответов — показать всем снова').toBe(false);
    expect(WELCOME_VERSION).toBe(5);
  });

  it('настройки звука: системный звук выключается только явно, мусорный id не проходит', () => {
    expect(sanitizeSettings({ systemAudio: 'нет' }).systemAudio).toBe(true);
    expect(sanitizeSettings({ systemAudio: false }).systemAudio).toBe(false);
    expect(sanitizeSettings({ micId: 5, systemDeviceId: {} })).not.toHaveProperty('micId');
    expect(sanitizeSettings({ micId: 5, systemDeviceId: {} })).not.toHaveProperty('systemDeviceId');
    expect(sanitizeSettings({ micId: 'a' }).micId).toBe('a');
  });

  it('шрифт конспекта держится в 10–40 px, скорость телесуфлёра в 5–200', () => {
    expect(sanitizeSettings({ fontSize: 3 }).fontSize).toBe(10);
    expect(sanitizeSettings({ fontSize: 99 }).fontSize).toBe(40);
    expect(sanitizeSettings({ fontSize: 'большой' }).fontSize).toBe(14);
    expect(sanitizeSettings({ teleprompterSpeed: 0 }).teleprompterSpeed).toBe(5);
    expect(sanitizeSettings({ teleprompterSpeed: 1000 }).teleprompterSpeed).toBe(200);
  });

  it('испорченные недавние и память о файлах не роняют настройки', () => {
    expect(sanitizeSettings({ activeTab: 'чужая' }).activeTab).toBe('hints');
    expect(sanitizeSettings({ recentNotes: ['/a.md', 7, null] }).recentNotes).toEqual(['/a.md']);
    expect(sanitizeSettings({ recentNotes: Array.from({ length: 15 }, (_, i) => `/${i}.md`) }).recentNotes).toHaveLength(10);
    expect(sanitizeSettings({ noteMemos: { '/a.md': { position: { line: -3, scrollTop: 'x' }, marks: ['п', 1] } } }).noteMemos).toEqual({
      '/a.md': { position: { line: 0, scrollTop: 0, editorScrollTop: 0, cursor: 0 }, marks: ['п'] },
    });
  });

  it('неизвестная модель заменяется значением по умолчанию', () => {
    expect(sanitizeSettings({ model: 'claude-старая' }).model).toBe(DEFAULT_MODEL);
    expect(sanitizeSettings({ model: 'claude-opus-5-5' }).model).toBe('claude-opus-5-5');
  });
});

describe('controlWindowPosition', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  const inter = (a: { x: number; y: number }, s: number, b: { x: number; y: number; width: number; height: number }) =>
    a.x < b.x + b.width && a.x + s > b.x && a.y < b.y + b.height && a.y + s > b.y;

  it('не перекрывает окно, стоит на том же экране', () => {
    for (const win of [
      { x: 760, y: 142, width: 460, height: 640 },
      { x: 0, y: 25, width: 460, height: 640 },
      { x: 980, y: 260, width: 460, height: 640 },
    ]) {
      const p = controlWindowPosition(area, win, 48);
      expect(inter(p, 48, win)).toBe(false);
      expect(p.x).toBeGreaterThanOrEqual(area.x);
      expect(p.y).toBeGreaterThanOrEqual(area.y);
      expect(p.x + 48).toBeLessThanOrEqual(area.x + area.width);
      expect(p.y + 48).toBeLessThanOrEqual(area.y + area.height);
    }
  });

  it('второй дисплей с отрицательными координатами', () => {
    const p = controlWindowPosition({ x: -1920, y: 0, width: 1920, height: 1080 }, { x: -1000, y: 100, width: 460, height: 640 }, 48);
    expect(p.x).toBeLessThan(0);
    expect(p.x).toBeGreaterThanOrEqual(-1920);
  });
});

describe('overlayWindowOptions', () => {
  it('до показа окно скрыто и без рамки на обеих платформах', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      expect(overlayWindowOptions(platform)).toMatchObject({ show: false, frame: false, transparent: true, skipTaskbar: true, minWidth: 320, minHeight: 240 });
    }
  });

  it('macOS — panel, Windows — toolbar', () => {
    expect(overlayWindowOptions('darwin').type).toBe('panel');
    expect(overlayWindowOptions('win32').type).toBe('toolbar');
  });
});

describe('migrateLayout', () => {
  const base = sanitizeSettings({});
  it('прежнее вертикальное окно сбрасывается один раз, в том числе выросшее на 32 px', () => {
    for (const height of [640, 672]) {
      const once = migrateLayout({ ...base, bounds: { x: 100, y: 100, width: 460, height } });
      expect(once.bounds).toBeUndefined();
      expect(once.layoutVersion).toBe(LAYOUT_VERSION);
    }
  });

  it('второй раз не срабатывает: вертикальный размер, выбранный после перехода, сохраняется', () => {
    const settings = { ...base, bounds: { x: 1, y: 2, width: 460, height: 640 }, layoutVersion: LAYOUT_VERSION };
    expect(migrateLayout(settings)).toBe(settings);
  });

  it('окно шире высоты и прочие настройки не трогаются', () => {
    const bounds = { x: 1, y: 2, width: 500, height: 400 };
    expect(migrateLayout({ ...base, opacity: 70, bounds })).toMatchObject({ bounds, opacity: 70, layoutVersion: LAYOUT_VERSION });
  });
});

describe('settingsWindowOptions', () => {
  it('тип окна по платформе: панель на macOS, toolbar на Windows', () => {
    expect(settingsWindowOptions('darwin').type).toBe('panel');
    expect(settingsWindowOptions('win32').type).toBe('toolbar');
    expect(settingsWindowOptions('linux').type).toBeUndefined();
    expect(settingsWindowOptions('darwin').show).toBe(false);
  });
});

describe('полоска сеанса', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };

  it('сверху по центру экрана', () => {
    expect(compactBounds(area, 'bar')).toEqual({ x: (1440 - COMPACT_SIZE.width) / 2, y: 25 + 8, width: COMPACT_SIZE.width, height: COMPACT_SIZE.bar });
  });

  it('высота растёт вниз: короткий показ и ответ', () => {
    expect(compactBounds(area, 'preview').height).toBe(COMPACT_SIZE.preview);
    expect(compactBounds(area, 'answer').height).toBe(COMPACT_SIZE.answer);
    expect(compactBounds(area, 'answer').y).toBe(compactBounds(area, 'bar').y);
  });

  it('второй монитор слева: координаты отрицательные, центр свой', () => {
    const b = compactBounds(left.workArea, 'bar');
    expect(b.x).toBe(-1920 + (1920 - COMPACT_SIZE.width) / 2);
    expect(b.y).toBe(8);
  });

  it('перетащенная полоска держит место, но не уходит за экран', () => {
    expect(compactBounds(area, 'bar', { x: 100, y: 300 })).toMatchObject({ x: 100, y: 300 });
    const gone = compactBounds(area, 'answer', { x: 5000, y: 5000 });
    expect(gone.x + gone.width).toBeLessThanOrEqual(1440);
    expect(gone.y + gone.height).toBeLessThanOrEqual(25 + 875);
    expect(compactBounds(area, 'bar', { x: -5000, y: -5000 })).toMatchObject({ x: 0, y: 25 });
  });

  it('маленький экран: полоска не шире и не выше рабочей области', () => {
    const small = { x: 0, y: 0, width: 500, height: 200 };
    const b = compactBounds(small, 'answer');
    expect(b.width).toBe(500);
    expect(b.height).toBe(200);
    expect(b.x).toBe(0);
    expect(b.y).toBe(0);
  });
});

describe('настройки версии 4', () => {
  it('по умолчанию: источник — подписка ChatGPT, «Как отвечать» пусто, снимок выключен; предметов, реплик и автоподсказки нет', () => {
    const s = sanitizeSettings({ profiles: [{ id: 'x' }], activeProfileId: 'x', replicaCount: 9, autoHint: true, systemPrompt: 'Свой' });
    expect(s).toMatchObject({ answerSource: 'chatgpt', answerInstructions: '', withScreen: false });
    for (const gone of ['profiles', 'activeProfileId', 'replicaCount', 'autoHint', 'systemPrompt', 'profileNoteText', 'profileNoteOpen']) expect(s, gone).not.toHaveProperty(gone);
  });

  it('источник ответов — только известные значения', () => {
    expect(sanitizeSettings({ answerSource: 'anthropic' }).answerSource).toBe('anthropic');
    expect(sanitizeSettings({ answerSource: 'openai' }).answerSource).toBe('openai');
    expect(sanitizeSettings({ answerSource: 'claude-pro' }).answerSource).toBe('chatgpt');
  });

  it('«Как отвечать» и текст переноса профиля хранятся как есть; снимок — только true', () => {
    const s = sanitizeSettings({ answerInstructions: 'Коротко', withScreen: 'да', profileNoteText: '# Обо мне\n', profileNoteOpen: true });
    expect(s).toMatchObject({ answerInstructions: 'Коротко', withScreen: false, profileNoteText: '# Обо мне\n', profileNoteOpen: true });
    expect(sanitizeSettings({ answerInstructions: 5, profileNoteText: '  ' })).toMatchObject({ answerInstructions: '' });
    expect(sanitizeSettings({ profileNoteText: '  ' })).not.toHaveProperty('profileNoteText');
  });

  it('сохранённое переназначение убранного действия askScreen не ломает чтение, остальные целы', () => {
    const saved = sanitizeSettings({ hotkeys: { askScreen: 'CommandOrControl+Shift+A', askText: 'CommandOrControl+Shift+Space', cancel: '' } });
    expect(saved.hotkeys).toEqual({ askText: 'CommandOrControl+Shift+Space', cancel: '' });
    expect(activeHotkeys(saved)).not.toHaveProperty('askScreen');
    expect(activeHotkeys(saved).askText).toBe('CommandOrControl+Shift+Space');
  });
});

describe('настройки ответа сеанса', () => {
  it('старый config.json: пауза 900, длина обычная; лишние поля прежнего собеседования отбрасываются', () => {
    const s = sanitizeSettings({ autoHint: true, mode: 'interview', interview: { systemPrompt: 'Суфлёр', autoAnswer: true, withScreen: true, candidate: { name: 'Иван' } } });
    expect(s).not.toHaveProperty('mode');
    expect(s.interview).toEqual(defaultInterviewSettings());
    expect(s.interview).toEqual({ endPauseMs: 900, length: 'normal' });
  });

  it('пауза зажимается в 500–3000', () => {
    expect(sanitizeSettings({ interview: { endPauseMs: 10 } }).interview.endPauseMs).toBe(500);
  });
});


describe('настройки входа ChatGPT', () => {
  it('host id — только urn:uuid v4; мусор отбрасывается; отметка предупреждения — только true', () => {
    const id = 'urn:uuid:0b6f3f0e-1111-4222-8333-944455556666';
    expect(sanitizeSettings({ chatgptHostId: id }).chatgptHostId).toBe(id);
    for (const bad of ['0b6f3f0e-1111-4222-8333-944455556666', 'urn:uuid:x', 5, 'urn:uuid:0b6f3f0e-1111-1222-8333-944455556666']) {
      expect(sanitizeSettings({ chatgptHostId: bad }).chatgptHostId, String(bad)).toBeUndefined();
    }
    expect(sanitizeSettings({ chatgptNoticeShown: true }).chatgptNoticeShown).toBe(true);
    expect(sanitizeSettings({ chatgptNoticeShown: 'да' }).chatgptNoticeShown).toBeUndefined();
  });
});
