import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface FakeOpenAiRequest {
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** Поле multipart по имени (значения как UTF-8). */
  field(name: string): string[];
}

export interface FakeOpenAi {
  url: string;
  requests: FakeOpenAiRequest[];
  setReply(reply: { status: number; text?: string }): void;
  close(): Promise<void>;
}

/** Подставной OpenAI для тестов: настоящих запросов нет. */
export async function startFakeOpenAi(): Promise<FakeOpenAi> {
  const requests: FakeOpenAiRequest[] = [];
  const sockets = new Set<Socket>();
  let reply: { status: number; text?: string } = { status: 200, text: 'Ответ подставного OpenAI' };
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      requests.push({
        url: req.url ?? '',
        headers: req.headers,
        body,
        field: (name) => [...body.toString('latin1').matchAll(new RegExp(`name="${name.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^\\r]*)\\r\\n`, 'g'))].map((m) => Buffer.from(m[1]!, 'latin1').toString('utf8')),
      });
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
    setReply: (next) => {
      reply = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}
