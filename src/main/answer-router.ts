// Источник ответа: перед каждым запросом выбирает провайдера и учётку по answerSource (R11).
// Ключи и токены не покидают main: наружу — только AnswerSourceView.

import type { AnswerSource, AnswerSourceView, ChatgptAuthView } from '../shared/answer-source';
import { MODELS, RECOMMENDED_OPENAI_MODELS } from '../shared/llm';
import { LlmError, type LlmCredential, type LlmProvider } from './hints/llm-provider';
import type { SecretsService } from './secrets';
import type { Settings } from './settings';
import type { SttKeyProvider } from '../shared/stt';

/** Что роутеру нужно от входа ChatGPT; реализует ChatgptAuth (chatgpt/auth.ts). */
export interface ChatgptAuthPort {
  view(): ChatgptAuthView;
  /** Ошибка — LlmError('signed-out'). */
  accessToken(signal?: AbortSignal): Promise<string>;
  /** После 401 от API: следующий accessToken() обновит токен. */
  invalidate(): void;
  /** Кто вошёл (sub); у истёкшего входа сохраняется. Нет — сверяем по почте. */
  account?(): string | null;
}

export interface ResolvedSource {
  provider: LlmProvider;
  cred: LlmCredential;
  model: string;
  /** Подписка не принимает max_output_tokens: длина только просьбой в промпте. */
  maxTokensAllowed: boolean;
  source: AnswerSource;
}

export interface AnswerRouter {
  view(): AnswerSourceView;
  /** Состояние входа ChatGPT для окна; до таска 04 — всегда «не вошли». */
  chatgptView(): ChatgptAuthView;
  /** Провайдер и учётка для текущего источника; ошибка — LlmError('no-key' | 'signed-out'). */
  resolve(signal: AbortSignal): Promise<ResolvedSource>;
  onAuthFailure(source: AnswerSource): void;
  /** Модели OpenAI по ключу: кэш на сеанс программы и на этот ключ. Без ключа — LlmError('no-key'). */
  openaiModels(signal: AbortSignal): Promise<{ models: { id: string; label: string }[]; defaultModel: string }>;
}

/** Список моделей подписки — для окна настроек; сервису ответа он не нужен. */
export interface PlanModels {
  /** Модели подписки (visibility == "list"): кэш на сеанс программы и на вошедшего. Без входа — LlmError('signed-out'). */
  chatgptModels(signal: AbortSignal): Promise<{ models: { id: string; label: string }[]; defaultModel: string }>;
  /**
   * Сверить вошедшего с прошлым: после выхода или входа другим аккаунтом кэш списка сброшен и вернётся true —
   * выбранную модель прежнего аккаунта вызывающий стирает из настроек. Истёкший и снова вошедший тот же аккаунт — false.
   */
  syncChatgptAccount(): boolean;
}

export interface AnswerRouterDeps {
  settings(): Settings;
  anthropic: LlmProvider;
  openai: LlmProvider;
  chatgpt: LlmProvider;
  /** Ключ Anthropic (api-key.enc). */
  secrets: SecretsService;
  /** Ключ OpenAI — общий с распознаванием речи (openai-key.enc, R14.1). */
  sttKeys: { for(provider: SttKeyProvider): SecretsService };
  /** Вход ChatGPT; без него подписка всегда «войдите». */
  auth?: ChatgptAuthPort;
  listOpenAiModels(cred: LlmCredential, signal: AbortSignal): Promise<{ id: string; label: string }[]>;
  listChatgptModels(cred: LlmCredential, signal: AbortSignal): Promise<{ id: string; label: string }[]>;
}

type ModelList = { models: { id: string; label: string }[]; defaultModel: string };

/**
 * 401 по подписке до первого текста: токен мог истечь раньше срока или быть отозван. Сбрасываем его,
 * берём обновлённый и повторяем запрос один раз. Второй 401 уходит наружу: «вход истёк».
 */
function withAuthRetry(provider: LlmProvider, auth: ChatgptAuthPort): LlmProvider {
  return {
    async stream(req, cred, signal, onText, onUsage) {
      let emitted = false;
      const relay = (text: string) => {
        emitted = true;
        onText(text);
      };
      try {
        return await provider.stream(req, cred, signal, relay, onUsage);
      } catch (error) {
        if (!(error instanceof LlmError) || error.code !== 'signed-out' || emitted || signal.aborted) throw error;
        auth.invalidate();
        const token = await auth.accessToken(signal);
        return provider.stream(req, { kind: 'bearer', value: token }, signal, onText, onUsage);
      }
    },
  };
}

/** «Claude Haiku 5.5» → «Haiku 5.5»: имя поставщика подписывает окно отдельно. */
const claudeLabel = (id: string) => (MODELS.find((m) => m.id === id)?.label ?? id).replace(/^Claude\s+/, '');

/** Первая рекомендованная, что есть у аккаунта; иначе первая в списке; пустой список — первая рекомендованная. */
export function defaultOpenAiModel(ids: readonly string[]): string {
  return RECOMMENDED_OPENAI_MODELS.find((id) => ids.includes(id)) ?? ids[0] ?? RECOMMENDED_OPENAI_MODELS[0]!;
}

