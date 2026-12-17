// Вход через подписку ChatGPT (Sign in with ChatGPT для открытых программ, siwc-research.md):
// системный браузер, PKCE S256, loopback 127.0.0.1, обмен кода, проверка ID-токена, обновление по одному, отзыв.
// Токены живут только здесь и в зашифрованном файле: наружу — ChatgptAuthView, в журнал — коды.

import type { ChatgptAuthError, ChatgptAuthView } from '../../shared/answer-source';
import { LlmError } from '../hints/llm-provider';
import { journal } from '../journal';
import { verifyIdToken, type Jwks } from './jwt';
import { startLoopback, type Loopback } from './loopback';
import { buildAuthorizeUrl, createPkce, JWKS_PATH, parseCallback, PLAN_SCOPE, randomState, REVOKE_PATH, TOKEN_PATH } from './pkce';
import type { ChatgptRecord, ChatgptTokenStore } from './store';

export interface ChatgptAuth {
  view(): ChatgptAuthView;
  /** Один вход за раз: повторный вызов во время входа возвращает тот же промис. */
  signIn(): Promise<ChatgptAuthView>;
  cancelSignIn(): void;
  /** Отзыв refresh-токена и удаление записи; без сети запись всё равно стирается. */
  signOut(): Promise<void>;
  /** Обновляет за 5 минут до срока и после invalidate(); обновление строго одно. Ошибка — LlmError('signed-out' | 'rate-limited' | 'network' | 'server'). */
  accessToken(signal?: AbortSignal): Promise<string>;
  /** Кто вошёл (sub ID-токена); сохраняется и у истёкшего входа. Без записи — null. */
  account(): string | null;
  /** После 401 от API: следующий accessToken() обновит токен. */
  invalidate(): void;
  onChange(cb: (view: ChatgptAuthView) => void): () => void;
}

export interface ChatgptAuthDeps {
  /** https://auth.openai.com или подставной адрес e2e. */
  authBase: string;
  /** https://api.openai.com/v1 — resource в запросах токенов. */
  apiResource: string;
  store: ChatgptTokenStore;
  /** urn:uuid из настроек: создаётся при первом входе и не меняется. */
  hostId(): string;
  /** shell.openExternal через проверку адреса; шов подменяет. */
  openBrowser(url: string): Promise<void>;
  now(): number;
  /** Сколько ждать браузер; по умолчанию 5 минут. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  loopback?: () => Promise<Loopback>;
  /** Текст страницы в браузере после входа: на языке интерфейса в момент входа. */
  page?: () => string;
}

export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** Токен обновляется заранее: запрос не должен упереться в истёкший доступ посреди ответа. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 10_000;
const MAX_BODY = 65_536;
// В заголовок Authorization идёт только печатный ASCII: иначе fetch упал бы с ошибкой, несущей значение.
const TOKEN_SHAPE = /^[\x21-\x7e]{1,8192}$/;
const NOT_ELIGIBLE = new Set(['invalid_client', 'unauthorized_client', 'invalid_scope', 'invalid_target', 'access_denied']);
// Коды, после которых refresh-токен не годится и нужен новый вход (siwc-research.md, «Refresh errors»).
const TERMINAL_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

/** Терминальный отказ обновления: известный код или 400/401 без кода. 429, 408, 5xx и прочее — временный сбой. */
function isTerminalRefresh(error: TokenHttpError): boolean {
  if (TERMINAL_REFRESH.has(error.oauthCode)) return true;
  return error.oauthCode === '' && (error.status === 400 || error.status === 401);
}

/** Код временного сбоя обновления для окна: токены при нём не трогаются. */
function transientCode(error: unknown): 'rate-limited' | 'network' | 'server' {
  if (error instanceof TokenHttpError) return error.status === 429 ? 'rate-limited' : error.status === 408 ? 'network' : 'server';
  return error instanceof AuthFailure && error.code === 'network' ? 'network' : 'server';
}

class AuthFailure extends Error {
  constructor(readonly code: ChatgptAuthError) {
    super(code);
  }
}

