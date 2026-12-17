import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeOpenAi, type FakeOpenAi, type ResponsesScript } from '../../../e2e/fake-openai';
import { installJournal, type Journal } from '../journal';
import { LlmError, type LlmCredential, type LlmRequest, type LlmUsage } from './llm-provider';
import { createOpenAiProvider, listModels, resolveOpenAiBase, toResponsesBody } from './openai-provider';

const KEY = 'sk-fake-openai-provider-test-0123';
const cred: LlmCredential = { kind: 'api-key', value: KEY };
const request: LlmRequest = { model: 'gpt-6-luna', maxTokens: 800, system: 'промпт', cacheSystem: true, notes: '<notes>\nконспект\n</notes>', messages: [{ role: 'user', text: 'вопрос' }] };

let server: FakeOpenAi;
const warnings: string[] = [];
beforeEach(async () => {
  server = await startFakeOpenAi();
  warnings.length = 0;
  const sink: Journal = { log: (_level, module, code, message) => warnings.push([module, code, message ?? ''].join(' ')), flush: async () => undefined, flushSync: () => undefined, read: async () => '', pending: () => 0, dir: '' };
  installJournal(sink);
});
afterEach(async () => {
  installJournal(null);
  await server.close();
});

async function run(scripts: ResponsesScript[], options: { plan?: boolean; req?: LlmRequest; signal?: AbortSignal; idleTimeoutMs?: number } = {}) {
  server.queue(...scripts);
  const provider = createOpenAiProvider({ baseUrl: server.url, plan: options.plan ?? false, ...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}) });
  let text = '';
  const usage: LlmUsage[] = [];
  try {
    const result = await provider.stream(options.req ?? request, cred, options.signal ?? new AbortController().signal, (t) => (text += t), (u) => usage.push({ ...u }));
    return { text, result, error: null as unknown, usage };
  } catch (error) {
    return { text, result: null, error, usage };
  }
}
const codeOf = (error: unknown) => (error instanceof LlmError ? error.code : String(error));

describe('тело Responses API', () => {
  it('ключ: model, instructions, input массивом, stream, store:false, max_output_tokens', () => {
    expect(toResponsesBody(request, false)).toEqual({
      model: 'gpt-6-luna',
      instructions: 'промпт\n\n<notes>\nконспект\n</notes>',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'вопрос' }] }],
      stream: true,
      store: false,
      max_output_tokens: 800,
    });
  });

  it('снимок — input_image с data URL перед текстом', () => {
    const body = toResponsesBody({ ...request, messages: [{ role: 'user', text: 'что на экране', imageJpegBase64: 'QUJD' }] }, false) as { input: { content: unknown[] }[] };
    expect(body.input[0]!.content).toEqual([
      { type: 'input_image', image_url: 'data:image/jpeg;base64,QUJD' },
      { type: 'input_text', text: 'что на экране' },
    ]);
  });

  it('подписка: запрещённых полей нет, длина только просьбой в промпте', () => {
    const body = toResponsesBody(request, true) as Record<string, unknown>;
    for (const field of ['max_output_tokens', 'temperature', 'top_p', 'metadata', 'user', 'truncation', 'previous_response_id']) expect(body).not.toHaveProperty(field);
    expect(body).toMatchObject({ stream: true, store: false, instructions: expect.any(String) as unknown });
    expect(Array.isArray(body.input)).toBe(true);
  });
});

