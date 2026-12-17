import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeAnthropic, textDelta, type FakeAnthropic, type Script } from '../../../e2e/fake-anthropic';
import { MODELS } from '../../shared/llm';
import { createAnthropicProvider, resolveApiBase, toAnthropicBody } from './anthropic-provider';
import { LlmError, type LlmCredential, type LlmRequest } from './llm-provider';

const API_KEY = 'sk-fake-provider-test-0123456789';
const cred: LlmCredential = { kind: 'api-key', value: API_KEY };
const request: LlmRequest = { model: 'm', maxTokens: 800, system: 's', cacheSystem: true, messages: [{ role: 'user', text: 'q' }] };

let server: FakeAnthropic;
beforeEach(async () => {
  server = await startFakeAnthropic();
});
afterEach(() => server.close());

async function run(script: Script[], options: { idleTimeoutMs?: number; signal?: AbortSignal; req?: LlmRequest; cred?: LlmCredential } = {}) {
  server.queue(...script);
  const provider = createAnthropicProvider({ baseUrl: server.url, ...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}) });
  let text = '';
  const signal = options.signal ?? new AbortController().signal;
  try {
    const result = await provider.stream(options.req ?? request, options.cred ?? cred, signal, (t) => (text += t));
    return { text, result, error: null as unknown };
  } catch (error) {
    return { text, result: null, error };
  }
}

const codeOf = (error: unknown) => (error instanceof LlmError ? error.code : String(error));

describe('думание и усилие по моделям (справочник Claude API, 2026-11-03)', () => {
  it.each([
    ['claude-haiku-5-5', { type: 'disabled' }],
    ['claude-sonnet-5-5', { type: 'between_tools' }],
    // Opus 5.5 отвечает 400 и на disabled, и на between_tools: поле не отправляется.
    ['claude-opus-5-5', undefined],
  ])('%s', (model, thinking) => {
    // Число не совпадает с тем, что стоит в общей заготовке запроса: тест проверяет передачу, а не повтор заготовки.
    const body = toAnthropicBody({ ...request, model, maxTokens: 1234 });
    expect(body.thinking).toEqual(thinking);
    expect(body.output_config).toEqual({ effort: 'low' });
    expect(body.max_tokens).toBe(1234);
  });

  it('подпись Opus 5.5 предупреждает об обрезке', () => {
    expect(MODELS.find((m) => m.id === 'claude-opus-5-5')?.note).toContain('обрезаться');
  });
});

