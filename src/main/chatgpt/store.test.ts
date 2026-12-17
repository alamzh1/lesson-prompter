import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EncryptionApi } from '../secrets';
import { createChatgptTokenStore, type ChatgptRecord } from './store';

// Подставное «шифрование» обратимо и видно глазом: проверяется, что открытого текста в файле нет.
const crypto: EncryptionApi = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a)),
  decryptString: (encrypted) => Buffer.from(Buffer.from(encrypted).map((b) => b ^ 0x5a)).toString('utf8'),
};

const record: ChatgptRecord = {
  clientId: 'oaiapp_fake',
  hostId: 'urn:uuid:0b6f3f0e-1111-4222-8333-944455556666',
  issuer: 'https://auth.openai.com',
  subject: 'user-1',
  email: 'ivan@example.com',
  accessToken: 'access-MARKER-fake',
  refreshToken: 'refresh-MARKER-fake',
  expiresAt: 1_800_000_000_000,
  scopes: ['openid', 'chatgpt.tokens.use.direct'],
  savedAt: 1_700_000_000_000,
};

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lp-chatgpt-store-'));
  file = join(dir, 'chatgpt-auth.enc');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('хранилище входа ChatGPT', () => {
  it('пишет одну зашифрованную запись с правами 0600 и читает её обратно', () => {
    const store = createChatgptTokenStore(crypto, file);
    store.write(record);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const raw = readFileSync(file).toString('latin1');
    expect(raw).not.toContain('MARKER');
    expect(raw).not.toContain('oaiapp_fake');
    expect(store.read()).toEqual(record);
    // Атомарно: временных файлов рядом не остаётся.
    expect(readdirSync(dir)).toEqual(['chatgpt-auth.enc']);
  });

  it('перезапись заменяет запись целиком; clear удаляет файл', () => {
    const store = createChatgptTokenStore(crypto, file);
    store.write(record);
    store.write({ ...record, accessToken: 'access-2-fake' });
    expect(store.read()?.accessToken).toBe('access-2-fake');
    store.clear();
    expect(existsSync(file)).toBe(false);
    expect(store.read()).toBeNull();
    store.clear();
  });

  it('испорченный файл, чужая форма, шифрование недоступно — записи нет, без падения', () => {
    writeFileSync(file, 'мусор');
    expect(createChatgptTokenStore(crypto, file).read()).toBeNull();
    writeFileSync(file, crypto.encryptString(JSON.stringify({ clientId: 5 })));
    expect(createChatgptTokenStore(crypto, file).read()).toBeNull();
    createChatgptTokenStore(crypto, file).write(record);
    const locked = { ...crypto, isEncryptionAvailable: () => false };
    expect(createChatgptTokenStore(locked, file).read()).toBeNull();
  });

  it('без шифрования запись не делается вовсе: открытым текстом токен на диск не попадает', () => {
    const locked = { ...crypto, isEncryptionAvailable: () => false };
    expect(() => createChatgptTokenStore(locked, file).write(record)).toThrow();
    expect(existsSync(file)).toBe(false);
  });
});
