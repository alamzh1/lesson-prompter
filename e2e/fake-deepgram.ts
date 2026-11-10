import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface ResultOptions {
  isFinal?: boolean;
  speechFinal?: boolean;
  fromFinalize?: boolean;
  /** Секунды от начала звука этого соединения. */
  start?: number;
  duration?: number;
}

export interface FakeConnection {
  url: string;
  params: URLSearchParams;
  headers: IncomingMessage['headers'];
  socket: WebSocket;
  /** Весь полученный звук. */
  audio(): Buffer;
  /** Управляющие сообщения: { type: 'Finalize' } и другие. */
  controls: { type: string }[];
  lastAudioAt: number;
  send(message: unknown): void;
  results(text: string, options?: ResultOptions): void;
  /** Обрыв без рукопожатия закрытия. */
  kill(): void;
}

export interface FakeDeepgram {
  url: string;
  connections: FakeConnection[];
  /** Все рукопожатия, включая отклонённые. */
  attempts: { url: string; at: number; headers: IncomingMessage['headers'] }[];
  /** Ответить на следующие рукопожатия этими кодами. */
  rejectNext(...replies: { status: number; body?: string }[]): void;
  /** Пока включено, все рукопожатия получают 503: сервиса «нет». */
  setDown(down: boolean): void;
  /** Вызывается на каждый кадр звука. */
  onAudio(cb: ((connection: FakeConnection, bytes: Buffer) => void) | null): void;
  /** Вызывается на каждое управляющее сообщение. */
  onControl(cb: ((connection: FakeConnection, message: { type: string }) => void) | null): void;
  close(): Promise<void>;
}

/** keepAudio: false — длинный прогон: звук не копится в памяти сервера. */
export async function startFakeDeepgram(options: { autoPong?: boolean; keepAudio?: boolean } = {}): Promise<FakeDeepgram> {
  const keepAudio = options.keepAudio ?? true;
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, autoPong: options.autoPong ?? true });
  const connections: FakeConnection[] = [];
  const attempts: FakeDeepgram['attempts'] = [];
  const rejects: { status: number; body?: string }[] = [];
  const sockets = new Set<Socket>();
  let down = false;
  let audioHandler: ((connection: FakeConnection, bytes: Buffer) => void) | null = null;
  let controlHandler: ((connection: FakeConnection, message: { type: string }) => void) | null = null;

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => {
    attempts.push({ url: request.url ?? '', at: Date.now(), headers: request.headers });
    const reject = rejects.shift() ?? (down ? { status: 503 } : null);
    if (reject) {
      const body = reject.body ?? '';
      socket.end(`HTTP/1.1 ${reject.status} Rejected\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\ndg-error: ${body.replace(/\r?\n/g, ' ')}\r\n\r\n${body}`);
      return;
    }
    wss.handleUpgrade(request, socket as Socket, head, (ws) => {
      const chunks: Buffer[] = [];
      const url = request.url ?? '';
      const connection: FakeConnection = {
        url,
        params: new URL(url, 'ws://localhost').searchParams,
        headers: request.headers,
        socket: ws,
        audio: () => Buffer.concat(chunks),
        controls: [],
        lastAudioAt: 0,
        send: (message) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
        },
        results: (text, o = {}) =>
          connection.send({
            type: 'Results',
            channel_index: [0, 1],
            start: o.start ?? 0,
            duration: o.duration ?? 1,
            is_final: o.isFinal ?? false,
            speech_final: o.speechFinal ?? false,
            from_finalize: o.fromFinalize ?? false,
            channel: { alternatives: [{ transcript: text, confidence: 0.9, words: [] }] },
          }),
        kill: () => ws.terminate(),
      };
      connections.push(connection);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const bytes = data as Buffer;
          if (keepAudio) chunks.push(bytes);
          connection.lastAudioAt = Date.now();
          audioHandler?.(connection, bytes);
        } else {
          const message = JSON.parse((data as Buffer).toString('utf8')) as { type: string };
          if (keepAudio) connection.controls.push(message);
          controlHandler?.(connection, message);
          if (message.type === 'CloseStream') ws.close(1000);
        }
      });
      ws.on('error', () => undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    connections,
    attempts,
    rejectNext: (...replies) => rejects.push(...replies),
    setDown: (value) => {
      down = value;
    },
    onAudio: (cb) => {
      audioHandler = cb;
    },
    onControl: (cb) => {
      controlHandler = cb;
    },
    close: async () => {
      wss.clients.forEach((client) => client.terminate());
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const BYTES_PER_SEC = 32_000; // 16 кГц, 16 бит

export interface RealtimeTally {
  /** Весь полученный звук по всем соединениям, секунды. Включает вводную тишину каждого соединения. */
  audioSec(): number;
  finals(): number;
}

/**
 * Ведёт себя как настоящий сервис в реальном времени: промежуточный текст раз в секунду звука, итог раз в ~5 секунд
 * и ответ на Finalize. У каждого итога настоящие start и duration, поэтому приложение получает подтверждение и кольцо не залипает.
 */
export function transcribeInRealTime(fake: FakeDeepgram, options: { interimEverySec?: number; finalEverySec?: number } = {}): RealtimeTally {
  const interimEverySec = options.interimEverySec ?? 1;
  const finalEverySec = options.finalEverySec ?? 5;
  const states = new WeakMap<FakeConnection, { audioSec: number; finalSec: number; interimSec: number }>();
  const stateOf = (connection: FakeConnection) => {
    let state = states.get(connection);
    if (!state) states.set(connection, (state = { audioSec: 0, finalSec: 0, interimSec: 0 }));
    return state;
  };
  let total = 0;
  let finals = 0;
  // Реплики разные и обычной длины: одна и та же строка не показала бы рост настоящего текста.
  const phrase = () => `Реплика номер ${++finals} для замера: длина и темп как в обычной речи на уроке, без повторов.`;
  const closeUpTo = (connection: FakeConnection, fromFinalize: boolean) => {
    const state = stateOf(connection);
    const duration = state.audioSec - state.finalSec;
    // Настоящий сервис отвечает на Finalize и без нового звука: пустым итогом.
    connection.results(duration > 0 ? phrase() : '', { isFinal: true, speechFinal: !fromFinalize, fromFinalize, start: state.finalSec, duration });
    state.finalSec = state.audioSec;
    state.interimSec = state.audioSec;
  };
  fake.onAudio((connection, bytes) => {
    const state = stateOf(connection);
    state.audioSec += bytes.length / BYTES_PER_SEC;
    total += bytes.length / BYTES_PER_SEC;
    if (state.audioSec - state.finalSec >= finalEverySec) closeUpTo(connection, false);
    else if (state.audioSec - state.interimSec >= interimEverySec) {
      state.interimSec = state.audioSec;
      connection.results(`Реплика в процессе, секунда ${Math.round(state.audioSec)}`, { start: state.finalSec, duration: state.audioSec - state.finalSec });
    }
  });
  fake.onControl((connection, message) => {
    if (message.type === 'Finalize') closeUpTo(connection, true);
  });
  return { audioSec: () => total, finals: () => finals };
}
