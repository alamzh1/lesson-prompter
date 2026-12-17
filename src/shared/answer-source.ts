// Откуда берутся ответы. Чистый модуль без Electron: его видят main и renderer.

export type AnswerSource = 'chatgpt' | 'anthropic' | 'openai';
export const ANSWER_SOURCES: readonly AnswerSource[] = ['chatgpt', 'anthropic', 'openai'];
/** Новая установка — подписка ChatGPT; обновление получает 'anthropic' миграцией (у кого был ключ, всё продолжает работать). */
export const DEFAULT_ANSWER_SOURCE: AnswerSource = 'chatgpt';

export function isAnswerSource(value: unknown): value is AnswerSource {
  return ANSWER_SOURCES.includes(value as AnswerSource);
}

export type ChatgptAuthState = 'signed-out' | 'signing-in' | 'signed-in' | 'expired';
export type ChatgptAuthError = 'cancelled' | 'timeout' | 'denied' | 'not-eligible' | 'network' | 'server' | 'bad-response' | 'storage';
/** Что renderer знает о входе: ни токенов, ни client_id. */
export interface ChatgptAuthView {
  state: ChatgptAuthState;
  email?: string;
  error?: ChatgptAuthError;
}

/** Что renderer знает об источнике: готов ли, чем подписан ответ. modelLabel — модель без имени поставщика («Haiku 5.5»). */
export interface AnswerSourceView {
  source: AnswerSource;
  ready: boolean;
  model: string;
  modelLabel: string;
}

/** Имя поставщика в подписи «Claude · Haiku 5.5». */
export const ANSWER_SOURCE_BRAND: Record<AnswerSource, string> = { chatgpt: 'ChatGPT', anthropic: 'Claude', openai: 'OpenAI' };

/** Подпись источника в окне и полоске: «Claude · Haiku 5.5». Модели нет — только поставщик. */
export function answerSourceLabel(view: Pick<AnswerSourceView, 'source' | 'modelLabel'>): string {
  const brand = ANSWER_SOURCE_BRAND[view.source];
  return view.modelLabel === '' ? brand : `${brand} · ${view.modelLabel}`;
}

/** Лимиты подписки и разрешения программ в ChatGPT: единственный внешний адрес, кроме входа, который main открывает в браузере. */
export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';
