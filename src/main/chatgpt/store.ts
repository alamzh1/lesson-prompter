// Вход ChatGPT на диске: одна зашифрованная запись (safeStorage), права 0600, запись атомарная.
// Без шифрования не пишется вовсе: токены открытым текстом на диск не попадают.

import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { EncryptionApi } from '../secrets';

export interface ChatgptRecord {
  /** Выданный при первом входе client_id: по нему и обновление, и отзыв, и повторный вход. */
  clientId: string;
  hostId: string;
  issuer: string;
  /** sub из ID-токена: кто вошёл. */
  subject: string;
  /** Только для показа «Вы вошли: …». */
  email?: string;
  /** Нет токенов — вход истёк: client_id и почта остаются для повторного входа. */
  accessToken?: string;
  refreshToken?: string;
  /** Миллисекунды эпохи. */
  expiresAt?: number;
  scopes: string[];
  savedAt: number;
}

export interface ChatgptTokenStore {
  read(): ChatgptRecord | null;
  /** Бросает, если записать нельзя (нет шифрования, диск). */
  write(record: ChatgptRecord): void;
  clear(): void;
}

const isString = (v: unknown): v is string => typeof v === 'string';
const optional = (v: unknown, check: (x: unknown) => boolean) => v === undefined || check(v);

function parseRecord(text: string): ChatgptRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  const ok =
    isString(r.clientId) &&
    r.clientId !== '' &&
    isString(r.hostId) &&
    isString(r.issuer) &&
    isString(r.subject) &&
    Array.isArray(r.scopes) &&
    r.scopes.every(isString) &&
    typeof r.savedAt === 'number' &&
    optional(r.email, isString) &&
    optional(r.accessToken, isString) &&
    optional(r.refreshToken, isString) &&
    optional(r.expiresAt, (x) => typeof x === 'number' && Number.isFinite(x));
  return ok ? (r as unknown as ChatgptRecord) : null;
}

export function createChatgptTokenStore(crypto: EncryptionApi, filePath: string): ChatgptTokenStore {
  return {
    read() {
      if (!existsSync(filePath) || !crypto.isEncryptionAvailable()) return null;
      try {
        return parseRecord(crypto.decryptString(readFileSync(filePath)));
      } catch {
        return null;
      }
    },
    write(record) {
      if (!crypto.isEncryptionAvailable()) throw new Error('encryption-unavailable');
      const data = crypto.encryptString(JSON.stringify(record));
      // Сначала полный временный файл 0600 рядом, затем rename: оборванная запись не портит прежний вход.
      const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
        chmodSync(tmp, 0o600);
        renameSync(tmp, filePath);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    clear() {
      rmSync(filePath, { force: true });
    },
  };
}
