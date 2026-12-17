import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface FakeOpenAiRequest {
  /** Метод: GET у списка моделей, POST у остального. */
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** Поле multipart по имени (значения как UTF-8). */
  field(name: string): string[];
  /** Тело JSON (Responses API); не JSON — null. */
  json(): Record<string, unknown> | null;
  /** Клиент закрыл соединение до конца ответа. */
  aborted: boolean;
}

/** Что сервер делает на очередной POST /v1/responses. Без заданий отвечает потоком «Ответ OpenAI N». */
export interface ResponsesScript {
  status?: number;
  /** Сырое тело ответа с ошибкой (JSON). */
  body?: string;
  headers?: Record<string, string>;
  /** Куски текста: каждый — событие response.output_text.delta. */
  chunks?: string[];
  chunkDelayMs?: number;
  firstDelayMs?: number;
  /** usage в response.completed, как у настоящего API. */
  usage?: { input_tokens: number; output_tokens: number; cached_tokens?: number };
  /** Оборвать соединение после кусков, без response.completed. */
  abort?: boolean;
  /** После кусков молчать и не закрывать. */
  stall?: boolean;
  /** Завершить response.incomplete с этой причиной вместо response.completed. */
  incomplete?: string;
  /** Завершить response.failed с этим кодом ошибки. */
  failed?: string;
}

export interface FakeOpenAi {
  url: string;
  requests: FakeOpenAiRequest[];
  /** Запросы к Responses API. */
  responses(): FakeOpenAiRequest[];
  /** Ответ распознавания речи (/v1/audio/transcriptions). */
  setReply(reply: { status: number; text?: string }): void;
  queue(...scripts: ResponsesScript[]): void;
  /** Ответ GET /v1/models: идентификаторы или статус ошибки. */
  setModels(models: string[] | { status: number }): void;
  /** Модели подписки ChatGPT в том же ответе /v1/models: {models:[{slug, display_name, visibility}]}. */
  setPlanModels(models: { slug: string; display_name: string; visibility: string }[]): void;
  close(): Promise<void>;
}

const event = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Подставной OpenAI для тестов: распознавание, Responses API и список моделей. Настоящих запросов нет. */
export async function startFakeOpenAi(): Promise<FakeOpenAi> {
  const requests: FakeOpenAiRequest[] = [];
  const sockets = new Set<Socket>();
  const scripts: ResponsesScript[] = [];
  let reply: { status: number; text?: string } = { status: 200, text: 'Ответ подставного OpenAI' };
  let models: string[] | { status: number } = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-4o', 'gpt-transcribe', 'text-embedding-3-small'];
  let planModels = [
    { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
    { slug: 'gpt-6-hidden', display_name: 'GPT-6 Hidden', visibility: 'hide' },
    { slug: 'gpt-6-mini', display_name: 'GPT-6 mini', visibility: 'list' },
  ];
  let answered = 0;

  const respond = async (res: ServerResponse) => {
    answered++;
    const script = scripts.shift() ?? { chunks: [`Ответ OpenAI ${answered}`] };
    if (script.status && script.status !== 200) {
      res.writeHead(script.status, { 'content-type': 'application/json', ...script.headers });
      res.end(script.body ?? '{"error":{"message":"fail","type":"server_error","code":null}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...script.headers });
    res.write(event('response.created', { response: { id: 'resp_fake', status: 'in_progress' } }));
    if (script.firstDelayMs) await wait(script.firstDelayMs);
    for (const text of script.chunks ?? []) {
      if (res.destroyed) return;
      res.write(event('response.output_text.delta', { item_id: 'msg_fake', output_index: 0, content_index: 0, delta: text }));
      if (script.chunkDelayMs) await wait(script.chunkDelayMs);
    }
    if (script.abort) {
      res.destroy();
      return;
    }
    if (script.stall) return;
    const usage = script.usage
      ? { input_tokens: script.usage.input_tokens, input_tokens_details: { cached_tokens: script.usage.cached_tokens ?? 0 }, output_tokens: script.usage.output_tokens }
      : { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1 };
    if (script.failed) {
      res.end(event('response.failed', { response: { id: 'resp_fake', status: 'failed', error: { code: script.failed, message: 'x' } } }));
      return;
    }
    if (script.incomplete) {
      res.end(event('response.incomplete', { response: { id: 'resp_fake', status: 'incomplete', incomplete_details: { reason: script.incomplete }, usage } }));
      return;
    }
    res.end(event('response.completed', { response: { id: 'resp_fake', status: 'completed', usage } }));
  };

  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const record: FakeOpenAiRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
        field: (name) => [...body.toString('latin1').matchAll(new RegExp(`name="${name.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^\\r]*)\\r\\n`, 'g'))].map((m) => Buffer.from(m[1]!, 'latin1').toString('utf8')),
        json: () => {
          try {
            return JSON.parse(body.toString('utf8')) as Record<string, unknown>;
          } catch {
            return null;
          }
        },
        aborted: false,
      };
      requests.push(record);
      res.on('close', () => {
        if (!res.writableEnded) record.aborted = true;
      });
      if (req.url === '/v1/responses') {
        void respond(res);
        return;
      }
      if (req.url === '/v1/models') {
        if (!Array.isArray(models)) {
          res.writeHead(models.status, { 'content-type': 'application/json' });
          res.end('{"error":{"message":"x"}}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        // Ключ читает data, подписка — models: один ответ годится обоим, как разные аккаунты одного сервера.
        res.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model', created: 0, owned_by: 'openai' })), models: planModels }));
        return;
      }
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.status === 200 ? { text: reply.text ?? '' } : { error: { message: 'x' } }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    responses: () => requests.filter((r) => r.url === '/v1/responses'),
    setReply: (next) => {
      reply = next;
    },
    queue: (...next) => scripts.push(...next),
    setModels: (next) => {
      models = next;
    },
    setPlanModels: (next) => {
      planModels = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}
