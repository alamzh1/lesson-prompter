import type { HintErrorCode } from '../../shared/ipc';

export interface LlmMessage {
  role: 'user' | 'assistant';
  text: string;
  imageJpegBase64?: string;
}

/** Учётку подставляет роутер источника: в запросе её нет, и в журнал или тест с запросом она не попадёт. */
export interface LlmRequest {
  model: string;
  maxTokens: number;
  system: string;
  /** Системный промпт не меняется в течение урока: провайдер может его кэшировать. */
  cacheSystem: boolean;
  /** Блок с конспектом: идёт после промпта, и точка кэша ставится на него. Всё изменчивое — только в messages. */
  notes?: string;
  messages: LlmMessage[];
}

export interface LlmResult {
  /** Ответ упёрся в предел длины. */
  truncated: boolean;
  /** Модель не приняла картинку: текста нет, сервис повторяет запрос без снимка. */
  imageRejected?: boolean;
}

/** api-key — ключ (Anthropic в x-api-key, OpenAI в Authorization); bearer — токен входа ChatGPT. */
export interface LlmCredential {
  kind: 'api-key' | 'bearer';
  value: string;
}

/** Сколько токенов насчитал сервер. У оборванного ответа выход оценён по тексту: сервер шлёт его только в конце. */
export interface LlmUsage {
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface LlmProvider {
  stream(req: LlmRequest, cred: LlmCredential, signal: AbortSignal, onText: (t: string) => void, onUsage?: (usage: LlmUsage) => void): Promise<LlmResult>;
}

/** Без текста сервера и причины: сообщение ошибки не должно унести ни заголовки, ни ключ. */
export class LlmError extends Error {
  /** waitMs — сколько ждать перед единственным повтором; retryAfterSec — что сказал сервер, для текста в статусе. */
  constructor(readonly code: HintErrorCode, readonly retryAfterSec?: number, readonly waitMs?: number) {
    super(code);
    this.name = 'LlmError';
  }
}
