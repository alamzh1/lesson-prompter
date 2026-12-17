import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

// Подставной auth.openai.com для e2e входа через ChatGPT: обмен кода (с проверкой PKCE), обновление, отзыв, JWKS.
// Страницы входа нет: тест берёт адрес, который программа «открыла бы» в браузере, и сам решает, что вернёт браузер.
// Ключ подписи ID-токена создаётся при запуске сервера; токены — подставные строки, настоящими не являются.

export interface FakeAuthRequest {
  url: string;
  form: Record<string, string>;
}

export interface FakeOpenAiAuth {
  url: string;
  requests: FakeAuthRequest[];
  /** client_id, который «выдаёт» регистрация. */
  clientId: string;
  email: string;
  /** Скоупы, которые выдаются при обмене кода. */
  scope: string;
  expiresIn: number;
  /** Обновление отвергается (invalid_grant): вход истёк. */
  refreshFails: boolean;
  /** Отзыв не отвечает: соединение рвётся, как без сети. */
  revokeDown: boolean;
  /** Адрес возврата браузера после входа: код, state, выданный client_id. Запоминает nonce и challenge для обмена. */
  approve(authorizeUrl: string): string;
  /** Отказ в браузере: error=access_denied. */
  deny(authorizeUrl: string): string;
  tokenRequests(): FakeAuthRequest[];
  revokes(): FakeAuthRequest[];
  /** Последний выданный токен доступа. */
  lastAccessToken(): string | null;
  /** Все выданные значения: тест проверяет, что их нет в журнале и в файле. */
  issuedSecrets(): string[];
  close(): Promise<void>;
}

interface Pending {
  nonce: string;
  challenge: string;
  redirectUri: string;
  clientId: string;
}

export async function startFakeOpenAiAuth(): Promise<FakeOpenAiAuth> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', alg: 'RS256', use: 'sig' }] };
  const requests: FakeAuthRequest[] = [];
  const codes = new Map<string, Pending>();
  const refreshTokens = new Map<string, string>();
  const secrets: string[] = [];
  const sockets = new Set<Socket>();
  let issued = 0;
  let lastAccess: string | null = null;
  let issuer = '';

  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const idToken = (claims: Record<string, unknown>) => {
    const head = part({ alg: 'RS256', kid: 'e2e-key', typ: 'JWT' });
    const body = part(claims);
    return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
  };
  const issue = (clientId: string, withId: { nonce: string } | null) => {
    issued++;
    const access = `at-fake-${issued}-${randomBytes(4).toString('hex')}`;
    const refresh = `rt-fake-${issued}-${randomBytes(4).toString('hex')}`;
    refreshTokens.set(refresh, clientId);
    lastAccess = access;
    secrets.push(access, refresh);
    const body: Record<string, unknown> = { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: fake.expiresIn, scope: fake.scope };
    if (withId) {
      const now = Math.floor(Date.now() / 1000);
      body.id_token = idToken({ iss: issuer, sub: 'user-e2e', aud: clientId, iat: now, exp: now + 3600, nonce: withId.nonce, email: fake.email });
      secrets.push(body.id_token as string);
    }
    return body;
  };

  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(raw));
      const url = req.url ?? '';
      requests.push({ url, form });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (url === '/.well-known/jwks.json') return json(200, jwks);
      if (url === '/api/accounts/oauth/revoke') {
        if (fake.revokeDown) {
          req.socket.destroy();
          return;
        }
        refreshTokens.delete(form.token ?? '');
        res.writeHead(200);
        res.end();
        return;
      }
      if (url === '/api/accounts/oauth/token') {
        if (form.grant_type === 'authorization_code') {
          const pending = codes.get(form.code ?? '');
          codes.delete(form.code ?? '');
          const verifierOk = pending !== undefined && createHash('sha256').update(form.code_verifier ?? '').digest('base64url') === pending.challenge;
          if (!pending || !verifierOk || form.redirect_uri !== pending.redirectUri || form.client_id !== pending.clientId || form.resource !== 'https://api.openai.com/v1') return json(400, { error: 'invalid_grant' });
          return json(200, issue(pending.clientId, { nonce: pending.nonce }));
        }
        if (form.grant_type === 'refresh_token') {
          const owner = refreshTokens.get(form.refresh_token ?? '');
          if (fake.refreshFails || owner === undefined || owner !== form.client_id) return json(400, { error: 'invalid_grant' });
          // Refresh-токен одноразовый: повтор того же — отказ, как у настоящего сервера.
          refreshTokens.delete(form.refresh_token ?? '');
          return json(200, issue(owner, null));
        }
      }
      json(404, { error: 'not_found' });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const callback = (authorizeUrl: string, params: Record<string, string>) => {
    const q = new URL(authorizeUrl).searchParams;
    const redirect = new URL(q.get('redirect_uri') ?? '');
    redirect.searchParams.set('state', q.get('state') ?? '');
    for (const [k, v] of Object.entries(params)) redirect.searchParams.set(k, v);
    return redirect.toString();
  };

  const fake: FakeOpenAiAuth = {
    url: issuer,
    requests,
    clientId: 'oaiapp_e2e_fake',
    email: 'ivan@example.com',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    expiresIn: 3600,
    refreshFails: false,
    revokeDown: false,
    approve(authorizeUrl) {
      const q = new URL(authorizeUrl).searchParams;
      const requested = q.get('client_id') ?? '';
      const clientId = requested === 'dynamic_agent_client' ? fake.clientId : requested;
      const code = `ac-fake-${randomBytes(6).toString('hex')}`;
      secrets.push(code);
      codes.set(code, { nonce: q.get('nonce') ?? '', challenge: q.get('code_challenge') ?? '', redirectUri: q.get('redirect_uri') ?? '', clientId });
      return callback(authorizeUrl, { code, client_id: clientId, scope: fake.scope });
    },
    deny: (authorizeUrl) => callback(authorizeUrl, { error: 'access_denied' }),
    tokenRequests: () => requests.filter((r) => r.url === '/api/accounts/oauth/token'),
    revokes: () => requests.filter((r) => r.url === '/api/accounts/oauth/revoke'),
    lastAccessToken: () => lastAccess,
    issuedSecrets: () => [...secrets],
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((s) => s.destroy());
        server.close(() => resolve());
      }),
  };
  return fake;
}
