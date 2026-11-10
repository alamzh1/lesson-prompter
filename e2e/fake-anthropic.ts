import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Что сервер делает на очередной запрос. Без заданий отвечает потоком «Ответ N». */
export interface Script {
  status?: number;
  headers?: Record<string, string>;
  /** Сырое тело ответа с ошибкой. */
  body?: string;
  /** Куски текста ответа: каждый — отдельный text_delta. */
  chunks?: string[];
  /** Как настоящий API: перед текстом ping и блок thinking с signature_delta. Без кусков текстового блока нет вовсе. */
  thinking?: boolean;
  chunkDelayMs?: number;
  /** Задержка перед первым куском. */
  firstDelayMs?: number;
  stopReason?: string;
  /** Оборвать соединение после всех кусков. */
  abort?: boolean;
  /** После всех кусков молчать и не закрывать: зависший поток. */
  stall?: boolean;
  /** Событие error внутри потока вместо завершения. */
  streamError?: string;
  /** Сырые куски байтов вместо обычных событий. */
  rawBytes?: Buffer[];
  /** usage в message_start, как у настоящего API. */
  usage?: { input_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
  /** output_tokens в итоговом message_delta. */
  outputTokens?: number;
  /** Вернуть в теле все заголовки запроса: проверка, что они не попадают в сообщения об ошибках. */
  echoHeaders?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
  aborted: boolean;
}

export interface FakeAnthropic {
  url: string;
  requests: RecordedRequest[];
  /** Все обращения к серверу, в том числе не к API: например, загрузка картинки из ответа. */
  otherHits: string[];
  queue(...scripts: Script[]): void;
  close(): Promise<void>;
}

const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
export const textDelta = (text: string, index = 0) => event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeAnthropic(): Promise<FakeAnthropic> {
  const requests: RecordedRequest[] = [];
  const otherHits: string[] = [];
  const scripts: Script[] = [];
  const open = new Set<ServerResponse>();

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages') {
      otherHits.push(`${req.method} ${req.url}`);
      res.writeHead(404).end();
      return;
    }
    const raw: Buffer[] = [];
    for await (const part of req) raw.push(part as Buffer);
    const record: RecordedRequest = { method: req.method, path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(raw).toString('utf8')) as Record<string, unknown>, aborted: false };
    requests.push(record);
    res.on('close', () => {
      if (!res.writableEnded) record.aborted = true;
    });

    const script = scripts.shift() ?? { chunks: [`Ответ ${requests.length}`] };
    if (script.status && script.status !== 200) {
      res.writeHead(script.status, { 'content-type': 'application/json', ...script.headers });
      res.end(script.echoHeaders ? JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid: ${JSON.stringify(req.headers)}` } }) : (script.body ?? '{"type":"error","error":{"type":"api_error","message":"fail"}}'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...script.headers });
    if (script.rawBytes) {
      for (const bytes of script.rawBytes) {
        res.write(bytes);
        await wait(script.chunkDelayMs ?? 5);
      }
      res.end();
      return;
    }
    res.write(event('message_start', { type: 'message_start', message: { id: 'msg_fake', role: 'assistant', content: [], ...(script.usage ? { usage: script.usage } : {}) } }));
    if (script.thinking) {
      res.write(event('ping', { type: 'ping' }));
      res.write(event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }));
      res.write(event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ход мысли' } }));
      res.write(event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }));
      res.write(event('content_block_stop', { type: 'content_block_stop', index: 0 }));
    }
    const textIndex = script.thinking ? 1 : 0;
    const hasTextBlock = !script.thinking || (script.chunks?.length ?? 0) > 0;
    if (hasTextBlock) res.write(event('content_block_start', { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } }));
    if (script.firstDelayMs) await wait(script.firstDelayMs);
    for (const text of script.chunks ?? []) {
      if (res.destroyed) return;
      res.write(textDelta(text, textIndex));
      if (script.chunkDelayMs) await wait(script.chunkDelayMs);
    }
    if (script.abort) {
      res.destroy();
      return;
    }
    if (script.stall) return;
    if (script.streamError) {
      res.end(event('error', { type: 'error', error: { type: script.streamError, message: 'x' } }));
      return;
    }
    if (hasTextBlock) res.write(event('content_block_stop', { type: 'content_block_stop', index: textIndex }));
    res.write(event('message_delta', { type: 'message_delta', delta: { stop_reason: script.stopReason ?? 'end_turn' }, usage: { output_tokens: script.outputTokens ?? 1 } }));
    res.end(event('message_stop', { type: 'message_stop' }));
  };

  const server: Server = createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    void handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    otherHits,
    queue: (...next) => scripts.push(...next),
    close: () =>
      new Promise((resolve) => {
        for (const res of open) res.destroy();
        server.close(() => resolve());
      }),
  };
}
