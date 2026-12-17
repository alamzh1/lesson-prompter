import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyIdToken, type Jwks } from './jwt';

// Ключи создаются здесь же: подпись проверяется по-настоящему, но никакого настоящего ключа OpenAI в тесте нет.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks: Jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const OPTIONS = { issuer: 'https://auth.openai.com', audience: 'oaiapp_fake', nonce: 'nonce-fake', now: NOW };
const claims = (extra: Record<string, unknown> = {}) => ({ iss: OPTIONS.issuer, sub: 'user-1', aud: 'oaiapp_fake', exp: NOW / 1000 + 3600, iat: NOW / 1000, nonce: 'nonce-fake', email: 'ivan@example.com', ...extra });

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(body: Record<string, unknown>, opts: { key?: KeyObject; header?: Record<string, unknown> } = {}): string {
  const head = part({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...opts.header });
  const payload = part(body);
  const signature = sign('sha256', Buffer.from(`${head}.${payload}`), opts.key ?? privateKey).toString('base64url');
  return `${head}.${payload}.${signature}`;
}

describe('проверка ID-токена', () => {
  it('верная подпись RS256 по JWKS, iss, aud, exp, nonce — отдаёт sub и почту', () => {
    expect(verifyIdToken(token(claims()), jwks, OPTIONS)).toMatchObject({ sub: 'user-1', email: 'ivan@example.com' });
    // aud массивом с выданным client_id тоже годится, если azp — он же.
    expect(verifyIdToken(token(claims({ aud: ['oaiapp_fake', 'x'], azp: 'oaiapp_fake' })), jwks, OPTIONS).sub).toBe('user-1');
  });

  it('подпись чужим ключом, испорченная подпись, подменённое тело — отказ', () => {
    expect(() => verifyIdToken(token(claims(), { key: other.privateKey }), jwks, OPTIONS)).toThrow();
    const good = token(claims());
    const [h, , s] = good.split('.');
    expect(() => verifyIdToken(`${h}.${part(claims({ sub: 'attacker' }))}.${s}`, jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(`${good.slice(0, -4)}AAAA`, jwks, OPTIONS)).toThrow();
  });

  it('alg не RS256 (none, HS256) и неизвестный kid — отказ', () => {
    const [, p] = token(claims()).split('.');
    expect(() => verifyIdToken(`${part({ alg: 'none', kid: 'k1' })}.${p}.`, jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims(), { header: { alg: 'HS256' } }), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims(), { header: { kid: 'k2' } }), jwks, OPTIONS)).toThrow();
  });

  it('чужой издатель, чужой client_id, истёкший срок, другой nonce, нет sub — отказ', () => {
    expect(() => verifyIdToken(token(claims({ iss: 'https://evil.example' })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ aud: 'oaiapp_other' })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ aud: ['oaiapp_fake', 'x'] })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ exp: NOW / 1000 - 600 })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ exp: undefined })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ nonce: 'replayed' })), jwks, OPTIONS)).toThrow();
    expect(() => verifyIdToken(token(claims({ sub: '' })), jwks, OPTIONS)).toThrow();
  });

  it('не JWT вовсе — отказ без падения разбора', () => {
    for (const bad of ['', 'abc', 'a.b', 'a.b.c', '...']) expect(() => verifyIdToken(bad, jwks, OPTIONS), bad).toThrow();
  });
});
