import { describe, expect, it } from 'vitest';
import type { AnswerSource, ChatgptAuthView } from '../shared/answer-source';
import { createAnswerRouter, type ChatgptAuthPort } from './answer-router';
import { LlmError, type LlmProvider } from './hints/llm-provider';
import type { SecretsService } from './secrets';
import type { Settings } from './settings';

const provider = (): LlmProvider => ({ stream: async () => ({ truncated: false }) });

function keyStore(initial: string | null): SecretsService & { value: string | null } {
  const store = {
    value: initial,
    setApiKey: (key: string) => {
      store.value = key;
      return null;
    },
    hasApiKey: () => store.value !== null,
    isDamaged: () => false,
    getApiKey: () => store.value,
    deleteApiKey: () => {
      store.value = null;
    },
    encryptionAvailable: () => true,
  };
  return store;
}

function setup(opts: { source?: AnswerSource; anthropicKey?: string | null; openaiKey?: string | null; openaiModel?: string; auth?: ChatgptAuthPort; chatgpt?: LlmProvider; planModels?: { id: string; label: string }[]; openaiModels?: { id: string; label: string }[] } = {}) {
  const live = { answerSource: opts.source ?? 'anthropic', model: 'claude-haiku-5-5', ...(opts.openaiModel ? { openaiModel: opts.openaiModel } : {}) } as Pick<Settings, 'answerSource' | 'model' | 'openaiModel' | 'chatgptModel'>;
  const anthropic = provider();
  const openai = provider();
  const chatgpt = opts.chatgpt ?? provider();
  const planListed: string[] = [];
  const secrets = keyStore(opts.anthropicKey === undefined ? 'sk-ant-fake' : opts.anthropicKey);
  const openaiKey = keyStore(opts.openaiKey === undefined ? null : opts.openaiKey);
  const listed: string[][] = [];
  const router = createAnswerRouter({
    settings: () => live as Settings,
    anthropic,
    openai,
    chatgpt,
    secrets,
    sttKeys: { for: (name) => (name === 'openai' ? openaiKey : keyStore(null)) },
    ...(opts.auth ? { auth: opts.auth } : {}),
    listOpenAiModels: async (cred) => {
      listed.push([cred.value]);
      return opts.openaiModels ?? [
        { id: 'gpt-4o', label: 'gpt-4o' },
        { id: 'gpt-6.1-terra', label: 'gpt-6.1-terra' },
      ];
    },
    listChatgptModels: async (cred) => {
      planListed.push(cred.value);
      return opts.planModels ?? [
        { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
        { id: 'gpt-6-mini', label: 'GPT-6 mini' },
      ];
    },
  });
  return { router, live, anthropic, openai, chatgpt, secrets, openaiKey, listed, planListed };
}

const signal = () => new AbortController().signal;
const codeOf = (error: unknown) => (error instanceof LlmError ? error.code : String(error));

describe('роутер источника ответов', () => {
  it('ключ Anthropic: провайдер Anthropic, учётка api-key, модель Claude, предел токенов можно', async () => {
    const { router, anthropic } = setup();
    const r = await router.resolve(signal());
    expect(r.provider).toBe(anthropic);
    expect(r).toMatchObject({ cred: { kind: 'api-key', value: 'sk-ant-fake' }, model: 'claude-haiku-5-5', maxTokensAllowed: true, source: 'anthropic' });
    expect(router.view()).toEqual({ source: 'anthropic', ready: true, model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' });
  });

  it('ключ OpenAI: тот же ключ, что у распознавания OpenAI; модель из настроек', async () => {
    const { router, openai } = setup({ source: 'openai', openaiKey: 'sk-openai-fake', openaiModel: 'gpt-4o' });
    const r = await router.resolve(signal());
    expect(r.provider).toBe(openai);
    expect(r).toMatchObject({ cred: { kind: 'api-key', value: 'sk-openai-fake' }, model: 'gpt-4o', source: 'openai', maxTokensAllowed: true });
    expect(router.view()).toEqual({ source: 'openai', ready: true, model: 'gpt-4o', modelLabel: 'gpt-4o' });
  });

  it('ключ OpenAI без выбранной модели: resolve берёт список аккаунта, модель вне списка не выбирается', async () => {
    // В списке аккаунта нет первой рекомендованной (gpt-6-luna) — берётся следующая рекомендованная из списка.
    const { router, listed } = setup({ source: 'openai', openaiKey: 'sk-openai-fake' });
    expect((await router.resolve(signal())).model).toBe('gpt-6.1-terra');
    expect((await router.resolve(signal())).model).toBe('gpt-6.1-terra');
    expect(listed).toHaveLength(1);
    // Ни одной рекомендованной в списке — первая из списка, а не рекомендованная, которой у аккаунта нет.
    const other = setup({ source: 'openai', openaiKey: 'sk-openai-fake', openaiModels: [{ id: 'gpt-4o', label: 'gpt-4o' }, { id: 'o9', label: 'o9' }] });
    expect((await other.router.resolve(signal())).model).toBe('gpt-4o');
  });

  it('после списка моделей умолчание — первая рекомендованная из списка аккаунта; список кэшируется', async () => {
    const { router, listed } = setup({ source: 'openai', openaiKey: 'sk-openai-fake' });
    const first = await router.openaiModels(signal());
    expect(first.defaultModel).toBe('gpt-6.1-terra');
    await router.openaiModels(signal());
    expect(listed).toHaveLength(1);
    expect((await router.resolve(signal())).model).toBe('gpt-6.1-terra');
  });

  it('без ключа — no-key, без входа ChatGPT — signed-out; готовности нет', async () => {
    const noAnthropic = setup({ anthropicKey: null });
    expect(codeOf(await noAnthropic.router.resolve(signal()).catch((e: unknown) => e))).toBe('no-key');
    expect(noAnthropic.router.view().ready).toBe(false);
    const noOpenai = setup({ source: 'openai' });
    expect(codeOf(await noOpenai.router.resolve(signal()).catch((e: unknown) => e))).toBe('no-key');
    const chatgpt = setup({ source: 'chatgpt' });
    expect(codeOf(await chatgpt.router.resolve(signal()).catch((e: unknown) => e))).toBe('signed-out');
    expect(chatgpt.router.view()).toMatchObject({ source: 'chatgpt', ready: false });
  });

  it('подписка со входом: bearer-токен, без предела токенов; 401 сбрасывает токен', async () => {
    let invalidated = 0;
    const view: ChatgptAuthView = { state: 'signed-in', email: 'a@example.com' };
    const auth: ChatgptAuthPort = { view: () => view, accessToken: async () => 'tok', invalidate: () => invalidated++ };
    const { router, live } = setup({ source: 'chatgpt', auth });
    live.chatgptModel = 'gpt-6.1-sol';
    const r = await router.resolve(signal());
    expect(r.source).toBe('chatgpt');
    expect(r).toMatchObject({ cred: { kind: 'bearer', value: 'tok' }, maxTokensAllowed: false, model: 'gpt-6.1-sol' });
    router.onAuthFailure('chatgpt');
    router.onAuthFailure('openai');
    expect(invalidated).toBe(1);
  });

  it('подписка: модель по умолчанию — первая из списка аккаунта, список один раз; пустой список — not-eligible', async () => {
    const view: ChatgptAuthView = { state: 'signed-in', email: 'a@example.com' };
    const auth: ChatgptAuthPort = { view: () => view, accessToken: async () => 'tok', invalidate: () => undefined };
    const { router, planListed } = setup({ source: 'chatgpt', auth });
    expect((await router.resolve(signal())).model).toBe('gpt-6.1-sol');
    expect((await router.resolve(signal())).model).toBe('gpt-6.1-sol');
    expect(planListed).toEqual(['tok']);
    expect(await router.chatgptModels(signal())).toEqual({ models: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }, { id: 'gpt-6-mini', label: 'GPT-6 mini' }], defaultModel: 'gpt-6.1-sol' });
    expect(router.view()).toMatchObject({ model: 'gpt-6.1-sol', modelLabel: 'GPT-6.1 Sol' });
    const empty = setup({ source: 'chatgpt', auth, planModels: [] });
    expect(codeOf(await empty.router.resolve(signal()).catch((e: unknown) => e))).toBe('not-eligible');
  });

  it('подписка: 401 до текста — токен обновляется и запрос повторяется один раз с новым токеном', async () => {
    let token = 'tok-1';
    let invalidated = 0;
    const auth: ChatgptAuthPort = {
      view: () => ({ state: 'signed-in' }),
      accessToken: async () => token,
      invalidate: () => {
        invalidated++;
        token = 'tok-2';
      },
    };
    const used: string[] = [];
    const chatgpt: LlmProvider = {
      stream: async (_req, cred) => {
        used.push(cred.value);
        if (cred.value === 'tok-1') throw new LlmError('signed-out');
        return { truncated: false };
      },
    };
    const { router, live } = setup({ source: 'chatgpt', auth, chatgpt });
    live.chatgptModel = 'gpt-6.1-sol';
    const r = await router.resolve(signal());
    expect(await r.provider.stream({ model: 'm', maxTokens: 1, system: '', cacheSystem: false, messages: [] }, r.cred, signal(), () => undefined)).toEqual({ truncated: false });
    expect(used).toEqual(['tok-1', 'tok-2']);
    expect(invalidated).toBe(1);

    // Второй 401 подряд — ошибка наружу, без круга повторов; после текста повтора нет вовсе.
    token = 'tok-1';
    const always: LlmProvider = { stream: async () => Promise.reject(new LlmError('signed-out')) };
    const twice = setup({ source: 'chatgpt', auth, chatgpt: always });
    twice.live.chatgptModel = 'gpt-6.1-sol';
    const r2 = await twice.router.resolve(signal());
    expect(codeOf(await r2.provider.stream({ model: 'm', maxTokens: 1, system: '', cacheSystem: false, messages: [] }, r2.cred, signal(), () => undefined).catch((e: unknown) => e))).toBe('signed-out');
    let calls = 0;
    const midway: LlmProvider = {
      stream: async (_req, _cred, _signal, onText) => {
        calls++;
        onText('нача');
        throw new LlmError('signed-out');
      },
    };
    const late = setup({ source: 'chatgpt', auth, chatgpt: midway });
    late.live.chatgptModel = 'gpt-6.1-sol';
    const r3 = await late.router.resolve(signal());
    await r3.provider.stream({ model: 'm', maxTokens: 1, system: '', cacheSystem: false, messages: [] }, r3.cred, signal(), () => undefined).catch(() => undefined);
    expect(calls).toBe(1);
  });

  it('выход и вход в другой аккаунт ChatGPT: выбор модели и кэш списка сбрасываются; тот же аккаунт — нет', async () => {
    let view: ChatgptAuthView = { state: 'signed-in', email: 'a@example.com' };
    let account: string | null = 'user-a';
    const auth: ChatgptAuthPort = { view: () => view, accessToken: async () => 'tok', invalidate: () => undefined, account: () => account };
    const { router, planListed } = setup({ source: 'chatgpt', auth });
    await router.chatgptModels(signal());
    expect(planListed).toHaveLength(1);

    // Истёк и вошёл снова тем же аккаунтом — выбор остаётся, список из кэша.
    view = { state: 'expired', email: 'a@example.com' };
    expect(router.syncChatgptAccount()).toBe(false);
    view = { state: 'signed-in', email: 'a@example.com' };
    expect(router.syncChatgptAccount()).toBe(false);
    await router.chatgptModels(signal());
    expect(planListed).toHaveLength(1);

    // Вошёл другим аккаунтом (та же почта не спасает: другой sub) — сброс и новый список.
    account = 'user-b';
    expect(router.syncChatgptAccount()).toBe(true);
    expect(router.syncChatgptAccount()).toBe(false);
    await router.chatgptModels(signal());
    expect(planListed).toHaveLength(2);

    // Выход — сброс.
    view = { state: 'signed-out' };
    account = null;
    expect(router.syncChatgptAccount()).toBe(true);
    view = { state: 'signed-in', email: 'b@example.com' };
    account = 'user-b';
    expect(router.syncChatgptAccount()).toBe(true);
    await router.chatgptModels(signal());
    expect(planListed).toHaveLength(3);
  });

  it('смена источника в настройках действует на следующий запрос', async () => {
    const { router, live, openai } = setup({ openaiKey: 'sk-openai-fake' });
    live.answerSource = 'openai';
    expect((await router.resolve(signal())).provider).toBe(openai);
  });
});
