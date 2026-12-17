// Ответы через OpenAI Responses API: POST /v1/responses потоком. Два режима с одним телом:
// ключ API (plan: false) и подписка ChatGPT (plan: true, токен входа, без запрещённых для неё полей).
// Документация: developers.openai.com — Responses API, input_image; для подписки — siwc-research.md.

import { isOpenAiAnswerModel, RECOMMENDED_OPENAI_MODELS } from '../../shared/llm';
import type { HintErrorCode } from '../../shared/ipc';
import { LlmError, type LlmCredential, type LlmProvider, type LlmRequest, type LlmResult, type LlmUsage } from './llm-provider';
import { retryWaitMs, sleep } from './anthropic-provider';
import { SseParser } from './sse';
import { journal } from '../journal';
import { resolveOpenAiBase } from '../stt/openai';

export { resolveOpenAiBase };

const IDLE_TIMEOUT_MS = 30_000;
const MAX_RETRY_WAIT_MS = 10_000;
const DEFAULT_RETRY_WAIT_MS = 1000;
const MODELS_TIMEOUT_MS = 15_000;
// Тело ошибки читается только ради кода и не дальше этого предела; в журнал и сообщения оно не идёт.
const MAX_ERROR_BODY = 16_384;
const CHARS_PER_TOKEN_ESTIMATE = 3;

/** Чистая сборка тела. Конспект идёт в instructions после промпта: неизменная часть впереди, её OpenAI кэширует сам. */
export function toResponsesBody(req: LlmRequest, plan: boolean): Record<string, unknown> {
  return {
    model: req.model,
    instructions: req.notes ? `${req.system}\n\n${req.notes}` : req.system,
    input: req.messages.map((m) => ({
      role: m.role,
      content: [
        ...(m.imageJpegBase64 ? [{ type: 'input_image', image_url: `data:image/jpeg;base64,${m.imageJpegBase64}` }] : []),
        { type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.text },
      ],
    })),
    stream: true,
    store: false,
    // Подписка не принимает max_output_tokens: длину держит только просьба в промпте (R12.9).
    ...(plan ? {} : { max_output_tokens: req.maxTokens }),
  };
}

interface WireError {
  code?: unknown;
  type?: unknown;
  param?: unknown;
}

