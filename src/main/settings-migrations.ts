// Версия схемы файла настроек и шаги миграции. Чистые функции, без Electron.
import { normalizeAccelerator, HOTKEY_IDS } from '../shared/hotkeys';
import { parseVocabulary } from '../shared/vocabulary';
import { LEGACY_BUILT_IN_PROMPTS } from './settings-legacy-prompts';

export const SETTINGS_SCHEMA_VERSION = 4;

type Raw = Record<string, unknown>;
/** Что известно о файлах рядом с настройками: сам файл настроек об этом не знает. */
export interface MigrationContext {
  hasDeepgramKey?: boolean;
}
type Step = (data: Raw, context: MigrationContext) => Raw;

const record = (raw: unknown): Raw => (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Raw) : {});
const filled = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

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
  // 4: один сеанс без режимов и предметов (ADR 0011). Всё своё переезжает: промпты и словари — в «Как отвечать»,
  // профиль кандидата — в текст конспекта «Обо мне» (файл пишет main после запуска), снимок — на верхний уровень.
  (data) => {
    const rest: Raw = { ...data };
    const usedBefore = (typeof rest.schemaVersion === 'number' && rest.schemaVersion > 0) || USAGE_KEYS.some((key) => rest[key] !== undefined);
    const interview = record(rest.interview);
    const { instructions, vocabulary } = mergeSubjects(rest);
    if (vocabulary.length > 0) rest.vocabulary = vocabulary;
    if (instructions !== '') rest.answerInstructions = instructions;
    rest.withScreen = interview.withScreen === true;
    // У кого ответы уже шли, тот платил ключом Anthropic: так и продолжает. Новая установка берёт умолчание.
    if (usedBefore) rest.answerSource = 'anthropic';
    const note = profileNote(record(interview.candidate), filled(interview.context));
    if (note !== '') {
      rest.profileNoteText = note;
      rest.profileNoteOpen = rest.mode === 'interview';
    }
    const kept: Raw = {};
    if (interview.length !== undefined) kept.length = interview.length;
    if (interview.endPauseMs !== undefined) kept.endPauseMs = interview.endPauseMs;
    if (rest.interview !== undefined) rest.interview = kept;
    // «Прошлый/Следующий ответ» листать больше нечего: один ответ на экране.
    if (rest.hotkeys !== undefined) {
      const hotkeys = { ...record(rest.hotkeys) };
      delete hotkeys.previous;
      delete hotkeys.next;
      rest.hotkeys = hotkeys;
    }
    for (const key of ['mode', 'autoHint', 'replicaCount', 'profiles', 'activeProfileId', 'systemPrompt']) delete rest[key];
    return rest;
  },
];

/** Свой ли промпт: встроенный любой прежней версии не переносится, он был лишь умолчанием. */
function ownPrompt(raw: unknown): string {
  const text = filled(raw);
  return text === '' || LEGACY_BUILT_IN_PROMPTS.some((built) => built.trim() === text) ? '' : text;
}

/** Предметы → одно поле «Как отвечать» и один словарь. Ничего не выбрасывается: лишние термины — строкой в инструкции. */
function mergeSubjects(data: Raw): { instructions: string; vocabulary: string[] } {
  const profiles = Array.isArray(data.profiles) ? data.profiles.map(record) : [];
  const general = profiles.find((p) => p.id === 'default');
  const parts: string[] = [];
  const add = (header: string, prompt: string) => {
    if (prompt !== '') parts.push(`${header}\n${prompt}`);
  };
  const subject = (name: unknown, fallback: string) => `— из предмета «${filled(name) || fallback}» —`;
  add(subject(general?.name, 'Общий'), ownPrompt(data.systemPrompt));
  for (const p of profiles) if (p.id !== 'default' && typeof p.id === 'string') add(subject(p.name, p.id), ownPrompt(p.prompt));
  add('— из собеседования —', ownPrompt(record(data.interview).systemPrompt));
  const all = [...(general ? [general] : []), ...profiles.filter((p) => p !== general)].flatMap((p) => (Array.isArray(p.vocabulary) ? p.vocabulary.filter((t): t is string => typeof t === 'string') : []));
  const vocabulary = parseVocabulary(all.join('\n'));
  const taken = new Set(vocabulary.map((t) => t.toLowerCase()));
  const extra: string[] = [];
  for (const term of all.map((t) => t.trim().replace(/\s+/g, ' ')).filter((t) => t !== '')) {
    const key = term.toLowerCase();
    if (taken.has(key)) continue;
    taken.add(key);
    extra.push(term);
  }
  if (extra.length > 0) parts.push(`Термины: ${extra.join(', ')}`);
  return { instructions: parts.join('\n\n'), vocabulary };
}

const WORK_LINES = [
  ['role', 'Должность'],
  ['period', 'Период'],
  ['duties', 'Обязанности'],
  ['results', 'Результаты'],
] as const;

const PROFILE_SECTIONS = [
  ['targetRole', 'Должность'],
  ['experience', 'Опыт работы'],
  ['education', 'Образование'],
  ['skills', 'Навыки'],
  ['projects', 'Проекты'],
  ['techStack', 'Стек'],
  ['salary', 'Зарплата'],
  ['relocation', 'Переезд'],
  ['unconfirmed', 'Ограничения'],
  ['context', 'Контекст встречи'],
  ['resumeText', 'Текст резюме'],
] as const;

/** Профиль кандидата → Markdown «Обо мне». Пусто, если заполнять было нечем. */
export function profileNote(candidate: Raw, context: string): string {
  const work = (Array.isArray(candidate.experience) ? candidate.experience.map(record) : [])
    .map((entry, index) => {
      const lines = WORK_LINES.filter(([key]) => filled(entry[key]) !== '').map(([key, label]) => `${label}: ${filled(entry[key])}`);
      const company = filled(entry.company);
      if (company === '' && lines.length === 0) return '';
      return `### ${company || `Место работы ${index + 1}`}${lines.length > 0 ? `\n\n${lines.join('\n')}` : ''}`;
    })
    .filter((block) => block !== '');
  const body = PROFILE_SECTIONS.map(([key, title]) => {
    const text = key === 'experience' ? work.join('\n\n') : key === 'context' ? context : filled(candidate[key]);
    return text === '' ? '' : `## ${title}\n\n${text}`;
  }).filter((section) => section !== '');
  const name = filled(candidate.name);
  if (name === '' && body.length === 0) return '';
  return `# Обо мне\n\n${[...(name === '' ? [] : [`Имя: ${name}`]), ...body].join('\n\n')}\n`;
}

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