export function createAnswerRouter(deps: AnswerRouterDeps): AnswerRouter & PlanModels {
  const openaiKey = () => deps.sttKeys.for('openai');
  // Кэш списка привязан к ключу: новый ключ — другой аккаунт, другой список.
  let modelsCache: { key: string; models: { id: string; label: string }[]; defaultModel: string } | null = null;
  // Список подписки привязан к вошедшему: другой аккаунт — другой список.
  let planCache: ({ who: string | null } & ModelList) | null = null;
  const who = (): string | null => {
    const auth = deps.auth;
    if (!auth) return null;
    const view = auth.view();
    if (view.state === 'signed-out') return null;
    return auth.account?.() ?? view.email ?? '';
  };
  let lastAccount = who();
  const planCached = (): ModelList | null => (planCache && planCache.who === who() ? planCache : null);

  async function chatgptModels(signal: AbortSignal): Promise<ModelList> {
    const auth = deps.auth;
    if (!auth || auth.view().state !== 'signed-in') throw new LlmError('signed-out');
    const cached = planCached();
    if (cached) return { models: cached.models, defaultModel: cached.defaultModel };
    const list = async () => deps.listChatgptModels({ kind: 'bearer', value: await auth.accessToken(signal) }, signal);
    let models: { id: string; label: string }[];
    try {
      models = await list();
    } catch (error) {
      if (!(error instanceof LlmError) || error.code !== 'signed-out' || signal.aborted) throw error;
      auth.invalidate();
      models = await list();
    }
    planCache = { who: who(), models, defaultModel: models[0]?.id ?? '' };
    return { models, defaultModel: planCache.defaultModel };
  }
  const chatgptProvider = deps.auth ? withAuthRetry(deps.chatgpt, deps.auth) : deps.chatgpt;

  // Для подписи в окне: до первого списка — первая рекомендованная; запрос берёт модель через resolve.
  const openaiModel = (s: Settings): string => {
    if (s.openaiModel) return s.openaiModel;
    const key = openaiKey().getApiKey();
    return modelsCache && modelsCache.key === key ? modelsCache.defaultModel : defaultOpenAiModel([]);
  };

  async function openaiModels(signal: AbortSignal): Promise<ModelList> {
    const key = openaiKey().getApiKey();
    if (!key) throw new LlmError('no-key');
    if (modelsCache?.key === key) return { models: modelsCache.models, defaultModel: modelsCache.defaultModel };
    const models = await deps.listOpenAiModels({ kind: 'api-key', value: key }, signal);
    modelsCache = { key, models, defaultModel: defaultOpenAiModel(models.map((m) => m.id)) };
    return { models, defaultModel: modelsCache.defaultModel };
  }

  return {
    view() {
      const s = deps.settings();
      if (s.answerSource === 'anthropic') return { source: 'anthropic', ready: deps.secrets.hasApiKey(), model: s.model, modelLabel: claudeLabel(s.model) };
      if (s.answerSource === 'openai') {
        const model = openaiModel(s);
        return { source: 'openai', ready: openaiKey().hasApiKey(), model, modelLabel: model };
      }
      const cached = planCached();
      const model = s.chatgptModel ?? cached?.defaultModel ?? '';
      const label = cached?.models.find((m) => m.id === model)?.label ?? model;
      return { source: 'chatgpt', ready: deps.auth?.view().state === 'signed-in', model, modelLabel: label };
    },
    chatgptView: () => deps.auth?.view() ?? { state: 'signed-out' },
    async resolve(signal) {
      const s = deps.settings();
      if (s.answerSource === 'anthropic') {
        const key = deps.secrets.getApiKey();
        if (!key) throw new LlmError('no-key');
        return { provider: deps.anthropic, cred: { kind: 'api-key', value: key }, model: s.model, maxTokensAllowed: true, source: 'anthropic' };
      }
      if (s.answerSource === 'openai') {
        const key = openaiKey().getApiKey();
        if (!key) throw new LlmError('no-key');
        // Модель не выбрана — из списка аккаунта (кэш), чтобы не послать рекомендованную, которой у ключа нет.
        const model = s.openaiModel ?? (await openaiModels(signal)).defaultModel;
        return { provider: deps.openai, cred: { kind: 'api-key', value: key }, model, maxTokensAllowed: true, source: 'openai' };
      }
      if (!deps.auth || deps.auth.view().state !== 'signed-in') throw new LlmError('signed-out');
      // Модель не выбрана — первая из списка аккаунта; списка нет — подписка ответов не даёт.
      const model = s.chatgptModel ?? (await chatgptModels(signal)).defaultModel;
      if (model === '') throw new LlmError('not-eligible');
      const token = await deps.auth.accessToken(signal);
      return { provider: chatgptProvider, cred: { kind: 'bearer', value: token }, model, maxTokensAllowed: false, source: 'chatgpt' };
    },
    onAuthFailure(source) {
      if (source === 'chatgpt') deps.auth?.invalidate();
    },
    openaiModels,
    chatgptModels,
    syncChatgptAccount() {
      if (deps.auth?.view().state === 'signing-in') return false;
      const now = who();
      if (now === lastAccount) return false;
      lastAccount = now;
      planCache = null;
      return true;
    },
  };
}
