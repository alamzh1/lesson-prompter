// Проверка ID-токена OpenAI на node:crypto: подпись RS256 по JWKS, издатель, получатель, срок, nonce.
// Без библиотек: формат узкий (только RS256), и каждое правило проверено тестом.

import { createPublicKey, verify, type JsonWebKeyInput } from 'node:crypto';

/** Открытый ключ JWKS: читаются только поля, нужные для выбора ключа; остальное отдаётся node:crypto как есть. */
export interface Jwk {
  kty?: string;
  kid?: string;
  alg?: string;
  use?: string;
  [field: string]: unknown;
}

export interface Jwks {
  keys: Jwk[];
}

export interface IdClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  email?: string;
}

export interface VerifyOptions {
  issuer: string;
  /** Выданный client_id. */
  audience: string;
  nonce: string;
  /** Миллисекунды эпохи. */
  now: number;
}

/** Расхождение часов компьютера и сервера, которое ещё терпим. */
const CLOCK_SKEW_S = 60;

export class IdTokenError extends Error {}

function decodePart(part: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new IdTokenError('format');
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new IdTokenError('format');
    return value as Record<string, unknown>;
  } catch {
    throw new IdTokenError('format');
  }
}

function pickKey(jwks: Jwks, kid: unknown): Jwk {
  const candidates = (Array.isArray(jwks.keys) ? jwks.keys : []).filter((k) => k.kty === 'RSA' && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === 'RS256'));
  // С kid — только ключ с тем же kid (ротация ключей); без kid — только если ключ единственный.
  const key = typeof kid === 'string' ? candidates.find((k) => k.kid === kid) : candidates.length === 1 ? candidates[0] : undefined;
  if (!key) throw new IdTokenError('key');
  return key;
}

/** Бросает IdTokenError при любом расхождении. Разбирает только то, что нужно программе. */
export function verifyIdToken(token: string, jwks: Jwks, options: VerifyOptions): IdClaims {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) throw new IdTokenError('format');
  const [head, body, signature] = parts as [string, string, string];
  const header = decodePart(head);
  // Только RS256: «none» и симметричные алгоритмы отвергаются до проверки подписи.
  if (header.alg !== 'RS256') throw new IdTokenError('alg');
  const jwk = pickKey(jwks, header.kid);
  let valid = false;
  try {
    valid = verify('sha256', Buffer.from(`${head}.${body}`, 'ascii'), createPublicKey({ key: jwk as JsonWebKeyInput['key'], format: 'jwk' }), Buffer.from(signature, 'base64url'));
  } catch {
    valid = false;
  }
  if (!valid) throw new IdTokenError('signature');

  const claims = decodePart(body);
  if (claims.iss !== options.issuer) throw new IdTokenError('iss');
  const aud = claims.aud;
  const audOk = typeof aud === 'string' ? aud === options.audience : Array.isArray(aud) && aud.includes(options.audience) && (aud.length === 1 || claims.azp === options.audience);
  if (!audOk) throw new IdTokenError('aud');
  const nowS = options.now / 1000;
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp + CLOCK_SKEW_S <= nowS) throw new IdTokenError('exp');
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS) throw new IdTokenError('nbf');
  if (typeof claims.nonce !== 'string' || claims.nonce !== options.nonce) throw new IdTokenError('nonce');
  if (typeof claims.sub !== 'string' || claims.sub === '') throw new IdTokenError('sub');
  return {
    iss: claims.iss,
    sub: claims.sub,
    aud: aud as string | string[],
    exp: claims.exp,
    nonce: claims.nonce,
    ...(typeof claims.email === 'string' && claims.email !== '' ? { email: claims.email } : {}),
  };
}