/** Ошибка конечной точки токенов: статус и OAuth-код, без тела. */
class TokenHttpError extends Error {
  constructor(
    readonly status: number,
    readonly oauthCode: string,
  ) {
    super(`http-${status}`);
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope?: string;
}

function parseTokens(value: unknown): TokenResponse {
  if (typeof value !== 'object' || value === null) throw new AuthFailure('bad-response');
  const t = value as Record<string, unknown>;
  if (typeof t.access_token !== 'string' || !TOKEN_SHAPE.test(t.access_token)) throw new AuthFailure('bad-response');
  if (t.refresh_token !== undefined && (typeof t.refresh_token !== 'string' || !TOKEN_SHAPE.test(t.refresh_token))) throw new AuthFailure('bad-response');
  if (typeof t.expires_in !== 'number' || !Number.isFinite(t.expires_in) || t.expires_in <= 0) throw new AuthFailure('bad-response');
  if (t.token_type !== undefined && (typeof t.token_type !== 'string' || t.token_type.toLowerCase() !== 'bearer')) throw new AuthFailure('bad-response');
  return {
    access_token: t.access_token,
    expires_in: t.expires_in,
    ...(typeof t.refresh_token === 'string' ? { refresh_token: t.refresh_token } : {}),
    ...(typeof t.id_token === 'string' ? { id_token: t.id_token } : {}),
    ...(typeof t.scope === 'string' ? { scope: t.scope } : {}),
  };
}

const scopesOf = (scope: string | undefined): string[] => (scope ?? '').split(/\s+/).filter((s) => s !== '');

function viewOf(record: ChatgptRecord | null): ChatgptAuthView {
  if (!record) return { state: 'signed-out' };
  const email = record.email ? { email: record.email } : {};
  return record.accessToken && record.refreshToken ? { state: 'signed-in', ...email } : { state: 'expired', ...email };
}

/** Ждать общий промис, но отпустить вызвавшего по его отмене: обновление при этом не обрывается. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export function createChatgptAuth(deps: ChatgptAuthDeps): ChatgptAuth {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  const issuer = new URL(deps.authBase).origin;
  const listeners = new Set<(view: ChatgptAuthView) => void>();
  let record: ChatgptRecord | null = null;
  try {
    record = deps.store.read();
  } catch {
    record = null;
  }
  let current: ChatgptAuthView = viewOf(record);
  let signing: { promise: Promise<ChatgptAuthView>; controller: AbortController } | null = null;
  let refreshing: Promise<string> | null = null;
  let stale = false;

  const set = (next: ChatgptAuthView) => {
    current = next;
    for (const cb of listeners) cb({ ...current });
  };

  async function post(path: string, form: Record<string, string>, signal: AbortSignal, timeout: number): Promise<Response> {
    try {
      return await doFetch(`${deps.authBase}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        redirect: 'error',
      });
    } catch (error) {
      if (signal.aborted) throw error;
      // Текст ошибки fetch не берём: в нём мог бы оказаться адрес с параметрами.
      throw new AuthFailure('network');
    }
  }

  async function readJson(response: Response): Promise<unknown> {
    const text = (await response.text()).slice(0, MAX_BODY);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  async function tokenRequest(form: Record<string, string>, signal: AbortSignal): Promise<TokenResponse> {
    const response = await post(TOKEN_PATH, form, signal, REQUEST_TIMEOUT_MS);
    const body = await readJson(response).catch(() => null);
    if (!response.ok) {
      journal.warn('chatgpt', `token-http-${response.status}`);
      const oauthCode = typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : '';
      throw new TokenHttpError(response.status, oauthCode);
    }
    return parseTokens(body);
  }

  async function fetchJwks(signal: AbortSignal): Promise<Jwks> {
    let response: Response;
    try {
      response = await doFetch(`${deps.authBase}${JWKS_PATH}`, { headers: { accept: 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]), redirect: 'error' });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AuthFailure('network');
    }
    if (!response.ok) throw new AuthFailure('server');
    const body = await readJson(response);
    if (typeof body !== 'object' || body === null || !Array.isArray((body as Jwks).keys)) throw new AuthFailure('bad-response');
    return body as Jwks;
  }

  /** Отзыв refresh-токена: один повтор при сбое сети или сервера. Неудача не мешает выходу. */
  async function revoke(token: string, clientId: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await post(REVOKE_PATH, { token, token_type_hint: 'refresh_token', client_id: clientId }, new AbortController().signal, REVOKE_TIMEOUT_MS);
        if (response.ok) return;
        journal.warn('chatgpt', `revoke-http-${response.status}`);
        if (response.status < 500) return;
      } catch {
        journal.warn('chatgpt', 'revoke-network');
      }
    }
  }

  async function signInFlow(signal: AbortSignal): Promise<ChatgptRecord> {
    const prior = record;
    const savedClientId = prior?.clientId ?? null;
    const hostId = deps.hostId();
    const pkce = createPkce();
    const state = randomState();
    const nonce = randomState();
    const loop = await (deps.loopback ?? (() => startLoopback({ ...(deps.page === undefined ? {} : { page: deps.page() }) })))();
    try {
      const url = buildAuthorizeUrl({ authBase: deps.authBase, clientId: savedClientId, hostId, redirectUri: loop.redirectUri, state, nonce, challenge: pkce.challenge, resource: deps.apiResource });
      try {
        await deps.openBrowser(url);
      } catch {
        throw new AuthFailure('server');
      }
      const callback = parseCallback(await loop.waitForCode(signal), state);
      if (!callback.ok) throw new AuthFailure(callback.error);
      // Первый вход: выданный client_id обязан прийти. Повторный: другой client_id — чужая регистрация, не смешиваем.
      let clientId: string;
      if (savedClientId === null) {
        if (!callback.clientId) throw new AuthFailure('bad-response');
        clientId = callback.clientId;
      } else {
        if (callback.clientId && callback.clientId !== savedClientId) throw new AuthFailure('bad-response');
        clientId = savedClientId;
      }
      if (!/^[\x21-\x7e]{1,256}$/.test(clientId)) throw new AuthFailure('bad-response');
      let tokens: TokenResponse;
      try {
        tokens = await tokenRequest({ grant_type: 'authorization_code', code: callback.code, redirect_uri: loop.redirectUri, client_id: clientId, code_verifier: pkce.verifier, resource: deps.apiResource }, signal);
      } catch (error) {
        if (error instanceof TokenHttpError) throw new AuthFailure(error.status >= 500 ? 'server' : NOT_ELIGIBLE.has(error.oauthCode) ? 'not-eligible' : 'server');
        throw error;
      }
      const scopes = scopesOf(tokens.scope ?? callback.scope);
      const discard = () => {
        if (tokens.refresh_token) void revoke(tokens.refresh_token, clientId);
      };
      if (!tokens.id_token || !tokens.refresh_token) {
        discard();
        throw new AuthFailure('bad-response');
      }
      let claims;
      try {
        claims = verifyIdToken(tokens.id_token, await fetchJwks(signal), { issuer, audience: clientId, nonce, now: deps.now() });
      } catch (error) {
        discard();
        if (error instanceof AuthFailure || signal.aborted) throw error;
        journal.warn('chatgpt', 'id-token-rejected');
        throw new AuthFailure('bad-response');
      }
      // Вход без скоупа подписки ответов не даёт: такой вход не сохраняем (R12.10).
      if (!scopes.includes(PLAN_SCOPE)) {
        discard();
        throw new AuthFailure('not-eligible');
      }
      const now = deps.now();
      const next: ChatgptRecord = {
        clientId,
        hostId,
        issuer,
        subject: claims.sub,
        ...(claims.email ? { email: claims.email } : {}),
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: now + tokens.expires_in * 1000,
        scopes,
        savedAt: now,
      };
      try {
        deps.store.write(next);
      } catch {
        discard();
        throw new AuthFailure('storage');
      }
      return next;
    } finally {
      loop.close();
    }
  }

  function expire(from: ChatgptRecord): void {
    // Токены стираются, client_id и почта остаются: повторный вход идёт с тем же client_id.
    record = { clientId: from.clientId, hostId: from.hostId, issuer: from.issuer, subject: from.subject, ...(from.email ? { email: from.email } : {}), scopes: from.scopes, savedAt: deps.now() };
    try {
      deps.store.write(record);
    } catch {
      deps.store.clear();
    }
    set(viewOf(record));
  }

  async function refresh(from: ChatgptRecord): Promise<string> {
    let tokens: TokenResponse;
    try {
      tokens = await tokenRequest({ grant_type: 'refresh_token', client_id: from.clientId, refresh_token: from.refreshToken!, resource: deps.apiResource }, new AbortController().signal);
    } catch (error) {
      if (record !== from) throw new LlmError('signed-out');
      // Refresh-токен больше не годится (истёк, отозван, переиспользован) — нужен новый вход.
      if (error instanceof TokenHttpError && isTerminalRefresh(error)) {
        expire(from);
        throw new LlmError('signed-out');
      }
      // Временный сбой (лимит, таймаут, сервер, сеть): токены сохраняются, следующий запрос обновит снова.
      // Пока токен жив и не отвергнут сервером, он годится.
      if (!stale && (from.expiresAt ?? 0) > deps.now()) return from.accessToken!;
      throw new LlmError(transientCode(error));
    }
    // Пока шло обновление, человек вышел: старый вход не воскрешаем.
    if (record !== from) throw new LlmError('signed-out');
    const now = deps.now();
    const next: ChatgptRecord = {
      ...from,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? from.refreshToken,
      expiresAt: now + tokens.expires_in * 1000,
      ...(tokens.scope ? { scopes: scopesOf(tokens.scope) } : {}),
      savedAt: now,
    };
    record = next;
    stale = false;
    try {
      deps.store.write(next);
    } catch {
      // Новый refresh-токен не сохранился: до выхода работаем из памяти, после перезапуска понадобится вход.
      journal.warn('chatgpt', 'store-failed');
    }
    return next.accessToken!;
  }

  return {
    view: () => ({ ...current }),
    signIn() {
      if (signing) return signing.promise;
      if (current.state === 'signed-in') return Promise.resolve({ ...current });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
      const fallback = (): ChatgptAuthView => {
        const base = viewOf(record);
        return base.state === 'signed-in' ? { state: 'signed-out' } : base;
      };
      set({ state: 'signing-in', ...(current.email ? { email: current.email } : {}) });
      const promise = signInFlow(controller.signal)
        .then(
          (next) => {
            record = next;
            stale = false;
            set(viewOf(next));
          },
          (error: unknown) => {
            const code: ChatgptAuthError = controller.signal.aborted ? (controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled') : error instanceof AuthFailure ? error.code : 'server';
            if (code !== 'cancelled') journal.warn('chatgpt', `sign-in-${code}`);
            set({ ...fallback(), error: code });
          },
        )
        .then(() => ({ ...current }))
        .finally(() => {
          clearTimeout(timer);
          signing = null;
        });
      signing = { promise, controller };
      return promise;
    },
    cancelSignIn() {
      signing?.controller.abort('cancelled');
    },
    async signOut() {
      signing?.controller.abort('cancelled');
      await signing?.promise;
      // Идущее обновление может заменить refresh-токен: отзываем последний.
      await refreshing?.catch(() => undefined);
      const from = record;
      record = null;
      stale = false;
      try {
        deps.store.clear();
      } catch {
        journal.warn('chatgpt', 'clear-failed');
      }
      set({ state: 'signed-out' });
      if (from?.refreshToken) await revoke(from.refreshToken, from.clientId);
    },
    accessToken(signal) {
      const from = record;
      if (current.state !== 'signed-in' || !from?.accessToken || !from.refreshToken) return Promise.reject(new LlmError('signed-out'));
      if (!stale && (from.expiresAt ?? 0) - deps.now() > REFRESH_MARGIN_MS) return Promise.resolve(from.accessToken);
      refreshing ??= refresh(from).finally(() => {
        refreshing = null;
      });
      return abortable(refreshing, signal);
    },
    invalidate() {
      if (record) stale = true;
    },
    account: () => record?.subject ?? null,
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
