// Версия схемы файла настроек и шаги миграции. Чистые функции, без Electron.
import { normalizeAccelerator, HOTKEY_IDS } from '../shared/hotkeys';

export const SETTINGS_SCHEMA_VERSION = 3;

type Raw = Record<string, unknown>;
/** Что известно о файлах рядом с настройками: сам файл настроек об этом не знает. */
export interface MigrationContext {
  hasDeepgramKey?: boolean;
}
type Step = (data: Raw, context: MigrationContext) => Raw;

/** Признаки того, что приложением уже пользовались до появления мастера первого запуска. */
const USAGE_KEYS = ['welcomeVersion', 'welcomeShown', 'model', 'systemPrompt', 'bounds', 'hintBarDismissed', 'lastNotePath', 'profiles', 'sttProvider'];

/** Шаг N переводит файл версии N-1 в версию N. */
const STEPS: Step[] = [
  // 1: булев welcomeShown заменён номером версии предупреждения. Старое «видел» значит «видел версию 1».
  (data) => {
    const { welcomeShown, ...rest } = data;
    if (welcomeShown === true && typeof rest.welcomeVersion !== 'number') rest.welcomeVersion = 1;
    return rest;
  },
  // 2: мастер первого запуска и хоткеи. Тот, кто пользовался приложением, мастер не навязывается: он открывается из настроек.
  (data) => {
    const rest: Raw = { ...data };
    if (rest.wizardStatus === undefined && USAGE_KEYS.some((key) => rest[key] !== undefined)) rest.wizardStatus = 'skipped';
    if (rest.hotkeys !== undefined) {
      const source = typeof rest.hotkeys === 'object' && rest.hotkeys !== null ? (rest.hotkeys as Raw) : {};
      const kept: Record<string, string> = {};
      for (const id of HOTKEY_IDS) {
        const value = source[id];
        if (value === '') kept[id] = '';
        else if (typeof value === 'string') {
          const normalized = normalizeAccelerator(value);
          if (normalized) kept[id] = normalized;
        }
      }
      rest.hotkeys = kept;
    }
    return rest;
  },
  // 3: основным стал локальный GigaAM. Провайдер пишется в файл только при явном выборе, поэтому у кого его нет, тот работал на старом умолчании:
  // с ключом Deepgram выбор закрепляется (звук и так шёл туда с его согласия), без ключа речь не расшифровывалась и терять нечего.
  // Только для настоящего старого файла: файл, сброшенный после порчи, о выборе ничего не знает, и один ключ на диске выбором не считается,
  // иначе пользователь GigaAM или whisper с когда-то сохранённым ключом молча уйдёт в облако.
  (data, context) => {
    const rest: Raw = { ...data };
    const usedBefore = (typeof rest.schemaVersion === 'number' && rest.schemaVersion > 0) || USAGE_KEYS.some((key) => rest[key] !== undefined);
    if (rest.sttProvider === undefined && context.hasDeepgramKey && usedBefore) rest.sttProvider = 'deepgram';
    return rest;
  },
];

export interface MigrationResult {
  data: Raw;
  /** Версия, с которой начали. */
  from: number;
  changed: boolean;
  /** Файл записан более новой версией приложения: не понижаем и не переписываем. */
  tooNew: boolean;
}

export function migrateSettings(raw: unknown, context: MigrationContext = {}): MigrationResult {
  const source: Raw = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? { ...(raw as Raw) } : {};
  const version = typeof source.schemaVersion === 'number' && Number.isInteger(source.schemaVersion) && source.schemaVersion >= 0 ? source.schemaVersion : 0;
  if (version > SETTINGS_SCHEMA_VERSION) return { data: source, from: version, changed: false, tooNew: true };
  if (version === SETTINGS_SCHEMA_VERSION) return { data: source, from: version, changed: false, tooNew: false };
  let data = source;
  for (let step = version; step < SETTINGS_SCHEMA_VERSION; step++) data = (STEPS[step] as Step)(data, context);
  data.schemaVersion = SETTINGS_SCHEMA_VERSION;
  return { data, from: version, changed: true, tooNew: false };
}
