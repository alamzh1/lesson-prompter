// Модели и параметры запроса. Идентификаторы сверены с документацией Claude API 2026-11-03.

export interface ModelOption {
  id: string;
  label: string;
  note: string;
  /** Самое низкое значение thinking, которое принимает модель. Нет поля — думание не отключается, значение не отправляется. */
  thinking?: { type: 'disabled' | 'between_tools' };
  /** Доллары за миллион токенов. Запись в кэш на 5 минут — 1,25 × ввод; чтение — по справочнику Claude API. */
  price: { input: number; output: number; cacheWrite: number; cacheRead: number };
}

export const MODELS: readonly ModelOption[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Самая быстрая и дешёвая', thinking: { type: 'disabled' }, price: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 } },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Точнее, отвечает дольше', thinking: { type: 'between_tools' }, price: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 } },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Самая сильная, дорогая и медленная из трёх. Всегда думает, поэтому длинный ответ может обрезаться', price: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
];

export const DEFAULT_MODEL = 'claude-haiku-5-5';
export const MAX_TOKENS = 800;
export const MAX_SYSTEM_PROMPT_LENGTH = 8000;

export function isKnownModel(id: unknown): id is string {
  return MODELS.some((m) => m.id === id);
}

/** Просьба пользователя «ответы более приближенно к человеческому»: живая речь вместо пунктов §6.3 ТЗ. Требование истории 36 то же: подсказка, а не реплика, и честность о неуверенности. */
export const DEFAULT_SYSTEM_PROMPT =
  'Ты опытный коллега преподавателя: сидишь рядом на живом онлайн-уроке и подсказываешь вполголоса. Тебе дают свежую расшифровку речи (вопросы учеников), конспект урока и иногда скриншот экрана.\n\n' +
  'Говори как живой человек: простыми словами, обычными фразами, сразу по делу. Начинай с сути, без вступлений, похвалы вопросу и канцелярита. Обычно хватает двух–четырёх коротких фраз и одного простого примера, если он помогает. Список и заголовки только там, где правда идут шаги или варианты. Пиши на языке урока, чтобы можно было прочитать за 10 секунд.\n\n' +
  'В расшифровке нет знаков препинания и бывают ошибки распознавания: понимай по смыслу, а если вопрос неясен, скажи, как ты его понял.\n\n' +
  'Это подсказка самому преподавателю, а не готовая реплика для учеников. Если не уверен в ответе, прямо так и скажи, ничего не выдумывай.';

/** Вопрос при пустом поле, когда и вопроса ученика нет: разбирается снимок. */
export const SCREEN_DEFAULT_QUESTION = 'Разбери, что на экране: укажи ошибку или предложи объяснение.';

export type AnswerLength = 'short' | 'normal' | 'long';
export type AnswerFormat = 'auto' | 'bullets' | 'steps' | 'paragraph';
export const ANSWER_LENGTHS: readonly AnswerLength[] = ['short', 'normal', 'long'];
export const ANSWER_FORMATS: readonly AnswerFormat[] = ['auto', 'bullets', 'steps', 'paragraph'];

/** Профиль предмета. Первый в списке — общий, его промпт хранится в настройке systemPrompt. */
export interface SubjectProfile {
  id: string;
  name: string;
  prompt: string;
  length: AnswerLength;
  format: AnswerFormat;
  /** Термины, которые распознавание речи должно узнавать. */
  vocabulary?: string[];
}

export const DEFAULT_PROFILE_ID = 'default';
export const MAX_PROFILES = 20;
export const MAX_PROFILE_NAME_LENGTH = 60;

const LENGTH_TOKENS: Record<AnswerLength, number> = { short: 400, normal: MAX_TOKENS, long: 1600 };
const FORMAT_RULES: Record<Exclude<AnswerFormat, 'auto'>, string> = {
  bullets: 'Формат ответа: короткий маркированный список.',
  steps: 'Формат ответа: нумерованные шаги, каждый шаг в одну строку.',
  paragraph: 'Формат ответа: один связный абзац без списков.',
};

export function maxTokensFor(length: AnswerLength): number {
  return LENGTH_TOKENS[length];
}

/** Детерминированно: текст входит в кэшируемую часть запроса. */
export function composeSystemPrompt(profile: SubjectProfile): string {
  return profile.format === 'auto' ? profile.prompt : `${profile.prompt}\n\n${FORMAT_RULES[profile.format]}`;
}

export const DEFAULT_REPLICA_COUNT = 8;
export const MAX_REPLICA_COUNT = 50;

export function clampReplicaCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_REPLICA_COUNT;
  return Math.min(MAX_REPLICA_COUNT, Math.max(0, Math.round(value)));
}
