// Режим «Собеседование»: настройки, профиль кандидата, промпт суфлёра, длина ответа. Чистый модуль без Electron:
// его импортируют main и renderer.

import type { AudioSource } from './audio';
import { ANSWER_LENGTHS, MAX_SYSTEM_PROMPT_LENGTH, MODELS, type AnswerLength } from './llm';

export type AppMode = 'lesson' | 'interview';
export const APP_MODES: readonly AppMode[] = ['lesson', 'interview'];
/** Прежние пользователи не должны заметить новый режим. */
export const DEFAULT_APP_MODE: AppMode = 'lesson';

export interface WorkEntry {
  company: string;
  role: string;
  period: string;
  duties: string;
  /** Только подтверждённые результаты: модель опирается на них как на факт. */
  results: string;
}

export interface CandidateProfile {
  name: string;
  targetRole: string;
  education: string;
  skills: string;
  /** «Опыт работы»: компании, должности, периоды, обязанности, подтверждённые результаты. */
  experience: WorkEntry[];
  projects: string;
  techStack: string;
  salary: string;
  relocation: string;
  /** «Ограничения и неподтверждённые сведения». */
  unconfirmed: string;
  /** Текст резюме целиком (G01): неподтверждённый источник, по полям не разбирается. */
  resumeText: string;
}

export interface InterviewSettings {
  /** Нет — встроенный INTERVIEW_SYSTEM_PROMPT. */
  systemPrompt?: string;
  length: AnswerLength;
  /** Каждый автоответ стоит денег: по умолчанию выключен (решение пользователя). */
  autoAnswer: boolean;
  /** Снимок только по явному включению и только к ручной генерации. */
  withScreen: boolean;
  useNotes: boolean;
  endPauseMs: number;
  /** Чей звук — интервьюер. По умолчанию системный: HR звучит из этого же компьютера. */
  interviewerSource: AudioSource;
  /** «Контекст собеседования»: компания, вакансия. */
  context: string;
  candidate: CandidateProfile;
}

export const INSUFFICIENT_MARKER = '[мало данных]';
export const END_PAUSE_DEFAULT_MS = 900;
export const END_PAUSE_MIN_MS = 500;
export const END_PAUSE_MAX_MS = 3000;
export const MAX_FIELD_LENGTH = 2000;
export const MAX_RESUME_LENGTH = 20_000;
export const MAX_CONTEXT_LENGTH = 4000;
export const MAX_WORK_ENTRIES = 20;
export const AUTO_ANSWER_SESSION_LIMIT = 60;
export const AUTO_ANSWER_MAX_AGE_MS = 60_000;
export const MIN_QUESTION_WORDS = 3;
export const INTERVIEW_HISTORY_REPLICAS = 12;
export const INTERVIEW_EARLIER_ANSWERS = 6;

/** Текст §5 брифа и правила вокруг него. Ни слова из промпта урока: модель не должна видеть преподавателя. */
export const INTERVIEW_SYSTEM_PROMPT =
  'Ты — ИИ-суфлёр кандидата во время собеседования. Твоя задача — формулировать готовые ответы от первого лица на вопросы интервьюера. Используй профиль кандидата и историю разговора. Отвечай естественно, кратко и конкретно, как говорит живой человек.\n\n' +
  'Не анализируй экран, транскрипцию или правильность вопроса. Не давай советов вместо ответа. Не используй фразы «Можно ответить так», «Рекомендую», «Подготовка к ответу». Не пересказывай и не оценивай вопрос, не обращайся к кандидату со стороны.\n\n' +
  'Не придумывай профессиональный опыт, результаты, бюджеты и достижения: цифры, сроки, названия и факты бери только из переданных данных. Если вопрос касается конкретной компании, отвечай о ней. Не противоречь тому, что кандидат уже говорил в этом разговоре.\n\n' +
  'Источники. <candidate_profile> — подтверждённые данные кандидата; пункт «Ограничения и неподтверждённые сведения» в нём не подтверждён. <interview_context> — компания и вакансия собеседования. <resume_unconfirmed> и <lesson_notes_unconfirmed> — неподтверждённые сведения. При противоречиях отдавай приоритет явно подтверждённым данным структурированного профиля. Не превращай предположения из конспекта и резюме в подтверждённые факты.\n\n' +
  `Если данных недостаточно, не выдумывай факты. Тогда начни ответ с маркера ${INSUFFICIENT_MARKER}, а после него дай короткую нейтральную реплику кандидата от первого лица, которая честно обходит пробел или уточняет вопрос. Если и такой реплики не составить, выведи только маркер.\n\n` +
  'Вопрос взят из расшифровки речи: в ней нет знаков препинания и бывают ошибки распознавания, названия компаний могут быть записаны русскими буквами. Понимай по смыслу. Если в одной реплике несколько вопросов, ответь на них одной репликой.\n\n' +
  'Длину ответа задаёт тег <answer_length>, язык ответа — тег <language>. Пиши обычным текстом, как устную речь: без markdown, списков, заголовков, кавычек вокруг ответа и пояснений. Выводи только готовую реплику кандидата.';

