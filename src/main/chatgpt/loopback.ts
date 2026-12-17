// Приёмник ответа браузера при входе: http://127.0.0.1:<порт>/auth/callback.
// Живёт только на время входа, слушает только 127.0.0.1 и принимает ровно один ответ на свой путь.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CALLBACK_PATH } from './pkce';

export interface Loopback {
  port: number;
  redirectUri: string;
  /** Параметры первого запроса на /auth/callback. Отмена сигнала закрывает приёмник. */
  waitForCode(signal: AbortSignal): Promise<URLSearchParams>;
  close(): void;
}

export interface LoopbackOptions {
  /** Порт из примеров OpenAI; занят — берётся любой свободный (меняться может только порт). */
  preferredPort?: number;
  /** Текст страницы в браузере после ответа. */
  page?: string;
}

export const PREFERRED_PORT = 1455;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function pageHtml(text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Lesson Prompter</title></head><body style="font:16px system-ui,sans-serif;margin:3em auto;max-width:32em;text-align:center"><p>${escapeHtml(text)}</p></body></html>`;
}

export async function startLoopback(options: LoopbackOptions = {}): Promise<Loopback> {
  let settled = false;
  let resolveCode!: (params: URLSearchParams) => void;
  let rejectCode!: (reason: unknown) => void;
  const code = new Promise<URLSearchParams>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Без обработчика отклонение до waitForCode стало бы «необработанным».
  code.catch(() => undefined);
  let port = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Host сверяется: страница из интернета через подмену DNS сюда не достучится.
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (settled || req.method !== 'GET' || req.headers.host !== `127.0.0.1:${port}` || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end();
      return;
    }
    settled = true;
    // Страница без параметров запроса: код не отражается и не уходит дальше по Referer.
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      connection: 'close',
    });
    res.end(pageHtml(options.page ?? ''), () => close());
    resolveCode(url.searchParams);
  });
  server.keepAliveTimeout = 1;

  const close = () => {
    if (!settled) {
      settled = true;
      rejectCode(new DOMException('Aborted', 'AbortError'));
    }
    server.close();
    server.closeAllConnections();
  };

  const listen = (wanted: number) =>
    new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(wanted, '127.0.0.1');
    });
  try {
    await listen(options.preferredPort ?? PREFERRED_PORT);
  } catch {
    await listen(0);
  }
  port = (server.address() as AddressInfo).port;

  return {
    port,
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    waitForCode(signal) {
      if (signal.aborted) close();
      else signal.addEventListener('abort', close, { once: true });
      return code.finally(() => signal.removeEventListener('abort', close));
    },
    close,
  };
}