/** Код ошибки из тела: {error:{code}} или {detail} у подписки. Текст сообщения не берём. */
async function readErrorBody(response: Response): Promise<WireError> {
  try {
    const text = (await response.text()).slice(0, MAX_ERROR_BODY);
    const body = JSON.parse(text) as { error?: WireError };
    return typeof body.error === 'object' && body.error !== null ? body.error : {};
  } catch {
    return {};
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Картинку не приняли: повтор без неё (R12.8). У ключа — 400 про image; у подписки — unsupported_capability. */
function rejectsImage(status: number, error: WireError, hadImage: boolean): boolean {
  if (!hadImage || status !== 400) return false;
  const code = str(error.code);
  if (code === 'subscription_sharing_unsupported_capability') return true;
  return /image/i.test(str(error.param)) || /image/i.test(code);
}

function statusError(status: number, error: WireError, retryAfter: string | null, plan: boolean): LlmError {
  const code = str(error.code).replace(/^subscription_sharing_/, '');
  if (plan) {
    if (code === 'usage_limit_exceeded') return new LlmError('usage-limit');
    // OpenAI не пускает программу, подписку или регион: повтор входа не поможет, нужен другой источник (R12.10).
    if (code === 'user_not_eligible' || code === 'route_not_supported' || code.startsWith('chatpass_v2_')) return new LlmError('not-eligible');
    if (status === 401 || code === 'invalid_user') return new LlmError('signed-out');
    if (status === 403) return new LlmError('not-eligible');
  } else {
    if (status === 401 || status === 403) return new LlmError('bad-key');
    // Нет денег на счёте — не «подождите», а «проверьте баланс»: текст bad-request.
    if (code === 'insufficient_quota') return new LlmError('bad-request');
  }
  if (status === 429) {
    const waitMs = retryAfter === null ? DEFAULT_RETRY_WAIT_MS : retryWaitMs(retryAfter);
    return new LlmError('rate-limited', retryAfter === null ? undefined : Math.ceil(waitMs / 1000), waitMs);
  }
  if (status >= 500) return new LlmError('server');
  return new LlmError('bad-request');
}

function failedCode(code: string, plan: boolean): HintErrorCode {
  const bare = code.replace(/^subscription_sharing_/, '');
  if (plan && bare === 'usage_limit_exceeded') return 'usage-limit';
  if (plan && (bare === 'user_not_eligible' || bare === 'route_not_supported' || bare.startsWith('chatpass_v2_'))) return 'not-eligible';
  if (plan && bare === 'invalid_user') return 'signed-out';
  if (bare === 'rate_limit_exceeded') return 'rate-limited';
  if (bare === 'insufficient_quota') return 'bad-request';
  if (bare === 'invalid_prompt' || bare === 'content_filter') return 'refused';
  return 'server';
}

const authHeader = (cred: LlmCredential) => `Bearer ${cred.value}`;

interface Options {
  baseUrl: string;
  plan: boolean;
  idleTimeoutMs?: number;
}

/** Запрос живёт только в main; перенаправление не выполняется — учётка уходит только на свой хост. */
export function createOpenAiProvider({ baseUrl, plan, idleTimeoutMs = IDLE_TIMEOUT_MS }: Options): LlmProvider {
  const module = plan ? 'chatgpt' : 'openai';

  async function attempt(req: LlmRequest, cred: LlmCredential, signal: AbortSignal, onText: (t: string) => void, emitted: { any: boolean }, onUsage?: (u: LlmUsage) => void): Promise<LlmResult> {
    const usage: LlmUsage = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
    let usageSeen = false;
    let chars = 0;
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleTimeoutMs);
    };
    const readUsage = (wire: unknown) => {
      if (typeof wire !== 'object' || wire === null) return;
      const u = wire as { input_tokens?: unknown; output_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown } };
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const cached = num(u.input_tokens_details?.cached_tokens);
      usage.cacheReadTokens = cached;
      usage.inputTokens = Math.max(0, num(u.input_tokens) - cached);
      usage.outputTokens = num(u.output_tokens);
      usageSeen = true;
    };
    touch();
    try {
      const hadImage = req.messages.some((m) => m.imageJpegBase64 !== undefined);
      const response = await fetch(`${baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: authHeader(cred) },
        body: JSON.stringify(toResponsesBody(req, plan)),
        signal: AbortSignal.any([signal, idle.signal]),
        redirect: 'error',
      });
      if (!response.ok) {
        const error = await readErrorBody(response);
        journal.warn(module, `http-${response.status}`);
        if (rejectsImage(response.status, error, hadImage)) return { truncated: false, imageRejected: true };
        throw statusError(response.status, error, response.headers.get('retry-after'), plan);
      }
      if (!response.body) throw new LlmError('interrupted');

      const parser = new SseParser();
      const decoder = new TextDecoder('utf-8');
      const reader = response.body.getReader();
      let result: LlmResult | null = null;
      for (;;) {
        touch();
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
          let data: { type?: string; delta?: unknown; code?: unknown; error?: { code?: unknown }; response?: { usage?: unknown; error?: { code?: unknown }; incomplete_details?: { reason?: unknown } } };
          try {
            data = JSON.parse(event.data) as typeof data;
          } catch {
            continue;
          }
          const type = data.type ?? event.event;
          if (type === 'response.output_text.delta' && typeof data.delta === 'string' && data.delta !== '') {
            emitted.any = true;
            chars += data.delta.length;
            onText(data.delta);
          } else if (type === 'response.completed') {
            readUsage(data.response?.usage);
            result = { truncated: false };
          } else if (type === 'response.incomplete') {
            readUsage(data.response?.usage);
            const reason = str(data.response?.incomplete_details?.reason);
            if (reason === 'content_filter') throw new LlmError('refused');
            result = { truncated: true };
          } else if (type === 'response.failed') {
            readUsage(data.response?.usage);
            const code = str(data.response?.error?.code);
            journal.warn(module, code === '' ? 'failed' : `failed-${code.replace(/[^a-z0-9_]/gi, '').slice(0, 60)}`);
            throw new LlmError(failedCode(code, plan));
          } else if (type === 'error') {
            const code = str(data.code) || str(data.error?.code);
            throw new LlmError(failedCode(code, plan), undefined, DEFAULT_RETRY_WAIT_MS);
          }
        }
        if (result) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      // Успех только по response.completed (или incomplete): иначе это обрыв.
      if (!result) throw new LlmError('interrupted');
      return result;
    } catch (error) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (error instanceof LlmError) throw error;
      // Наружу только код: текст ошибки fetch может нести значение заголовка.
      throw new LlmError(emitted.any || idle.signal.aborted ? 'interrupted' : 'network');
    } finally {
      clearTimeout(timer);
      if (!usageSeen && chars > 0) {
        // Сервер прислал бы usage в конце; у оборванного ответа выход оцениваем по тексту — деньги списаны.
        usage.outputTokens = Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
        usageSeen = true;
      }
      if (usageSeen) onUsage?.(usage);
    }
  }

  return {
    async stream(req, cred, signal, onText, onUsage) {
      const emitted = { any: false };
      try {
        return await attempt(req, cred, signal, onText, emitted, onUsage);
      } catch (error) {
        const retryable = error instanceof LlmError && error.code === 'rate-limited';
        if (retryable && emitted.any) throw new LlmError('interrupted');
        if (!retryable) throw error;
        const waitMs = error.waitMs ?? DEFAULT_RETRY_WAIT_MS;
        if (waitMs > MAX_RETRY_WAIT_MS) throw error;
        await sleep(waitMs, signal);
        return attempt(req, cred, signal, onText, emitted, onUsage);
      }
    },
  };
}

/** Рекомендованные впереди в своём порядке, остальные по алфавиту. */
function orderModels(ids: string[]): string[] {
  const unique = [...new Set(ids)];
  const recommended = RECOMMENDED_OPENAI_MODELS.filter((id) => unique.includes(id));
  return [...recommended, ...unique.filter((id) => !recommended.includes(id)).sort()];
}

/**
 * Модели аккаунта: GET /v1/models. Ключ — {data:[{id}]} через фильтр isOpenAiAnswerModel;
 * подписка — {models:[{slug, display_name, visibility}]}, только visibility == "list", в порядке сервера.
 */
export async function listModels(baseUrl: string, cred: LlmCredential, plan: boolean, signal: AbortSignal): Promise<{ id: string; label: string }[]> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: { authorization: authHeader(cred), accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]),
      redirect: 'error',
    });
  } catch {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    throw new LlmError('network');
  }
  if (!response.ok) {
    const error = await readErrorBody(response);
    journal.warn(plan ? 'chatgpt' : 'openai', `http-${response.status}`);
    throw statusError(response.status, error, response.headers.get('retry-after'), plan);
  }
  let body: { data?: unknown; models?: unknown };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    throw new LlmError('server');
  }
  if (plan) {
    const list = Array.isArray(body.models) ? (body.models as { slug?: unknown; display_name?: unknown; visibility?: unknown }[]) : [];
    return list.filter((m) => m.visibility === 'list' && typeof m.slug === 'string' && m.slug !== '').map((m) => ({ id: m.slug as string, label: str(m.display_name) || (m.slug as string) }));
  }
  const data = Array.isArray(body.data) ? (body.data as { id?: unknown }[]) : [];
  const ids = data.map((m) => str(m.id)).filter((id) => id !== '' && isOpenAiAnswerModel(id));
  return orderModels(ids).map((id) => ({ id, label: id }));
}