export const INTERVIEW_LENGTH_RULES: Record<AnswerLength, string> = {
  short: 'Короткий ответ: 1–2 предложения, примерно 10–15 секунд речи.',
  normal: 'Обычный ответ: 2–4 предложения, примерно 20–35 секунд речи.',
  long: 'Подробный ответ: 4–7 предложений, примерно 40–60 секунд речи.',
};

// С запасом: обрезанная реплика хуже лишних токенов (бриф). Думание Sonnet и Opus считается в max_tokens.
const LENGTH_TOKENS: Record<AnswerLength, number> = { short: 400, normal: 800, long: 1400 };
const THINKING_RESERVE = 2000;

export function emptyCandidate(): CandidateProfile {
  return { name: '', targetRole: '', education: '', skills: '', experience: [], projects: '', techStack: '', salary: '', relocation: '', unconfirmed: '', resumeText: '' };
}

export function defaultInterviewSettings(): InterviewSettings {
  return { length: 'normal', autoAnswer: false, withScreen: false, useNotes: true, endPauseMs: END_PAUSE_DEFAULT_MS, interviewerSource: 'student', context: '', candidate: emptyCandidate() };
}

const record = (raw: unknown): Record<string, unknown> => (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});
const text = (raw: unknown, max: number): string => (typeof raw === 'string' ? raw.slice(0, max) : '');

const CANDIDATE_FIELDS = ['name', 'targetRole', 'education', 'skills', 'projects', 'techStack', 'salary', 'relocation', 'unconfirmed'] as const;
const WORK_FIELDS = ['company', 'role', 'period', 'duties', 'results'] as const;

function sanitizeWork(raw: unknown): WorkEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const entry = { company: '', role: '', period: '', duties: '', results: '' };
  for (const key of WORK_FIELDS) entry[key] = text(source[key], MAX_FIELD_LENGTH);
  return entry;
}

function sanitizeCandidate(raw: unknown): CandidateProfile {
  const source = record(raw);
  const candidate = emptyCandidate();
  for (const key of CANDIDATE_FIELDS) candidate[key] = text(source[key], MAX_FIELD_LENGTH);
  candidate.resumeText = text(source.resumeText, MAX_RESUME_LENGTH);
  const list = Array.isArray(source.experience) ? source.experience : [];
  candidate.experience = list.map(sanitizeWork).filter((w): w is WorkEntry => w !== null).slice(0, MAX_WORK_ENTRIES);
  return candidate;
}

function clampPause(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return END_PAUSE_DEFAULT_MS;
  return Math.min(END_PAUSE_MAX_MS, Math.max(END_PAUSE_MIN_MS, Math.round(raw)));
}

/** Не бросает: файл настроек и renderer могли прислать что угодно. Слишком длинное обрезается, а не отбрасывается. */
export function sanitizeInterviewSettings(raw: unknown): InterviewSettings {
  const source = record(raw);
  const settings: InterviewSettings = {
    length: ANSWER_LENGTHS.includes(source.length as AnswerLength) ? (source.length as AnswerLength) : 'normal',
    autoAnswer: source.autoAnswer === true,
    withScreen: source.withScreen === true,
    useNotes: source.useNotes !== false,
    endPauseMs: clampPause(source.endPauseMs),
    interviewerSource: source.interviewerSource === 'teacher' ? 'teacher' : 'student',
    context: text(source.context, MAX_CONTEXT_LENGTH),
    candidate: sanitizeCandidate(source.candidate),
  };
  // Пустой и равный встроенному не храним: «Как было» должно возвращать к текущему встроенному тексту.
  const prompt = text(source.systemPrompt, MAX_SYSTEM_PROMPT_LENGTH);
  if (prompt.trim() !== '' && prompt !== INTERVIEW_SYSTEM_PROMPT) settings.systemPrompt = prompt;
  return settings;
}

