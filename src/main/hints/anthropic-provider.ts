import { MODELS } from '../../shared/llm';
import { LlmError, type LlmCredential, type LlmProvider, type LlmRequest, type LlmResult, type LlmUsage } from './llm-provider';
import { SseParser } from './sse';
import { journal } from '../journal';

const API_BASE = 'https://api.anthropic.com';
const API_VERSION = '2023-06-01';
const MAX_RETRY_WAIT_MS = 10_000;
const DEFAULT_RETRY_WAIT_MS = 1000;
const IDLE_TIMEOUT_MS = 30_000;
// Грубо для кириллицы: сервер не сообщил выход у оборванного ответа, а деньги за него всё равно списаны.
const CHARS_PER_TOKEN_ESTIMATE = 3;

interface WireUsage {
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
}

const count = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback);

function mergeUsage(usage: LlmUsage, wire: WireUsage | undefined): void {
  if (!wire) return;
  usage.inputTokens = count(wire.input_tokens, usage.inputTokens);
  usage.cacheWriteTokens = count(wire.cache_creation_input_tokens, usage.cacheWriteTokens);
  usage.cacheReadTokens = count(wire.cache_read_input_tokens, usage.cacheReadTokens);
  usage.outputTokens = count(wire.output_tokens, usage.outputTokens);
}

/** Адрес зашит. Тестовый сервер подставляется только при LP_E2E=1, только с этого компьютера и не в собранном приложении. */
export function resolveApiBase(env: Record<string, string | undefined>, isPackaged: boolean): string {
  if (isPackaged || env.LP_E2E !== '1' || !env.LP_API_BASE) return API_BASE;
  try {
    const url = new URL(env.LP_API_BASE);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.origin : API_BASE;
  } catch {
    return API_BASE;
  }
}

export function toAnthropicBody(req: LlmRequest): Record<string, unknown> {
  const thinking = MODELS.find((m) => m.id === req.model)?.thinking;
  const cacheMark = req.cacheSystem ? { cache_control: { type: 'ephemeral' } } : {};
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    stream: true,
    // Размышления считаются в max_tokens и задерживают первый токен: на уроке важнее скорость.
    ...(thinking ? { thinking } : {}),
    output_config: { effort: 'low' },
    // Точка кэша одна, на последнем блоке system: промпт и конспект; реплики и вопрос идут в messages, после неё.
    system: req.notes
      ? [
          { type: 'text', text: req.system },
          { type: 'text', text: req.notes, ...cacheMark },
        ]
      : [{ type: 'text', text: req.system, ...cacheMark }],
    messages: req.messages.map((m) => ({
      role: m.role,
      content: m.imageJpegBase64
        ? [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: m.imageJpegBase64 } },
            { type: 'text', text: m.text },
          ]
        : m.text,
    })),
  };
}

export function retryWaitMs(header: string | null): number {
  if (header === null) return DEFAULT_RETRY_WAIT_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? DEFAULT_RETRY_WAIT_MS : Math.max(0, date - Date.now());
}

function statusError(status: number, retryAfter: string | null): LlmError {
  if (status === 401 || status === 403) return new LlmError('bad-key');
  if (status === 429 || status === 529) {
    const waitMs = retryWaitMs(retryAfter);
    const after = retryAfter === null ? undefined : Math.ceil(waitMs / 1000);
    return new LlmError(status === 429 ? 'rate-limited' : 'overloaded', after, waitMs);
  }
  if (status >= 500) return new LlmError('server');
  return new LlmError('bad-request');
}

