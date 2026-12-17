// Что main открывает в системном браузере: только страницу входа на хосте auth и страницу лимитов ChatGPT.
// Любой другой адрес отвергается до shell.openExternal, откуда бы он ни пришёл.

import { CHATGPT_USAGE_URL } from '../../shared/answer-source';
import { AUTHORIZE_PATH, OPENAI_AUTH_BASE } from './pkce';

/** Подставной адрес входа только в тестах: не в упаковке, при LP_E2E=1 и только на этой машине. */
export function resolveAuthBase(env: Record<string, string | undefined>, isPackaged: boolean): string {
  if (isPackaged || env.LP_E2E !== '1' || !env.LP_OPENAI_AUTH_BASE) return OPENAI_AUTH_BASE;
  try {
    const url = new URL(env.LP_OPENAI_AUTH_BASE);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.origin : OPENAI_AUTH_BASE;
  } catch {
    return OPENAI_AUTH_BASE;
  }
}

export function externalUrlAllowed(url: string, authBase: string): boolean {
  if (url === CHATGPT_USAGE_URL) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const auth = new URL(authBase);
  return parsed.origin === auth.origin && parsed.username === '' && parsed.password === '' && parsed.pathname === AUTHORIZE_PATH;
}

/** Обёртка над shell.openExternal: чужой адрес не открывается и даёт ошибку. */
export function createExternalOpener(open: (url: string) => Promise<void>, authBase: string): (url: string) => Promise<void> {
  return async (url) => {
    if (!externalUrlAllowed(url, authBase)) throw new Error('external-url-refused');
    await open(url);
  };
}