describe('успешный поток', () => {
  it('настоящий поток: ping и блок thinking с подписью до текста, в onText только текст', async () => {
    const seen: string[] = [];
    server.queue({ thinking: true, chunks: ['Отв', 'ет'] });
    const provider = createAnthropicProvider({ baseUrl: server.url });
    const result = await provider.stream(request, cred, new AbortController().signal, (t) => seen.push(t));
    expect(seen).toEqual(['Отв', 'ет']);
    expect(result).toEqual({ truncated: false });
  });

  it('дельты не текстового вида с полем text в ответ не попадают: только text_delta', async () => {
    const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const delta = (payload: Record<string, unknown>) => event('content_block_delta', { type: 'content_block_delta', index: 0, delta: payload });
    const stream = [
      event('message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', content: [] } }),
      event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      delta({ type: 'thinking_delta', thinking: 'мысль', text: 'УТЕЧКА-1' }),
      delta({ type: 'input_json_delta', partial_json: '{}', text: 'УТЕЧКА-2' }),
      delta({ type: 'signature_delta', signature: 'c2ln', text: 'УТЕЧКА-3' }),
      delta({ text: 'УТЕЧКА-4' }),
      delta({ type: 'text_delta', text: 'Настоящий текст' }),
      event('content_block_stop', { type: 'content_block_stop', index: 0 }),
      event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }),
      event('message_stop', { type: 'message_stop' }),
    ].join('');
    const { text, error } = await run([{ rawBytes: [Buffer.from(stream)] }]);
    expect(error).toBeNull();
    expect(text).toBe('Настоящий текст');
  });

  it('POST на /v1/messages с нужными заголовками, текст приходит кусками', async () => {
    const { text, result } = await run([{ chunks: ['При', 'вет'] }]);
    expect(text).toBe('Привет');
    expect(result).toEqual({ truncated: false });
    const seen = server.requests[0];
    expect(seen?.path).toBe('/v1/messages');
    expect(seen?.headers['x-api-key']).toBe(API_KEY);
    expect(seen?.headers['anthropic-version']).toBe('2023-06-01');
    expect(seen?.body.stream).toBe(true);
  });

  it('медленный поток доходит целиком', async () => {
    const { text, error } = await run([{ chunks: ['а', 'б', 'в'], chunkDelayMs: 120 }], { idleTimeoutMs: 1000 });
    expect(error).toBeNull();
    expect(text).toBe('абв');
  });

  it('буква UTF-8, разрезанная границей пакета, не портится', async () => {
    const whole = Buffer.from(`${textDelta('Ёж')}event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    const cut = whole.indexOf(Buffer.from('Ё')) + 1;
    const { text, error } = await run([{ rawBytes: [whole.subarray(0, cut), whole.subarray(cut)], chunkDelayMs: 30 }]);
    expect(error).toBeNull();
    expect(text).toBe('Ёж');
  });

  it('предел длины отмечается, а отказ модели — ошибка', async () => {
    expect((await run([{ chunks: ['a'], stopReason: 'max_tokens' }])).result).toEqual({ truncated: true });
    expect(codeOf((await run([{ chunks: [], stopReason: 'refusal' }])).error)).toBe('refused');
  });
});

describe('ошибки HTTP', () => {
  it('401: код без подробностей, ни ключа, ни заголовков, хотя сервер их вернул в теле', async () => {
    const { error } = await run([{ status: 401, echoHeaders: true }]);
    expect(codeOf(error)).toBe('bad-key');
    const dump = `${String(error)} ${(error as Error).message} ${(error as Error).stack} ${JSON.stringify(error)}`;
    expect(dump).not.toContain(API_KEY);
    expect(dump).not.toContain('x-api-key');
    expect(server.requests).toHaveLength(1);
  });

  it('429 с retry-after в пределах 10 с: один повтор после паузы', async () => {
    const started = Date.now();
    const { text, error } = await run([{ status: 429, headers: { 'retry-after': '1' } }, { chunks: ['ок'] }]);
    expect(error).toBeNull();
    expect(text).toBe('ок');
    expect(server.requests).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
  });

  it('429 с retry-after ровно 10 с ждёт, и ожидание можно отменить', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const { error } = await run([{ status: 429, headers: { 'retry-after': '10' } }], { signal: controller.signal });
    expect((error as Error).name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(server.requests).toHaveLength(1);
  });

  it('429 с retry-after за пределами 10 с: повтора нет, срок известен', async () => {
    const { error } = await run([{ status: 429, headers: { 'retry-after': '11' } }]);
    expect(codeOf(error)).toBe('rate-limited');
    expect((error as LlmError).retryAfterSec).toBe(11);
    expect(server.requests).toHaveLength(1);
  });

  it('повтор только один: второй отказ становится ошибкой', async () => {
    const { error } = await run([{ status: 429, headers: { 'retry-after': '0' } }, { status: 429, headers: { 'retry-after': '0' } }, { chunks: ['не дойдёт'] }]);
    expect(codeOf(error)).toBe('rate-limited');
    expect(server.requests).toHaveLength(2);
  });

  it('529: тот же один повтор; за пределами 10 с — ошибка со сроком', async () => {
    const ok = await run([{ status: 529, headers: { 'retry-after': '0' } }, { chunks: ['ок'] }]);
    expect(ok.text).toBe('ок');
    const far = await run([{ status: 529, headers: { 'retry-after': '60' } }]);
    expect(codeOf(far.error)).toBe('overloaded');
    expect((far.error as LlmError).retryAfterSec).toBe(60);
  });

  it('500 и 400: без повтора, свой код', async () => {
    expect(codeOf((await run([{ status: 500 }])).error)).toBe('server');
    expect(server.requests).toHaveLength(1);
    expect(codeOf((await run([{ status: 400 }])).error)).toBe('bad-request');
    expect(server.requests).toHaveLength(2);
  });

  it('перенаправление не выполняется: ключ не уходит на другой адрес', async () => {
    const other = await startFakeAnthropic();
    try {
      const { error } = await run([{ status: 307, headers: { location: `${other.url}/v1/messages` } }]);
      expect(codeOf(error)).toBe('network');
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });
});

describe('сбои потока и сети', () => {
  it('обрыв посреди ответа: полученный текст остаётся, ошибка interrupted', async () => {
    const { text, error } = await run([{ chunks: ['нач', 'ало'], abort: true, chunkDelayMs: 20 }]);
    expect(text).toBe('начало');
    expect(codeOf(error)).toBe('interrupted');
  });

  it('поток закончился без message_stop — тоже обрыв', async () => {
    const { error } = await run([{ rawBytes: [Buffer.from(textDelta('a'))] }]);
    expect(codeOf(error)).toBe('interrupted');
  });

  it('зависший поток: предел молчания даёт ошибку, а не вечное ожидание', async () => {
    const { text, error } = await run([{ chunks: ['a'], stall: true }], { idleTimeoutMs: 150 });
    expect(text).toBe('a');
    expect(codeOf(error)).toBe('interrupted');
  });

  it('нет сети: код network, без текста системы', async () => {
    const url = server.url;
    await server.close();
    const provider = createAnthropicProvider({ baseUrl: url });
    const error = await provider.stream(request, cred, new AbortController().signal, () => undefined).catch((e: unknown) => e);
    expect(codeOf(error)).toBe('network');
    expect((error as Error).message).toBe('network');
    server = await startFakeAnthropic();
  });

  it('ключ с недопустимым символом: ошибка fetch со значением заголовка наружу не выходит', async () => {
    const badKey = 'sk-bad\nkey-value';
    const { error } = await run([], { cred: { kind: 'api-key', value: badKey } });
    expect(codeOf(error)).toBe('network');
    expect(`${String(error)} ${(error as Error).stack}`).not.toContain('key-value');
  });

  it('overloaded внутри потока до первого токена — повтор; после текста — обрыв без дублей', async () => {
    const early = await run([{ chunks: [], streamError: 'overloaded_error' }, { chunks: ['ок'] }]);
    expect(early.text).toBe('ок');
    const late = await run([{ chunks: ['часть'], streamError: 'overloaded_error' }, { chunks: ['не должно прийти'] }]);
    expect(late.text).toBe('часть');
    expect(codeOf(late.error)).toBe('interrupted');
  });

  it('отмена рвёт соединение: сервер это видит, полученное остаётся', async () => {
    const controller = new AbortController();
    server.queue({ chunks: ['a'], stall: true });
    const provider = createAnthropicProvider({ baseUrl: server.url });
    let text = '';
    const error = await provider
      .stream(request, cred, controller.signal, (t) => {
        text += t;
        controller.abort();
      })
      .catch((e: unknown) => e);
    expect((error as Error).name).toBe('AbortError');
    expect(text).toBe('a');
    await expect.poll(() => server.requests[0]?.aborted).toBe(true);
  });
});

describe('resolveApiBase', () => {
  const real = 'https://api.anthropic.com';
  const test127 = 'http://127.0.0.1:5000';
  it('без LP_E2E адрес зашит, LP_API_BASE не действует', () => {
    expect(resolveApiBase({}, false)).toBe(real);
    expect(resolveApiBase({ LP_API_BASE: test127 }, false)).toBe(real);
    expect(resolveApiBase({ LP_E2E: '0', LP_API_BASE: test127 }, false)).toBe(real);
  });
  it('при LP_E2E=1 — только этот компьютер', () => {
    expect(resolveApiBase({ LP_E2E: '1', LP_API_BASE: test127 }, false)).toBe(test127);
    expect(resolveApiBase({ LP_E2E: '1', LP_API_BASE: 'http://evil.example:5000' }, false)).toBe(real);
    expect(resolveApiBase({ LP_E2E: '1', LP_API_BASE: 'мусор' }, false)).toBe(real);
    expect(resolveApiBase({ LP_E2E: '1' }, false)).toBe(real);
  });
  it('в собранном приложении не действует никогда', () => {
    expect(resolveApiBase({ LP_E2E: '1', LP_API_BASE: test127 }, true)).toBe(real);
  });
});

describe('usage и кэш', () => {
  const USAGE = { input_tokens: 40, cache_creation_input_tokens: 3000, cache_read_input_tokens: 7, output_tokens: 1 };

  it('конспект отдельным блоком system с точкой кэша, промпт перед ним', () => {
    const body = toAnthropicBody({ ...request, notes: 'КОНСПЕКТ' });
    expect(body.system).toEqual([
      { type: 'text', text: 's' },
      { type: 'text', text: 'КОНСПЕКТ', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('usage из message_start и итоговый выход из message_delta', async () => {
    const provider = createAnthropicProvider({ baseUrl: server.url });
    server.queue({ chunks: ['ответ'], usage: USAGE, outputTokens: 321 });
    const seen: unknown[] = [];
    await provider.stream(request, cred, new AbortController().signal, () => undefined, (u) => seen.push({ ...u }));
    expect(seen).toEqual([{ inputTokens: 40, cacheWriteTokens: 3000, cacheReadTokens: 7, outputTokens: 321 }]);
  });

  it('обрыв: списанное всё равно считается, выход оценён по тексту', async () => {
    const provider = createAnthropicProvider({ baseUrl: server.url });
    server.queue({ chunks: ['123456789'], usage: USAGE, chunkDelayMs: 40, abort: true });
    const seen: { outputTokens: number; inputTokens: number }[] = [];
    await provider.stream(request, cred, new AbortController().signal, () => undefined, (u) => seen.push({ ...u })).catch(() => undefined);
    expect(seen[0]?.inputTokens).toBe(40);
    expect(seen[0]?.outputTokens).toBe(3);
  });
});
