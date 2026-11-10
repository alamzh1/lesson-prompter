import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SaveKeyError } from '../shared/ipc';
import type { SttKeyProvider } from '../shared/stt';

export interface EncryptionApi {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SecretsService {
  setApiKey(key: string): SaveKeyError | null;
  /** Есть ключ, которым можно пользоваться: файл есть и расшифровывается в похожее на ключ. */
  hasApiKey(): boolean;
  /** Файл есть, но ключа из него не получить (повреждён, другой профиль системы, шифрование недоступно): вписать заново. */
  isDamaged(): boolean;
  getApiKey(): string | null;
  deleteApiKey(): void;
  encryptionAvailable(): boolean;
}

// В заголовок HTTP попадает только печатный ASCII; иначе fetch упал бы с ошибкой, содержащей значение.
const KEY_SHAPE = /^[\x21-\x7e]+$/;

/** Ключи провайдеров речи: у каждого свой файл, отдельно от ключа Anthropic. */
export function createProviderSecrets(crypto: EncryptionApi, dir: string): { for(provider: SttKeyProvider): SecretsService } {
  return { for: (provider) => createSecrets(crypto, join(dir, `${provider}-key.enc`)) };
}

/** Ключ хранится только зашифрованным, в отдельном файле; при недоступном шифровании не сохраняется вовсе. */
export function createSecrets(crypto: EncryptionApi, filePath: string): SecretsService {
  const read = (): string | null => {
    if (!existsSync(filePath) || !crypto.isEncryptionAvailable()) return null;
    try {
      const value = crypto.decryptString(readFileSync(filePath));
      return KEY_SHAPE.test(value) ? value : null;
    } catch {
      return null;
    }
  };
  return {
    setApiKey(key) {
      const value = key.trim();
      if (!KEY_SHAPE.test(value)) return 'invalid-key';
      if (!crypto.isEncryptionAvailable()) return 'encryption-unavailable';
      try {
        writeFileSync(filePath, crypto.encryptString(value), { mode: 0o600 });
        chmodSync(filePath, 0o600);
        return null;
      } catch {
        return 'write-failed';
      }
    },
    hasApiKey: () => read() !== null,
    isDamaged: () => existsSync(filePath) && read() === null,
    getApiKey: read,
    deleteApiKey() {
      rmSync(filePath, { force: true });
    },
    encryptionAvailable: () => crypto.isEncryptionAvailable(),
  };
}
