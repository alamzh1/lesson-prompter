import { describe, expect, it } from 'vitest';
import { migrateSettings, SETTINGS_SCHEMA_VERSION } from './settings-migrations';
import { LEGACY_BUILT_IN_PROMPTS } from './settings-legacy-prompts';

describe('миграции настроек', () => {
  it('пустой файл (первый запуск): версия проставлена, мастер ещё ждёт своей очереди', () => {
    const { data, changed } = migrateSettings({});
    expect(changed).toBe(true);
    expect(data.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(data.wizardStatus).toBeUndefined();
  });

  it('файл без версии, но с уже пройденным предупреждением: мастер не навязывается, его можно открыть из настроек', () => {
    const { data } = migrateSettings({ welcomeVersion: 2, model: 'claude-haiku-5-5' });
    expect(data.wizardStatus).toBe('skipped');
    expect(data.model).toBe('claude-haiku-5-5');
  });

  it('старый булев флаг welcomeShown превращается в версию предупреждения 1, чтобы новое показалось снова', () => {
    const { data } = migrateSettings({ welcomeShown: true });
    expect(data.welcomeVersion).toBe(1);
    expect('welcomeShown' in data).toBe(false);
  });

  it('не затирает версию предупреждения, если она уже есть', () => {
    expect(migrateSettings({ welcomeShown: true, welcomeVersion: 2 }).data.welcomeVersion).toBe(2);
  });

  it('уже актуальный файл не меняется и не помечается изменённым', () => {
    const current = { schemaVersion: SETTINGS_SCHEMA_VERSION, wizardStatus: 'done', opacity: 80 };
    const { data, changed } = migrateSettings(current);
    expect(changed).toBe(false);
    expect(data).toEqual(current);
  });

  it('файл из будущей версии не понижается и не ломается', () => {
    const future = { schemaVersion: SETTINGS_SCHEMA_VERSION + 5, opacity: 70, unknownField: 1 };
    const { data, changed, tooNew } = migrateSettings(future);
    expect(tooNew).toBe(true);
    expect(changed).toBe(false);
    expect(data).toEqual(future);
  });

  it('мусор вместо файла и неверная версия: считается нулевой версией', () => {
    expect(migrateSettings(null).data.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(migrateSettings({ schemaVersion: 'x' }).data.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(migrateSettings({ schemaVersion: -3 }).data.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
  });

  it('переименование хоткея из старых заготовок не нужно, но неверные комбинации из файла отбрасываются', () => {
    const { data } = migrateSettings({ hotkeys: { toggle: 'CmdOrCtrl+shift+g', askText: 'Shift+K', previous: 5, nope: 'Ctrl+Q' } });
    expect(data.hotkeys).toEqual({ toggle: 'CommandOrControl+Shift+G' });
  });

  it('исходный объект не изменяется', () => {
    const source = { welcomeShown: true };
    migrateSettings(source);
    expect(source).toEqual({ welcomeShown: true });
  });

  describe('версия 3: GigaAM основным движком', () => {
    it('новый пользователь: провайдер не записывается, действует значение по умолчанию', () => {
      expect('sttProvider' in migrateSettings({}).data).toBe(false);
    });

    it('раньше работал по умолчанию на Deepgram с сохранённым ключом: выбор закрепляется, настройки не теряются', () => {
      const { data } = migrateSettings({ welcomeVersion: 2, schemaVersion: 2, model: 'claude-haiku-5-5', exportDir: '/e' }, { hasDeepgramKey: true });
      expect(data.sttProvider).toBe('deepgram');
      expect(data.model).toBe('claude-haiku-5-5');
      expect(data.exportDir).toBe('/e');
      expect(data.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    });

    it('раньше Deepgram без ключа: ничего не работало, терять нечего, переходит на локальный движок', () => {
      const { data } = migrateSettings({ welcomeVersion: 2, schemaVersion: 2 }, { hasDeepgramKey: false });
      expect('sttProvider' in data).toBe(false);
    });

    it.each([[{}], [{ opacity: 100 }]])('файл сброшен после порчи (%j), а ключ Deepgram остался: это не выбор пользователя, звук в облако не идёт', (raw) => {
      const { data } = migrateSettings(raw, { hasDeepgramKey: true });
      expect('sttProvider' in data).toBe(false);
    });

    it('старый файл без версии, но со следами использования и с ключом: Deepgram закрепляется', () => {
      expect(migrateSettings({ welcomeShown: true }, { hasDeepgramKey: true }).data.sttProvider).toBe('deepgram');
      expect(migrateSettings({ model: 'claude-haiku-5-5' }, { hasDeepgramKey: true }).data.sttProvider).toBe('deepgram');
    });

    it.each(['deepgram', 'openai', 'whisper'])('провайдер %s выбран явно: выбор остаётся и с ключом, и без', (sttProvider) => {
      for (const hasDeepgramKey of [true, false]) {
        expect(migrateSettings({ schemaVersion: 2, sttProvider }, { hasDeepgramKey }).data.sttProvider).toBe(sttProvider);
      }
    });

    it('файл уже версии 3: ключ Deepgram больше ни на что не влияет, пользователь мог вернуться на GigaAM', () => {
      const { data, changed } = migrateSettings({ schemaVersion: SETTINGS_SCHEMA_VERSION, sttProvider: 'gigaam' }, { hasDeepgramKey: true });
      expect(changed).toBe(false);
      expect(data.sttProvider).toBe('gigaam');
    });
  });
});

describe('версия 4: один сеанс без режимов и предметов', () => {
  const old = (extra: Record<string, unknown> = {}) => ({ schemaVersion: 3, welcomeVersion: 3, model: 'claude-haiku-5-5', ...extra });
  const LEGACY_LESSON_PROMPT = LEGACY_BUILT_IN_PROMPTS[0] as string;

  it('прежние поля режимов, автоподсказки и предметов убраны; длина и пауза остаются', () => {
    const { data } = migrateSettings(
      old({
        mode: 'lesson',
        autoHint: true,
        replicaCount: 8,
        profiles: [{ id: 'default', name: 'Общий' }],
        activeProfileId: 'default',
        systemPrompt: 'Свой',
        interview: { length: 'long', endPauseMs: 1500, autoAnswer: true, withScreen: true, useNotes: true, interviewerSource: 'student', context: '', candidate: {}, systemPrompt: 'x' },
      }),
    );
    for (const key of ['mode', 'autoHint', 'replicaCount', 'profiles', 'activeProfileId', 'systemPrompt']) expect(data, key).not.toHaveProperty(key);
    expect(data.interview).toEqual({ length: 'long', endPauseMs: 1500 });
    expect(data.withScreen).toBe(true);
    expect(data.schemaVersion).toBe(4);
  });

  it('обновление: ответы идут через Anthropic, как и шли; снимок по умолчанию выключен', () => {
    const { data } = migrateSettings(old());
    expect(data.answerSource).toBe('anthropic');
    expect(data.withScreen).toBe(false);
  });

  it('новая установка: источник не записан — действует умолчание (подписка ChatGPT)', () => {
    expect('answerSource' in migrateSettings({}).data).toBe(false);
  });

  it('словари всех предметов — объединение без повторов, регистр не важен', () => {
    const { data } = migrateSettings(
      old({
        profiles: [
          { id: 'default', name: 'Общий', vocabulary: ['дробь', 'Пифагор'] },
          { id: 'p1', name: 'Химия', vocabulary: ['моль', 'пифагор', 'валентность'] },
        ],
      }),
    );
    expect(data.vocabulary).toEqual(['дробь', 'Пифагор', 'моль', 'валентность']);
    expect(data).not.toHaveProperty('answerInstructions');
  });

  it('терминов больше 30: лишние уходят в «Как отвечать» строкой «Термины: …», ничего не выбрасывается', () => {
    const terms = Array.from({ length: 35 }, (_, i) => `термин${i + 1}`);
    const { data } = migrateSettings(old({ profiles: [{ id: 'default', vocabulary: terms.slice(0, 20) }, { id: 'p1', name: 'Химия', vocabulary: terms.slice(20) }] }));
    expect(data.vocabulary).toEqual(terms.slice(0, 30));
    expect(data.answerInstructions).toBe('Термины: термин31, термин32, термин33, термин34, термин35');
  });

  it('свои промпты склеены с заголовками предметов; встроенные (и прежние встроенные) не копируются', () => {
    const { data } = migrateSettings(
      old({
        systemPrompt: 'Отвечай коротко.',
        profiles: [
          { id: 'default', name: 'Общий' },
          { id: 'p1', name: 'Химия', prompt: 'Формулы словами.' },
          { id: 'p2', name: 'Физика', prompt: LEGACY_LESSON_PROMPT },
        ],
        interview: { systemPrompt: 'Говори про Go.' },
      }),
    );
    expect(data.answerInstructions).toBe('— из предмета «Общий» —\nОтвечай коротко.\n\n— из предмета «Химия» —\nФормулы словами.\n\n— из собеседования —\nГовори про Go.');
  });

  it('свой промпт и лишние термины вместе: термины последней строкой', () => {
    const terms = Array.from({ length: 31 }, (_, i) => `t${i}`);
    const { data } = migrateSettings(old({ profiles: [{ id: 'p1', name: 'Химия', prompt: 'Свой', vocabulary: terms }] }));
    expect(data.answerInstructions).toBe('— из предмета «Химия» —\nСвой\n\nТермины: t30');
  });

  it('заполненный профиль кандидата — Markdown «Обо мне» с разделами; пустые разделы не пишутся', () => {
    const { data } = migrateSettings(
      old({
        mode: 'lesson',
        interview: {
          context: 'Собеседование в DERUFA, бэкенд на Go',
          candidate: {
            name: 'Иван',
            targetRole: 'Тимлид',
            skills: 'Go, SQL',
            experience: [{ company: 'DERUFA', role: 'Разработчик', period: '2021–2024', duties: 'Сервисы', results: '' }, { company: '', role: '', period: '', duties: '', results: '' }],
            resumeText: 'Полное резюме',
            salary: '',
          },
        },
      }),
    );
    expect(data.profileNoteText).toBe(
      '# Обо мне\n\nИмя: Иван\n\n## Должность\n\nТимлид\n\n## Опыт работы\n\n### DERUFA\n\nДолжность: Разработчик\nПериод: 2021–2024\nОбязанности: Сервисы\n\n## Навыки\n\nGo, SQL\n\n## Контекст встречи\n\nСобеседование в DERUFA, бэкенд на Go\n\n## Текст резюме\n\nПолное резюме\n',
    );
    expect(data.profileNoteOpen).toBe(false);
  });

  it('был режим «Собеседование» — конспект «Обо мне» откроется', () => {
    const { data } = migrateSettings(old({ mode: 'interview', interview: { candidate: { name: 'Иван' } } }));
    expect(data.profileNoteOpen).toBe(true);
  });

  it('пустой профиль (одни пробелы и пустые места работы) ничего не создаёт', () => {
    const { data } = migrateSettings(old({ mode: 'interview', interview: { context: '  ', candidate: { name: ' ', experience: [{ company: '' }] } } }));
    expect(data).not.toHaveProperty('profileNoteText');
    expect(data).not.toHaveProperty('profileNoteOpen');
  });

  it('хоткеи «Прошлый/Следующий ответ» убраны, остальные свои комбинации и переключатель стрелок сохранены', () => {
    const { data } = migrateSettings(old({ hotkeys: { previous: 'CommandOrControl+Shift+F', next: '', toggle: 'CommandOrControl+Shift+G', listen: '' }, arrowHotkeys: false }));
    expect(data.hotkeys).toEqual({ toggle: 'CommandOrControl+Shift+G', listen: '' });
    expect(data.arrowHotkeys).toBe(false);
  });

  it('остальное не трогается: конспект, недавние, отметки, вид, движок речи', () => {
    const kept = { lastNotePath: '/n/a.md', recentNotes: ['/n/a.md'], noteMemos: { '/n/a.md': { position: { line: 3 }, marks: ['x'] } }, theme: 'light', fontSize: 18, sttProvider: 'whisper', whisperModel: 'small', exportDir: '/e' };
    const { data } = migrateSettings(old(kept));
    expect(data).toMatchObject(kept);
  });

  it('файл уже версии 4 второй раз не переносится', () => {
    const { data, changed } = migrateSettings({ schemaVersion: 4, answerSource: 'openai' });
    expect(changed).toBe(false);
    expect(data).not.toHaveProperty('profileNoteText');
  });
});
