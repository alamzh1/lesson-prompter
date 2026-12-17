import { describe, expect, it } from 'vitest';
import { buildAuthorizeUrl, createPkce, parseCallback, pkceChallenge, randomState } from './pkce';

// Значения подставные: тест сверяет форму запроса, настоящих учёток здесь нет.
const base = {
  authBase: 'https://auth.openai.com',
  hostId: 'urn:uuid:0b6f3f0e-1111-4222-8333-944455556666',
  redirectUri: 'http://127.0.0.1:1455/auth/callback',
  state: 'state-fake',
  nonce: 'nonce-fake',
  challenge: 'challenge-fake',
  resource: 'https://api.openai.com/v1',
};

describe('PKCE и случайные значения', () => {
  it('challenge — base64url(SHA-256(verifier)) без выравнивания', () => {
    // SHA-256("abc") = ba7816bf…15ad (FIPS 180-2), в base64url:
    expect(pkceChallenge('abc')).toBe('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
  });

  it('verifier из 43+ знаков base64url, каждый раз новый; challenge к нему подходит', () => {
    const a = createPkce();
    const b = createPkce();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.challenge).toBe(pkceChallenge(a.verifier));
    expect(a.challenge).not.toContain('=');
  });

  it('state и nonce — 256 бит случайности, не повторяются', () => {
    const seen = new Set(Array.from({ length: 50 }, () => randomState()));
    expect(seen.size).toBe(50);
    for (const value of seen) expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('адрес входа', () => {
  it('первый вход: dynamic_agent_client, имя программы, host id, все параметры OAuth', () => {
    const url = new URL(buildAuthorizeUrl({ ...base, clientId: null }));
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    const q = url.searchParams;
    expect(q.get('client_id')).toBe('dynamic_agent_client');
    expect(q.get('agent_name_hint')).toBe('Lesson Prompter');
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('redirect_uri')).toBe(base.redirectUri);
    expect(q.get('scope')).toBe('openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    expect(q.get('resource')).toBe('https://api.openai.com/v1');
    expect(q.get('state')).toBe('state-fake');
    expect(q.get('nonce')).toBe('nonce-fake');
    expect(q.get('code_challenge')).toBe('challenge-fake');
    expect(q.get('code_challenge_method')).toBe('S256');
    // Токенов и verifier в адресе нет никогда.
    expect(url.search).not.toMatch(/verifier|token=|id_token_hint/);
  });

  it('повторный вход: сохранённый client_id, без agent_name_hint, host id тот же', () => {
    const q = new URL(buildAuthorizeUrl({ ...base, clientId: 'oaiapp_fake123' })).searchParams;
    expect(q.get('client_id')).toBe('oaiapp_fake123');
    expect(q.has('agent_name_hint')).toBe(false);
    expect(q.get('ext_agent_host_id')).toBe(base.hostId);
  });
});

describe('ответ браузера на loopback', () => {
  it('код и выданный client_id при совпавшем state', () => {
    expect(parseCallback('code=c-fake&state=state-fake&client_id=oaiapp_x&scope=openid+chatgpt.tokens.use.direct', 'state-fake')).toEqual({
      ok: true,
      code: 'c-fake',
      clientId: 'oaiapp_x',
      scope: 'openid chatgpt.tokens.use.direct',
    });
    expect(parseCallback(new URLSearchParams({ code: 'c', state: 's' }), 's')).toEqual({ ok: true, code: 'c' });
  });

  it('чужой или пустой state — отказ раньше всего остального, даже раньше ошибки', () => {
    expect(parseCallback('code=c&state=other', 'state-fake')).toEqual({ ok: false, error: 'bad-response' });
    expect(parseCallback('code=c', 'state-fake')).toEqual({ ok: false, error: 'bad-response' });
    expect(parseCallback('error=access_denied&state=other', 'state-fake')).toEqual({ ok: false, error: 'bad-response' });
    expect(parseCallback('code=c&state=', '')).toEqual({ ok: false, error: 'bad-response' });
  });

  it('отказ в браузере — denied; программа не допущена — not-eligible; без кода — bad-response', () => {
    expect(parseCallback('error=access_denied&state=s', 's')).toEqual({ ok: false, error: 'denied' });
    expect(parseCallback('error=unauthorized_client&state=s', 's')).toEqual({ ok: false, error: 'not-eligible' });
    expect(parseCallback('error=server_error&state=s', 's')).toEqual({ ok: false, error: 'server' });
    expect(parseCallback('state=s', 's')).toEqual({ ok: false, error: 'bad-response' });
  });
});