describe('поток OpenAI', () => {
  it('текст по response.output_text.delta, успех по response.completed, ключ в Authorization', async () => {
    const { text, result, error } = await run([{ chunks: ['При', 'вет'] }]);
    expect(error).toBeNull();
    expect(text).toBe('Привет');
    expect(result).toEqual({ truncated: false });
    const [sent] = server.responses();
    expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(sent!.json()).toMatchObject({ model: 'gpt-6-luna', stream: true, store: false, max_output_tokens: 800 });
  });

  it('usage: кэш вычитается из ввода и считается отдельно', async () => {
    const { usage } = await run([{ chunks: ['a'], usage: { input_tokens: 1000, cached_tokens: 600, output_tokens: 50 } }]);
    expect(usage).toEqual([{ inputTokens: 400, cacheWriteTokens: 0, cacheReadTokens: 600, outputTokens: 50 }]);
  });

  it('обрыв без response.completed — interrupted', async () => {
    const { text, error } = await run([{ chunks: ['начало'], chunkDelayMs: 30, abort: true }]);
    expect(text).toBe('начало');
    expect(codeOf(error)).toBe('interrupted');
  });

  it('response.incomplete по пределу длины — truncated', async () => {
    const { result } = await run([{ chunks: ['длинн'], incomplete: 'max_output_tokens' }]);
    expect(result).toEqual({ truncated: true });
  });

  it('response.failed — ошибка кодом', async () => {
    const { error } = await run([{ chunks: [], failed: 'server_error' }]);
    expect(codeOf(error)).toBe('server');
  });

  it.each([
    [401, 'bad-key'],
    [500, 'server'],
    [503, 'server'],
    [404, 'bad-request'],
  ])('HTTP %i — %s; в журнале openai http-<status>, тело не пишется', async (status, code) => {
    const { error } = await run([{ status, body: '{"error":{"message":"секретное тело ответа","code":"x"}}' }]);
    expect(codeOf(error)).toBe(code);
    expect(warnings).toContain(`openai http-${status} `);
    expect(warnings.join('\n')).not.toContain('секретное');
  });

  it('429 — один повтор, затем rate-limited с секундами из retry-after', async () => {
    const limited = { status: 429, headers: { 'retry-after': '0' }, body: '{"error":{"code":"rate_limit_exceeded"}}' };
    const { error } = await run([limited, limited]);
    expect(codeOf(error)).toBe('rate-limited');
    expect(server.responses()).toHaveLength(2);
  });

  it('429 insufficient_quota — нет денег на счёте: bad-request без повтора', async () => {
    const { error } = await run([{ status: 429, body: '{"error":{"code":"insufficient_quota","type":"insufficient_quota"}}' }]);
    expect(codeOf(error)).toBe('bad-request');
    expect(server.responses()).toHaveLength(1);
  });

  it('нет сети — network, и ключ не попадает в текст ошибки', async () => {
    const url = server.url;
    await server.close();
    const provider = createOpenAiProvider({ baseUrl: url, plan: false });
    const error = await provider.stream(request, cred, new AbortController().signal, () => undefined).catch((e: unknown) => e);
    expect(codeOf(error)).toBe('network');
    expect(`${String(error)} ${(error as Error).stack}`).not.toContain(KEY);
    server = await startFakeOpenAi();
  });

  it('зависший поток — interrupted по таймеру тишины', async () => {
    const { error } = await run([{ chunks: ['а'], stall: true }], { idleTimeoutMs: 150 });
    expect(codeOf(error)).toBe('interrupted');
  });

  it('отмена — AbortError, а не код', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const { error } = await run([{ chunks: ['а'], stall: true }], { signal: controller.signal });
    expect((error as Error).name).toBe('AbortError');
  });

  it('ключ: 400 из-за картинки — imageRejected без текста', async () => {
    const withImage = { ...request, messages: [{ role: 'user' as const, text: 'q', imageJpegBase64: 'QUJD' }] };
    const { result, error } = await run([{ status: 400, body: '{"error":{"code":"invalid_value","param":"input[0].content[0].image_url","type":"invalid_request_error"}}' }], { req: withImage });
    expect(error).toBeNull();
    expect(result).toEqual({ truncated: false, imageRejected: true });
  });

  it('подписка: лимит, недопуск, выход, неподдерживаемая картинка — коды; журнал chatgpt', async () => {
    const limit = await run([{ status: 429, body: '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}' }], { plan: true });
    expect(codeOf(limit.error)).toBe('usage-limit');
    expect(server.responses()).toHaveLength(1);
    const denied = await run([{ status: 403, body: '{"error":{"code":"subscription_sharing_user_not_eligible"}}' }], { plan: true });
    expect(codeOf(denied.error), 'R12.10: OpenAI не пускает программу или подписку').toBe('not-eligible');
    const region = await run([{ status: 403, body: '{"detail":"Forbidden"}' }], { plan: true });
    expect(codeOf(region.error)).toBe('not-eligible');
    const failed = await run([{ chunks: ['а'], failed: 'subscription_sharing_user_not_eligible' }], { plan: true });
    expect(codeOf(failed.error)).toBe('not-eligible');
    const out = await run([{ status: 401, body: '{"detail":"Unauthorized"}' }], { plan: true });
    expect(codeOf(out.error)).toBe('signed-out');
    const image = await run([{ status: 400, body: '{"error":{"code":"subscription_sharing_unsupported_capability","param":"input"}}' }], { plan: true, req: { ...request, messages: [{ role: 'user', text: 'q', imageJpegBase64: 'QUJD' }] } });
    expect(image.result).toEqual({ truncated: false, imageRejected: true });
    expect(warnings).toContain('chatgpt http-429 ');
  });
});

describe('список моделей', () => {
  it('по ключу: только модели ответов, рекомендованные впереди', async () => {
    server.setModels(['gpt-4o', 'gpt-transcribe', 'text-embedding-3-small', 'gpt-6.1-terra', 'gpt-6-luna', 'dall-e-3']);
    const models = await listModels(server.url, cred, false, new AbortController().signal);
    expect(models.map((m) => m.id)).toEqual(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-4o']);
    const [sent] = server.requests.filter((r) => r.url === '/v1/models');
    expect(sent!.method).toBe('GET');
    expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('неверный ключ — bad-key', async () => {
    server.setModels({ status: 401 });
    const error = await listModels(server.url, cred, false, new AbortController().signal).catch((e: unknown) => e);
    expect(codeOf(error)).toBe('bad-key');
  });
});

describe('адрес OpenAI', () => {
  it('подставной только при LP_E2E=1, на 127.0.0.1 и не в упаковке', () => {
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://127.0.0.1:5000' }, false)).toBe('http://127.0.0.1:5000');
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://127.0.0.1:5000' }, true)).toBe('https://api.openai.com');
    expect(resolveOpenAiBase({ LP_OPENAI_BASE: 'http://127.0.0.1:5000' }, false)).toBe('https://api.openai.com');
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://evil.example' }, false)).toBe('https://api.openai.com');
  });
});
