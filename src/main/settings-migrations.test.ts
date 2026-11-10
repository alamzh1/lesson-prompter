import { describe, expect, it } from 'vitest';
import { migrateSettings, SETTINGS_SCHEMA_VERSION } from './settings-migrations';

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
      const { data } = migrateSettings({ welcomeVersion: 2, schemaVersion: 2, model: 'claude-haiku-5-5', profiles: [{ id: 'p1' }] }, { hasDeepgramKey: true });
      expect(data.sttProvider).toBe('deepgram');
      expect(data.model).toBe('claude-haiku-5-5');
      expect(data.profiles).toEqual([{ id: 'p1' }]);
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
