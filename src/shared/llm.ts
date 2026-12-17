// Модели и параметры запроса. Идентификаторы сверены с документацией Claude API 2026-11-03.

export interface ModelOption {
  id: string;
  label: string;
  note: string;
  /** Самое низкое значение thinking, которое принимает модель. Нет поля — думание не отключается, значение не отправляется. */
  thinking?: { type: 'disabled' | 'between_tools' };
  /** Доллары за миллион токенов. Запись в кэш на 5 минут — 1,25 × ввод; чтение — по справочнику Claude API. */
  price: ModelPrice;
}

/** Доллары за миллион токенов. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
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

export type AnswerLength = 'short' | 'normal' | 'long';
export const ANSWER_LENGTHS: readonly AnswerLength[] = ['short', 'normal', 'long'];

// OpenAI по ключу. Список моделей приходит с GET /v1/models; здесь только порядок выбора и цены.

/** По умолчанию — первая из этих, что есть в списке аккаунта: быстрые и дешёвые впереди, ответ нужен за секунды. */
export const RECOMMENDED_OPENAI_MODELS: readonly string[] = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-5.4-mini'];

// Стандартный тариф, текст, короткий контекст (≤272K), доллары за 1M токенов.
// Источник: https://developers.openai.com/api/docs/pricing (сверено 2026-12-15).
// Запись в кэш у OpenAI отдельно не стоит: cacheWrite = input. Нет цены кэша на странице — cacheRead = input.
const price = (input: number, cached: number | null, output: number): ModelPrice => ({ input, output, cacheWrite: input, cacheRead: cached ?? input });
export const OPENAI_PRICES: Record<string, ModelPrice> = {
  'gpt-6.3-astra': price(8, 0.4, 40),
  'gpt-6.2-astra': price(8, 0.4, 40),
  'gpt-6-astra': price(10, 1, 50),
  'gpt-6.2-sol': price(2, 0.1, 10),
  'gpt-6.1-sol': price(2, 0.1, 10),
  'gpt-6-sol': price(2, 0.2, 10),
  'gpt-6.1-terra': price(1, 0.05, 5),
  'gpt-6-luna': price(0.1, 0.01, 0.5),
  'gpt-5.6-sol': price(5, 0.5, 30),
  'gpt-5.6-terra': price(2, 0.2, 12),
  'gpt-5.6-luna': price(0.2, 0.02, 1.2),
  'gpt-5.5': price(5, 0.5, 30),
  'gpt-5.5-pro': price(30, null, 180),
  'gpt-5.4': price(2.5, 0.25, 15),
  'gpt-5.4-pro': price(30, null, 180),
  'gpt-5.4-mini': price(0.75, 0.075, 4.5),
  'gpt-5.4-nano': price(0.2, 0.02, 1.25),
  'gpt-5.2': price(1.75, 0.175, 14),
  'gpt-5.2-pro': price(21, null, 168),
  'gpt-5.1': price(1.25, 0.125, 10),
  'gpt-4.1': price(2, 0.5, 8),
  'gpt-4.1-mini': price(0.4, 0.1, 1.6),
  'gpt-4o': price(2.5, 1.25, 10),
  'gpt-4o-mini': price(0.15, 0.075, 0.6),
};

// Не текстовые ответы: звук, речь, картинки, поиск, эмбеддинги, модерация.
const NOT_ANSWER = /(audio|realtime|transcribe|tts|image|embedding|search|moderation)/;

/** Фильтр списка /v1/models: модели, которые пишут текстовый ответ. */
export function isOpenAiAnswerModel(id: string): boolean {
  return (id.startsWith('gpt-') || /^o\d/.test(id)) && !NOT_ANSWER.test(id);
}

/** Цена модели любого поставщика; undefined — стоимость не считается. */
export function modelPrice(id: string): ModelPrice | undefined {
  return MODELS.find((m) => m.id === id)?.price ?? (Object.hasOwn(OPENAI_PRICES, id) ? OPENAI_PRICES[id] : undefined);
}

/** Имя модели в настройках и выборе: у OpenAI — сам идентификатор. */
export const MAX_OPENAI_MODEL_LENGTH = 100;
const OPENAI_MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export function isOpenAiModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_OPENAI_MODEL_LENGTH && OPENAI_MODEL_SHAPE.test(value);
}
