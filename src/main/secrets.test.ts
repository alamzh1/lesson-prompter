import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProviderSecrets, createSecrets, type EncryptionApi } from './secrets';

const KEY = 'sk-fake-secrets-test-0123456789';
const crypto: EncryptionApi = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8').reverse(),
  decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString('utf8'),
};

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lp-secrets-'));
  file = join(dir, 'api-key.enc');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ключи провайдеров речи', () => {
  it('у каждого провайдера свой зашифрованный файл, отдельно от ключа Anthropic', () => {
    const anthropic = createSecrets(crypto, file);
    anthropic.setApiKey('sk-anthropic');
    const secrets = createProviderSecrets(crypto, dir).for('deepgram');
    expect(secrets.hasApiKey()).toBe(false);
    expect(secrets.setApiKey(KEY)).toBeNull();
    expect(secrets.getApiKey()).toBe(KEY);
    expect(anthropic.getApiKey()).toBe('sk-anthropic');
    const path = join(dir, 'deepgram-key.enc');
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).toString('utf8')).not.toContain(KEY);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    secrets.deleteApiKey();
    expect(secrets.hasApiKey()).toBe(false);
    expect(anthropic.hasApiKey()).toBe(true);
  });
});

describe('secrets', () => {
  it('сохраняет зашифрованным: в файле нет открытого текста, доступ только у владельца', () => {
    const secrets = createSecrets(crypto, file);
    expect(secrets.hasApiKey()).toBe(false);
    expect(secrets.setApiKey(`  ${KEY}\n`)).toBeNull();
    expect(secrets.hasApiKey()).toBe(true);
    expect(secrets.getApiKey()).toBe(KEY);
    expect(readFileSync(file).toString('utf8')).not.toContain(KEY);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('шифрование недоступно: отказ, на диске ничего', () => {
    const secrets = createSecrets({ ...crypto, isEncryptionAvailable: () => false }, file);
    expect(secrets.setApiKey(KEY)).toBe('encryption-unavailable');
    expect(existsSync(file)).toBe(false);
    expect(secrets.encryptionAvailable()).toBe(false);
  });

  it('неверный вид ключа: не пишем и не шифруем', () => {
    const secrets = createSecrets(crypto, file);
    for (const bad of ['', '   ', 'с русскими', 'two words', 'line\nbreak']) expect(secrets.setApiKey(bad)).toBe('invalid-key');
    expect(existsSync(file)).toBe(false);
  });

  it('удаление; повторное удаление не падает', () => {
    const secrets = createSecrets(crypto, file);
    secrets.setApiKey(KEY);
    secrets.deleteApiKey();
    secrets.deleteApiKey();
    expect(secrets.hasApiKey()).toBe(false);
    expect(secrets.getApiKey()).toBeNull();
  });

  it('файл не расшифровывается: ключа как бы нет, исключение не вылетает', () => {
    const secrets = createSecrets(
      {
        ...crypto,
        decryptString: () => {
          throw new Error('bad');
        },
      },
      file,
    );
    writeFileSync(file, 'x');
    expect(secrets.getApiKey()).toBeNull();
  });
});

describe('повреждённый ключ не выдаётся за сохранённый', () => {
  const brokenCrypto: EncryptionApi = { ...crypto, decryptString: () => { throw new Error('Error while decrypting the ciphertext'); } };

  it('файл есть, расшифровать нельзя: ключа нет, но он помечен повреждённым — чтобы вписать заново', () => {
    createSecrets(crypto, file).setApiKey(KEY);
    const secrets = createSecrets(brokenCrypto, file);
    expect(secrets.hasApiKey()).toBe(false);
    expect(secrets.getApiKey()).toBeNull();
    expect(secrets.isDamaged()).toBe(true);
  });

  it('расшифровалось в мусор или пустоту: тоже не ключ', () => {
    writeFileSync(file, 'x');
    for (const plain of ['', '  ', 'ключ с пробелами и русским']) {
      const secrets = createSecrets({ ...crypto, decryptString: () => plain }, file);
      expect(secrets.hasApiKey(), JSON.stringify(plain)).toBe(false);
      expect(secrets.isDamaged(), JSON.stringify(plain)).toBe(true);
    }
  });

  it('шифрование недоступно: файл лежит, но пользоваться им нельзя — ключом не считается', () => {
    createSecrets(crypto, file).setApiKey(KEY);
    expect(createSecrets({ ...crypto, isEncryptionAvailable: () => false }, file).hasApiKey()).toBe(false);
  });

  it('целый ключ: сохранён и не повреждён; нет файла: не повреждён, просто нет', () => {
    const secrets = createSecrets(crypto, file);
    expect(secrets.isDamaged()).toBe(false);
    secrets.setApiKey(KEY);
    expect(secrets.hasApiKey()).toBe(true);
    expect(secrets.isDamaged()).toBe(false);
  });
});
