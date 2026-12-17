// Чистые части входа через ChatGPT: PKCE, адрес входа, разбор ответа браузера. Протокол — siwc-research.md.
// Без сети и Electron: проверяются юнит-тестами.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChatgptAuthError } from '../../shared/answer-source';

/** Первый вход регистрирует программу у пользователя динамически: client_id выдаётся в ответе браузера. */
export const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
/** Одно имя на всех установках: под ним программа видна в настройках ChatGPT. */
export const AGENT_NAME = 'Lesson Prompter';
/** Без этого скоупа вход есть, а ответов по подписке нет. */
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const CHATGPT_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE] as const;
export const OPENAI_AUTH_BASE = 'https://auth.openai.com';
export const OPENAI_API_RESOURCE = 'https://api.openai.com/v1';
export const AUTHORIZE_PATH = '/api/accounts/authorize';
export const TOKEN_PATH = '/api/accounts/oauth/token';
export const REVOKE_PATH = '/api/accounts/oauth/revoke';
export const JWKS_PATH = '/.well-known/jwks.json';
/** Путь неизменен от первой регистрации: меняться может только порт. */
export const CALLBACK_PATH = '/auth/callback';

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** RFC 7636: 32 случайных байта → 43 знака base64url; метод только S256. */
export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

/** state и nonce: свежие на каждую попытку, 256 бит. */
export function randomState(): string {
  return randomBytes(32).toString('base64url');
}

export interface AuthorizeParams {
  authBase: string;
  /** null — первый вход (динамическая регистрация); иначе сохранённый выданный client_id. */
  clientId: string | null;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
  resource: string;
}

/** Адрес для системного браузера. В нём нет ни токенов, ни verifier — только challenge. */
export function buildAuthorizeUrl(p: AuthorizeParams): string {
  const url = new URL(AUTHORIZE_PATH, p.authBase);
  const q = url.searchParams;
  q.set('response_type', 'code');
  q.set('client_id', p.clientId ?? DYNAMIC_CLIENT_ID);
  // Имя — только при регистрации: при повторном входе его не передают.
  if (p.clientId === null) q.set('agent_name_hint', AGENT_NAME);
  q.set('ext_agent_host_id', p.hostId);
  q.set('redirect_uri', p.redirectUri);
  q.set('scope', CHATGPT_SCOPES.join(' '));
  q.set('resource', p.resource);
  q.set('state', p.state);
  q.set('nonce', p.nonce);
  q.set('code_challenge', p.challenge);
  q.set('code_challenge_method', 'S256');
  return url.toString();
}

export type CallbackResult = { ok: true; code: string; clientId?: string; scope?: string } | { ok: false; error: ChatgptAuthError };

// Ошибки, после которых повторять бесполезно: OpenAI не пускает эту программу или этот аккаунт.
const NOT_ELIGIBLE = new Set(['unauthorized_client', 'invalid_client', 'unsupported_response_type', 'invalid_scope', 'invalid_target']);

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Ответ браузера. state сверяется первым: чужой ответ не разбирается вовсе, даже если это ошибка. */
export function parseCallback(params: URLSearchParams | string, expectedState: string): CallbackResult {
  const q = typeof params === 'string' ? new URLSearchParams(params) : params;
  const state = q.get('state') ?? '';
  if (expectedState === '' || !sameSecret(state, expectedState)) return { ok: false, error: 'bad-response' };
  const error = q.get('error');
  if (error !== null) {
    if (error === 'access_denied') return { ok: false, error: 'denied' };
    return { ok: false, error: NOT_ELIGIBLE.has(error) ? 'not-eligible' : 'server' };
  }
  const code = q.get('code');
  if (!code) return { ok: false, error: 'bad-response' };
  const clientId = q.get('client_id');
  const scope = q.get('scope');
  return { ok: true, code, ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}) };
}
