import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ChatgptAuthView } from '../../shared/answer-source';
import { LlmError } from '../hints/llm-provider';
import { createChatgptAuth, type ChatgptAuthDeps } from './auth';
import type { ChatgptRecord, ChatgptTokenStore } from './store';

// Всё подставное: сервер OpenAI — функция fetch в памяти, ключ подписи ID-токена создан здесь. В сеть тест не ходит.
const AUTH = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const HOST_ID = 'urn:uuid:0b6f3f0e-1111-4222-8333-944455556666';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };

const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function idToken(claims: Record<string, unknown>): string {
  const head = part({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = part(claims);
  return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

function memoryStore(initial: ChatgptRecord | null = null): ChatgptTokenStore & { record: ChatgptRecord | null; writes: number } {
  const store = {
    record: initial,
    writes: 0,
    read: () => (store.record ? { ...store.record } : null),
    write: (r: ChatgptRecord) => {
      store.writes++;
      store.record = { ...r };
    },
    clear: () => {
      store.record = null;
    },
  };
  return store;
}

interface Call {
  url: string;
  form: URLSearchParams;
}

/** Подставной auth.openai.com: токены, JWKS, отзыв. Ответы настраиваются тестом. */
function fakeServer(now: () => number) {
  const calls: Call[] = [];
  let issued = 0;
  const server = {
    calls,
    nonce: '',
    clientId: 'oaiapp_fake1',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    tokenStatus: 200,
    tokenBody: null as string | null,
    refreshStatus: 200,
    refreshBody: null as string | null,
    refreshDelayMs: 0,
    tokenFails: false,
    revokeFails: false,
    claims: {} as Record<string, unknown>,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      calls.push({ url, form });
      if (url === `${AUTH}/.well-known/jwks.json`) return Response.json(JWKS);
      if (url === `${AUTH}/api/accounts/oauth/revoke`) {
        if (server.revokeFails) throw new TypeError('fetch failed');
        return new Response(null, { status: 200 });
      }
      if (url === `${AUTH}/api/accounts/oauth/token`) {
        if (server.tokenFails) throw new TypeError('fetch failed');
        if (form.get('grant_type') === 'refresh_token') {
          if (server.refreshDelayMs) await new Promise((r) => setTimeout(r, server.refreshDelayMs));
          if (server.refreshStatus !== 200) return new Response(server.refreshBody ?? '{"error":"invalid_grant"}', { status: server.refreshStatus });
          issued++;
          return Response.json({ access_token: `access-r${issued}`, refresh_token: `refresh-r${issued}`, expires_in: 3600, token_type: 'Bearer', scope: server.scope });
        }
        if (server.tokenStatus !== 200) return new Response(server.tokenBody ?? '{"error":"server_error"}', { status: server.tokenStatus });
        issued++;
        const token = idToken({ iss: AUTH, sub: 'user-1', aud: server.clientId, exp: now() / 1000 + 3600, nonce: server.nonce, email: 'ivan@example.com', ...server.claims });
        return Response.json({ access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, id_token: token, expires_in: 3600, token_type: 'Bearer', scope: server.scope });
      }
      throw new Error(`неожиданный адрес ${url}`);
    }) as typeof fetch,
  };
  return server;
}

type Browser = (url: URL) => Record<string, string> | null;
/** Браузер: получает адрес входа и «возвращается» на loopback с теми параметрами, что вернёт сценарий. */
function setup(opts: { record?: ChatgptRecord | null; browser?: Browser; timeoutMs?: number; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: Date.UTC(2026, 11, 15, 12) };
  const server = fakeServer(() => clock.t);
  const store = memoryStore(opts.record ?? null);
  const opened: URL[] = [];
  const browser: Browser = opts.browser ?? ((url) => ({ code: 'code-fake', state: url.searchParams.get('state')!, client_id: server.clientId, scope: server.scope }));
  const deps: ChatgptAuthDeps = {
    authBase: AUTH,
    apiResource: RESOURCE,
    store,
    hostId: () => HOST_ID,
    now: () => clock.t,
    fetch: server.fetch,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    openBrowser: async (raw) => {
      const url = new URL(raw);
      opened.push(url);
      server.nonce = url.searchParams.get('nonce') ?? '';
      const reply = browser(url);
      if (!reply) return;
      const redirect = new URL(url.searchParams.get('redirect_uri')!);
      for (const [k, v] of Object.entries(reply)) redirect.searchParams.set(k, v);
      // Ответ браузера — настоящий запрос на loopback 127.0.0.1.
      setTimeout(() => void fetch(redirect).catch(() => undefined), 5);
    },
  };
  const auth = createChatgptAuth(deps);
  const changes: ChatgptAuthView[] = [];
  auth.onChange((v) => changes.push(v));
  return { auth, server, store, opened, clock, changes };
}

const signedIn = (extra: Partial<ChatgptRecord> = {}): ChatgptRecord => ({
  clientId: 'oaiapp_saved',
  hostId: HOST_ID,
  issuer: AUTH,
  subject: 'user-1',
  email: 'ivan@example.com',
  accessToken: 'access-old',
  refreshToken: 'refresh-old',
  expiresAt: Date.UTC(2026, 11, 15, 13),
  scopes: ['chatgpt.tokens.use.direct'],
  savedAt: 0,
  ...extra,
});
const codeOf = (e: unknown) => (e instanceof LlmError ? e.code : String(e));

describe('вход через ChatGPT', () => {
  it('первый вход: браузер на странице входа, обмен кода с PKCE, ID-токен проверен, запись сохранена', async () => {
    const { auth, server, store, opened, changes } = setup();
    const view = await auth.signIn();
    expect(view).toEqual({ state: 'signed-in', email: 'ivan@example.com' });
    expect(changes.map((c) => c.state)).toEqual(['signing-in', 'signed-in']);
    const authorize = opened[0]!;
    expect(authorize.origin + authorize.pathname).toBe(`${AUTH}/api/accounts/authorize`);
    expect(authorize.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    const exchange = server.calls.find((c) => c.form.get('grant_type') === 'authorization_code')!;
    expect(Object.fromEntries(exchange.form)).toMatchObject({ code: 'code-fake', client_id: 'oaiapp_fake1', redirect_uri: authorize.searchParams.get('redirect_uri'), resource: RESOURCE });
    // verifier подходит к challenge, отправленному в браузер.
    expect(createHash('sha256').update(exchange.form.get('code_verifier')!).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'));
    expect(store.record).toMatchObject({ clientId: 'oaiapp_fake1', hostId: HOST_ID, subject: 'user-1', email: 'ivan@example.com', accessToken: 'access-1', refreshToken: 'refresh-1' });
    expect(await auth.accessToken()).toBe('access-1');
    // Порт входа закрыт после ответа.
    const port = new URL(authorize.searchParams.get('redirect_uri')!).port;
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback?code=x&state=y`)).rejects.toThrow();
  });

  it('повторный вызов во время входа — тот же вход, браузер открыт один раз', async () => {
    const { auth, opened } = setup();
    const [a, b] = await Promise.all([auth.signIn(), auth.signIn()]);
    expect(a).toEqual(b);
    expect(opened).toHaveLength(1);
  });

  it('вход после истечения: сохранённый client_id, без agent_name_hint', async () => {
    const { auth, server, opened } = setup({ record: signedIn({ accessToken: undefined, refreshToken: undefined, expiresAt: undefined }) });
    expect(auth.view()).toEqual({ state: 'expired', email: 'ivan@example.com' });
    server.clientId = 'oaiapp_saved';
    expect((await auth.signIn()).state).toBe('signed-in');
    expect(opened[0]!.searchParams.get('client_id')).toBe('oaiapp_saved');
    expect(opened[0]!.searchParams.has('agent_name_hint')).toBe(false);
  });

  it('при первом входе без client_id в ответе браузера — регистрация не завершена', async () => {
    const { auth, store } = setup({ browser: (url) => ({ code: 'c', state: url.searchParams.get('state')! }) });
    expect(await auth.signIn()).toEqual({ state: 'signed-out', error: 'bad-response' });
    expect(store.record).toBeNull();
  });

  it('отмена и таймаут: своё состояние, порт закрыт, кнопка снова доступна', async () => {
    const cancelled = setup({ browser: () => null });
    const pending = cancelled.auth.signIn();
    await expect.poll(() => cancelled.opened.length).toBe(1);
    cancelled.auth.cancelSignIn();
    expect(await pending).toEqual({ state: 'signed-out', error: 'cancelled' });
    const port = new URL(cancelled.opened[0]!.searchParams.get('redirect_uri')!).port;
    await expect(fetch(`http://127.0.0.1:${port}/auth/callback`)).rejects.toThrow();

    const late = setup({ browser: () => null, timeoutMs: 50 });
    expect(await late.auth.signIn()).toEqual({ state: 'signed-out', error: 'timeout' });
    // Новый вход после неудачного возможен.
    expect(late.auth.view().state).toBe('signed-out');
  });

  it('отказ в браузере — denied, код не обменивается', async () => {
    const { auth, server } = setup({ browser: (url) => ({ error: 'access_denied', state: url.searchParams.get('state')! }) });
    expect(await auth.signIn()).toEqual({ state: 'signed-out', error: 'denied' });
    expect(server.calls).toHaveLength(0);
  });

  it('чужой state — отказ без обмена кода', async () => {
    const { auth, server } = setup({ browser: () => ({ code: 'c', state: 'forged', client_id: 'oaiapp_fake1' }) });
    expect(await auth.signIn()).toEqual({ state: 'signed-out', error: 'bad-response' });
    expect(server.calls).toHaveLength(0);
  });

  it('нет скоупа подписки — not-eligible, ничего не сохранено, полученный доступ отозван', async () => {
    const { auth, server, store } = setup();
    server.scope = 'openid profile email offline_access';
    expect(await auth.signIn()).toEqual({ state: 'signed-out', error: 'not-eligible' });
    expect(store.record).toBeNull();
    await expect.poll(() => server.calls.some((c) => c.url.endsWith('/oauth/revoke'))).toBe(true);
  });

  it('ID-токен не прошёл проверку (nonce, издатель) — bad-response, ничего не сохранено', async () => {
    for (const claims of [{ nonce: 'replayed' }, { iss: 'https://evil.example' }, { aud: 'oaiapp_other' }]) {
      const { auth, server, store } = setup();
      server.claims = claims;
      expect(await auth.signIn(), JSON.stringify(claims)).toEqual({ state: 'signed-out', error: 'bad-response' });
      expect(store.record).toBeNull();
    }
  });

  it('сеть, сбой сервера, отказ программе — network, server, not-eligible', async () => {
    const offline = setup();
    offline.server.tokenFails = true;
    expect((await offline.auth.signIn()).error).toBe('network');
    const broken = setup();
    broken.server.tokenStatus = 503;
    expect((await broken.auth.signIn()).error).toBe('server');
    const refused = setup();
    refused.server.tokenStatus = 401;
    refused.server.tokenBody = '{"error":"invalid_client"}';
    expect((await refused.auth.signIn()).error).toBe('not-eligible');
  });
});

describe('токен доступа', () => {
  it('сохранённый вход после перезапуска — «вошли», токен без обновления', async () => {
    const { auth, server } = setup({ record: signedIn() });
    expect(auth.view()).toEqual({ state: 'signed-in', email: 'ivan@example.com' });
    expect(await auth.accessToken()).toBe('access-old');
    expect(server.calls).toHaveLength(0);
  });

  it('за 5 минут до срока — обновление; два одновременных запроса делают одно обновление', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 12, 56) };
    const { auth, server, store } = setup({ record: signedIn(), clock });
    server.refreshDelayMs = 20;
    const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()]);
    expect([a, b]).toEqual(['access-r1', 'access-r1']);
    const refreshes = server.calls.filter((c) => c.form.get('grant_type') === 'refresh_token');
    expect(refreshes).toHaveLength(1);
    expect(Object.fromEntries(refreshes[0]!.form)).toEqual({ grant_type: 'refresh_token', client_id: 'oaiapp_saved', refresh_token: 'refresh-old', resource: RESOURCE });
    // Одноразовый refresh-токен заменён и сохранён вместе с доступом.
    expect(store.record).toMatchObject({ accessToken: 'access-r1', refreshToken: 'refresh-r1', expiresAt: clock.t + 3600_000 });
  });

  it('после 401 (invalidate) — обновление даже до срока', async () => {
    const { auth, server } = setup({ record: signedIn() });
    auth.invalidate();
    expect(await auth.accessToken()).toBe('access-r1');
    expect(await auth.accessToken()).toBe('access-r1');
    expect(server.calls.filter((c) => c.form.get('grant_type') === 'refresh_token')).toHaveLength(1);
  });

  it('отказ обновления — «истёк», ошибка signed-out, токены стёрты, client_id остался', async () => {
    const { auth, server, store, changes } = setup({ record: signedIn({ expiresAt: Date.UTC(2026, 11, 15, 12, 1) }) });
    server.refreshStatus = 400;
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'signed-out');
    expect(auth.view()).toEqual({ state: 'expired', email: 'ivan@example.com' });
    expect(changes.at(-1)?.state).toBe('expired');
    expect(store.record).toMatchObject({ clientId: 'oaiapp_saved' });
    expect(store.record?.accessToken).toBeUndefined();
    expect(store.record?.refreshToken).toBeUndefined();
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'signed-out');
  });

  it('сеть пропала при раннем обновлении — живой токен отдаётся, вход не теряется', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 12, 57) };
    const { auth, server } = setup({ record: signedIn(), clock });
    server.tokenFails = true;
    expect(await auth.accessToken()).toBe('access-old');
    expect(auth.view().state).toBe('signed-in');
    clock.t = Date.UTC(2026, 11, 15, 13, 1);
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'network');
    expect(auth.view().state).toBe('signed-in');
  });

  it('429 при обновлении истёкшего токена — rate-limited, вход и токены сохранены', async () => {
    const clock = { t: Date.UTC(2026, 11, 15, 13, 1) };
    const { auth, server, store } = setup({ record: signedIn(), clock });
    server.refreshStatus = 429;
    server.refreshBody = '{"error":"rate_limit_exceeded"}';
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'rate-limited');
    expect(auth.view()).toEqual({ state: 'signed-in', email: 'ivan@example.com' });
    expect(store.record).toMatchObject({ accessToken: 'access-old', refreshToken: 'refresh-old' });
    // Сбой прошёл — следующий запрос обновляет тем же refresh-токеном.
    server.refreshStatus = 200;
    expect(await auth.accessToken()).toBe('access-r1');
  });

  it('408, 5xx и 4xx с нетерминальным кодом — временный сбой; терминальные коды и 400/401 без кода — «истёк»', async () => {
    const temporary: [number, string | null, string][] = [
      [408, '', 'network'],
      [500, '', 'server'],
      [503, '{"error":"temporarily_unavailable"}', 'server'],
      [400, '{"error":"invalid_client"}', 'server'],
    ];
    for (const [status, body, code] of temporary) {
      const { auth, server, store } = setup({ record: signedIn({ expiresAt: Date.UTC(2026, 11, 15, 11) }) });
      server.refreshStatus = status;
      server.refreshBody = body;
      await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === code);
      expect(auth.view().state).toBe('signed-in');
      expect(store.record?.refreshToken).toBe('refresh-old');
    }
    const terminal: [number, string][] = [
      [400, '{"error":"invalid_grant"}'],
      [400, '{"error":"refresh_token_reused"}'],
      [401, '{"error":"refresh_token_invalidated"}'],
      [403, '{"error":"token_expired"}'],
      [400, ''],
      [401, '{}'],
    ];
    for (const [status, body] of terminal) {
      const { auth, server } = setup({ record: signedIn({ expiresAt: Date.UTC(2026, 11, 15, 11) }) });
      server.refreshStatus = status;
      server.refreshBody = body;
      await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'signed-out');
      expect(auth.view().state).toBe('expired');
    }
  });

  it('без входа — signed-out, сеть не трогается', async () => {
    const { auth, server } = setup();
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'signed-out');
    expect(server.calls).toHaveLength(0);
  });
});

describe('выход', () => {
  it('отзывает refresh-токен и стирает запись', async () => {
    const { auth, server, store } = setup({ record: signedIn() });
    await auth.signOut();
    const revoke = server.calls.find((c) => c.url === `${AUTH}/api/accounts/oauth/revoke`)!;
    expect(Object.fromEntries(revoke.form)).toEqual({ token: 'refresh-old', token_type_hint: 'refresh_token', client_id: 'oaiapp_saved' });
    expect(store.record).toBeNull();
    expect(auth.view()).toEqual({ state: 'signed-out' });
    await expect(auth.accessToken()).rejects.toSatisfy((e) => codeOf(e) === 'signed-out');
  });

  it('без сети запись всё равно стирается', async () => {
    const { auth, server, store } = setup({ record: signedIn() });
    server.revokeFails = true;
    await auth.signOut();
    expect(store.record).toBeNull();
    expect(auth.view().state).toBe('signed-out');
  });
});