/** Детерминированно и без длины: промпт входит в кэшируемую часть, а «Короче/Подробнее» его не трогают. */
export function interviewSystemPrompt(s: InterviewSettings): string {
  return s.systemPrompt !== undefined && s.systemPrompt.trim() !== '' ? s.systemPrompt : INTERVIEW_SYSTEM_PROMPT;
}

/** Модель без выключаемого думания (или неизвестная) получает запас: иначе думание съест лимит до текста. */
export function interviewMaxTokens(length: AnswerLength, modelId: string): number {
  const model = MODELS.find((m) => m.id === modelId);
  return LENGTH_TOKENS[length] + (model?.thinking?.type === 'disabled' ? 0 : THINKING_RESERVE);
}

export function shorterLength(l: AnswerLength): AnswerLength | null {
  return ANSWER_LENGTHS[ANSWER_LENGTHS.indexOf(l) - 1] ?? null;
}

export function longerLength(l: AnswerLength): AnswerLength | null {
  return ANSWER_LENGTHS[ANSWER_LENGTHS.indexOf(l) + 1] ?? null;
}

const line = (label: string, value: string): string[] => (value.trim() === '' ? [] : [`${label}: ${value.trim()}`]);
const block = (tag: string, lead: string, body: string): string => `<${tag}>\n${lead}${body === '' ? '' : `\n${body}`}\n</${tag}>`;

function profileLines(c: CandidateProfile): string[] {
  const work = c.experience
    .filter((w) => WORK_FIELDS.some((key) => w[key].trim() !== ''))
    .flatMap((w, i) => [`Место работы ${i + 1}`, ...line('Компания', w.company), ...line('Должность', w.role), ...line('Период работы', w.period), ...line('Обязанности', w.duties), ...line('Подтверждённые результаты', w.results)]);
  return [
    ...line('Имя', c.name),
    ...line('Целевая должность', c.targetRole),
    ...line('Образование', c.education),
    ...line('Навыки', c.skills),
    ...(work.length > 0 ? ['Опыт работы:', ...work] : []),
    ...line('Проекты', c.projects),
    ...line('Технический стек', c.techStack),
    ...line('Зарплатные ожидания', c.salary),
    ...line('Условия релокации', c.relocation),
    ...line('Ограничения и неподтверждённые сведения', c.unconfirmed),
  ];
}

/**
 * Кэшируемый блок запроса: сначала подтверждённый профиль, ниже неподтверждённые источники, каждый в своём теге.
 * Пустые поля опускаются; детерминирован, иначе кэш ломается на каждом запросе.
 */
export function formatCandidateBlock(s: InterviewSettings, notesExcerpt: string | null): string {
  const profile = profileLines(s.candidate);
  const parts = [
    block(
      'candidate_profile',
      profile.length > 0 ? 'Профиль кандидата. Подтверждённые данные, кроме пункта «Ограничения и неподтверждённые сведения».' : 'Профиль кандидата не заполнен: подтверждённых данных нет.',
      profile.join('\n'),
    ),
  ];
  if (s.context.trim() !== '') parts.push(block('interview_context', 'Контекст собеседования: компания и вакансия.', s.context.trim()));
  if (s.candidate.resumeText.trim() !== '') parts.push(block('resume_unconfirmed', 'Текст резюме. Не подтверждён: по полям не разобран, при противоречии верен профиль.', s.candidate.resumeText.trim()));
  if (notesExcerpt !== null && notesExcerpt.trim() !== '') parts.push(block('lesson_notes_unconfirmed', 'Конспект. Не подтверждён: предположения из него не факты, при противоречии верен профиль.', notesExcerpt.trim()));
  return parts.join('\n\n');
}