function streamErrorCode(type: unknown): 'rate-limited' | 'overloaded' | 'bad-key' | 'bad-request' | 'server' {
  if (type === 'rate_limit_error') return 'rate-limited';
  if (type === 'overloaded_error') return 'overloaded';
  if (type === 'authentication_error' || type === 'permission_error') return 'bad-key';
  if (type === 'invalid_request_error' || type === 'not_found_error') return 'bad-request';
  return 'server';
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface Options {
  baseUrl: string;
  idleTimeoutMs?: number;
}

/** Прямой POST на /v1/messages. Запрос живёт только в main: сессия renderer закрыта для сети. */
export function createAnthropicProvider({ baseUrl, idleTimeoutMs = IDLE_TIMEOUT_MS }: Options): LlmProvider {
  async function attempt(req: LlmRequest, cred: LlmCredential, signal: AbortSignal, onText: (t: string) => void, emitted: { any: boolean }, onUsage?: (usage: LlmUsage) => void): Promise<LlmResult> {
    const usage: LlmUsage = { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
    let usageSeen = false;
    let outputReported = false;
    let chars = 0;
    // Один таймер на ожидание заголовков и каждого куска: молчание дольше предела — обрыв, а не вечное «Думаю…».
    const idle = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), idleTimeoutMs);
    };
    touch();
    try {
      const response = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-api-key': cred.value,
          'anthropic-version': API_VERSION,
        },
        body: JSON.stringify(toAnthropicBody(req)),
        signal: AbortSignal.any([signal, idle.signal]),
        // Перенаправление унесло бы ключ на другой адрес.
        redirect: 'error',
      });
      if (!response.ok) {
        // Тело ответа не читаем: в сообщения об ошибках оно не идёт.
        await response.body?.cancel().catch(() => undefined);
        journal.warn('anthropic', `http-${response.status}`);
        throw statusError(response.status, response.headers.get('retry-after'));
      }
      if (!response.body) throw new LlmError('interrupted');

      const parser = new SseParser();
      const decoder = new TextDecoder('utf-8');
      const reader = response.body.getReader();
      let truncated = false;
      let finished = false;
      for (;;) {
        touch();
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) {
          let data: { delta?: { type?: string; text?: string; stop_reason?: string }; error?: { type?: unknown }; message?: { usage?: WireUsage }; usage?: WireUsage };
          try {
            data = JSON.parse(event.data) as typeof data;
          } catch {
            continue;
          }
          if (event.event === 'content_block_delta' && data.delta?.type === 'text_delta' && data.delta.text) {
            emitted.any = true;
            chars += data.delta.text.length;
            onText(data.delta.text);
          } else if (event.event === 'message_start') {
            mergeUsage(usage, data.message?.usage);
            usageSeen ||= data.message?.usage !== undefined;
          } else if (event.event === 'message_delta') {
            mergeUsage(usage, data.usage);
            usageSeen ||= data.usage !== undefined;
            outputReported ||= data.usage?.output_tokens !== undefined;
            if (data.delta?.stop_reason === 'refusal') throw new LlmError('refused');
            if (data.delta?.stop_reason === 'max_tokens') truncated = true;
          } else if (event.event === 'message_stop') {
            finished = true;
          } else if (event.event === 'error') {
            throw new LlmError(streamErrorCode(data.error?.type), undefined, DEFAULT_RETRY_WAIT_MS);
          }
        }
        if (finished) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      if (!finished) throw new LlmError('interrupted');
      return { truncated };
    } catch (error) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (error instanceof LlmError) throw error;
      // Что бы ни случилось в fetch, наружу уходит только код: текст ошибки может содержать значение заголовка.
      throw new LlmError(emitted.any || idle.signal.aborted ? 'interrupted' : 'network');
    } finally {
      clearTimeout(timer);
      // И у отменённого ответа: сервер уже начал считать, деньги списаны.
      if (usageSeen) {
        if (!outputReported) usage.outputTokens = Math.max(usage.outputTokens, Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE));
        onUsage?.(usage);
      }
    }
  }

  return {
    async stream(req, cred, signal, onText, onUsage) {
      const emitted = { any: false };
      try {
        return await attempt(req, cred, signal, onText, emitted, onUsage);
      } catch (error) {
        const retryable = error instanceof LlmError && (error.code === 'rate-limited' || error.code === 'overloaded');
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
