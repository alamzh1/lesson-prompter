import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { SAMPLE_RATE } from '../../shared/audio';
import type { SttErrorCode, SttEvent, SttLanguage } from '../../shared/stt';
import type { SttCallbacks, SttConfig, SttFrame, SttProvider } from './stt-provider';
import { journal } from '../journal';

export const DEEPGRAM_BASE = 'wss://api.deepgram.com';
/** Сервис закрывает соединение, если за 10 с не получил звука, а детектор речи тишину не пропускает. */
export const LEAD_IN_SAMPLES = SAMPLE_RATE / 10;
// Выше этого сокет явно не успевает: кадры подождут в буфере сервиса, у которого есть предел. Это 2 с звука.
const MAX_SOCKET_BACKLOG_BYTES = 2 * SAMPLE_RATE * 2;
// Предохранитель от реплики, которой сервер никак не даёт конца.
const MAX_UTTERANCE_CHARS = 2000;
// Сколько времени кадров помнить, если сервер ничего не подтверждает. Столько же держит буфер сервиса.
const MAX_FRAME_TIMES = 2000;

const DEFAULTS = {
  keepAliveMs: 4000, // документация: каждые 3–5 с
  pingIntervalMs: 5000,
  silentLimitMs: 15_000,
  stopWaitMs: 1000,
  handshakeTimeoutMs: 10_000,
};

export interface DeepgramOptions {
  baseUrl: string;
  keepAliveMs?: number;
  pingIntervalMs?: number;
  /** Столько тишины от сервера при живых ping — и соединение считается мёртвым. */
  silentLimitMs?: number;
  stopWaitMs?: number;
  handshakeTimeoutMs?: number;
}

/** Подставной адрес только в тестах: не в упаковке, при LP_E2E=1 и только на этой машине. */
export function resolveSttBase(env: Record<string, string | undefined>, isPackaged: boolean): string {
  if (isPackaged || env.LP_E2E !== '1' || !env.LP_STT_BASE) return DEEPGRAM_BASE;
  try {
    const url = new URL(env.LP_STT_BASE);
    return url.protocol === 'ws:' && url.hostname === '127.0.0.1' ? url.origin : DEEPGRAM_BASE;
  } catch {
    return DEEPGRAM_BASE;
  }
}

/** Ключа в адресе нет и быть не должно: адреса попадают в журналы прокси и серверов. */
export function deepgramUrl(base: string, language: SttLanguage, vocabulary: readonly string[] = []): string {
  const auto = language === 'auto';
  const params = new URLSearchParams({
    model: 'nova-3',
    language: auto ? 'multi' : language,
    encoding: 'linear16',
    sample_rate: String(SAMPLE_RATE),
    channels: '1',
    interim_results: 'true',
    // Для language=multi документация рекомендует 100 мс.
    endpointing: auto ? '100' : '300',
    utterance_end_ms: '1000',
    smart_format: 'true',
    // Речь учеников, часто детей: не отдаём в программу улучшения моделей.
    mip_opt_out: 'true',
  });
  // Nova-3: слова словаря профиля, по одному параметру на термин (сверено с документацией keyterm, 3 ноября 2026).
  for (const term of vocabulary) params.append('keyterm', term);
  return `${base}/v1/listen?${params}`;
}

/** Текст ответа сервера сюда не проходит: ни в состояние, ни в журнал. */
export function connectionError(status: number): { error: SttErrorCode; fatal: boolean } {
  if (status === 401 || status === 403) return { error: 'bad-key', fatal: true };
  if (status === 402) return { error: 'no-funds', fatal: true };
  if (status === 400) return { error: 'bad-request', fatal: true };
  if (status === 429) return { error: 'rate-limited', fatal: false };
  if (status >= 500) return { error: 'server', fatal: false };
  return { error: 'network', fatal: false };
}

interface ResultsMessage {
  start?: unknown;
  duration?: unknown;
  is_final?: unknown;
  speech_final?: unknown;
  from_finalize?: unknown;
  channel?: { alternatives?: { transcript?: unknown }[] };
}

interface Utterance {
  id: string;
  ts: number;
  finals: string[];
  interim: string;
}

const secondsOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

export function createDeepgramProvider(options: DeepgramOptions): SttProvider {
  const settings = { ...DEFAULTS, ...options };
  let socket: WebSocket | null = null;
  let callbacks: SttCallbacks | null = null;
  let source: SttConfig['source'] = 'teacher';
  let ended = false;
  let failure: { error: SttErrorCode; fatal: boolean } | null = null;
  let opened = false;
  let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let onEnded: (() => void) | null = null;

  let sentSamples = 0;
  let lastAudioAt = 0;
  let lastHeardAt = 0;
  let current: Utterance | null = null;
  /** С какой секунды звука всё сказанное — уже после просьбы завершить. */
  let finalizedAtSec: number | null = null;
  // Сколько отсчётов отправлено к концу кадра и когда он сказан: так реплика получает время речи.
  let frameTimes: { end: number; ts: number }[] = [];

  const event = (utterance: Utterance, text: string): SttEvent => ({ id: utterance.id, speaker: source, text, ts: utterance.ts });
  const textOf = (utterance: Utterance) => [...utterance.finals, utterance.interim].filter(Boolean).join(' ');

  const tsAt = (seconds: number): number => {
    const sample = seconds * SAMPLE_RATE;
    return frameTimes.find((entry) => entry.end > sample)?.ts ?? frameTimes.at(-1)?.ts ?? Date.now();
  };

  const closeCurrent = () => {
    if (!current) return;
    const text = textOf(current);
    const closing = current;
    current = null;
    if (text) callbacks?.onFinal(event(closing, text));
  };

  const onResults = (message: ResultsMessage) => {
    const start = secondsOf(message.start);
    const isFinal = message.is_final === true;
    const transcript = message.channel?.alternatives?.[0]?.transcript;
    const text = typeof transcript === 'string' ? transcript.trim() : '';

    // Ответа на просьбу завершить могло и не быть: новая речь — это новая реплика.
    if (finalizedAtSec !== null && start >= finalizedAtSec) {
      closeCurrent();
      finalizedAtSec = null;
    }
    if (isFinal) {
      const endSamples = Math.round((start + secondsOf(message.duration)) * SAMPLE_RATE);
      callbacks?.onConfirmed(Math.max(0, endSamples - LEAD_IN_SAMPLES));
      frameTimes = frameTimes.filter((entry) => entry.end > endSamples);
    }
    if (text) {
      current ??= { id: randomUUID(), ts: tsAt(start), finals: [], interim: '' };
      if (isFinal) {
        current.finals.push(text);
        current.interim = '';
      } else current.interim = text;
    }
    if (!current) return;
    const over = isFinal && (message.speech_final === true || message.from_finalize === true || textOf(current).length >= MAX_UTTERANCE_CHARS);
    if (over) closeCurrent();
    else if (text) callbacks?.onPartial(event(current, textOf(current)));
  };

  const onMessage = (raw: Buffer) => {
    let message: unknown;
    try {
      message = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const type = (message as { type?: unknown }).type;
    if (type === 'Results') onResults(message as ResultsMessage);
    else if (type === 'UtteranceEnd') closeCurrent();
  };

  const sendControl = (type: string) => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type }));
  };

  const clearTimers = () => {
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (pingTimer) clearInterval(pingTimer);
    keepAliveTimer = null;
    pingTimer = null;
  };

  const onClose = () => {
    if (ended) return;
    ended = true;
    clearTimers();
    // Подтверждённую часть оставляем репликой. Остальное сервис пришлёт заново и получит новый текст.
    if (current && current.finals.length > 0) {
      current.interim = '';
      closeCurrent();
    }
    current = null;
    socket = null;
    if (failure) callbacks?.onState({ status: 'closed', ...failure });
    else if (opened) callbacks?.onState({ status: 'closed' });
    else callbacks?.onState({ status: 'closed', error: 'network' });
    onEnded?.();
  };

  const onOpen = (ws: WebSocket) => {
    opened = true;
    lastHeardAt = Date.now();
    lastAudioAt = Date.now();
    ws.send(Buffer.alloc(LEAD_IN_SAMPLES * 2));
    sentSamples = LEAD_IN_SAMPLES;
    keepAliveTimer = setInterval(() => {
      if (Date.now() - lastAudioAt >= settings.keepAliveMs) sendControl('KeepAlive');
    }, settings.keepAliveMs);
    pingTimer = setInterval(() => {
      if (Date.now() - lastHeardAt > settings.silentLimitMs) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, settings.pingIntervalMs);
    callbacks?.onState({ status: 'open' });
  };

  return {
    start(config, cb) {
      callbacks = cb;
      source = config.source;
      try {
        const ws = new WebSocket(deepgramUrl(settings.baseUrl, config.language, config.vocabulary), {
          headers: { Authorization: `Token ${config.apiKey}` },
          handshakeTimeout: settings.handshakeTimeoutMs,
          perMessageDeflate: false,
          // Ключ не должен уйти на другой хост вслед за перенаправлением.
          followRedirects: false,
        });
        socket = ws;
        // Текст ошибки сокета никуда не идёт. Обработчик нужен, иначе ошибка стала бы падением процесса.
        ws.on('error', () => undefined);
        ws.on('unexpected-response', (_request, response) => {
          failure = connectionError(response.statusCode ?? 0);
          journal.warn('deepgram', `http-${response.statusCode ?? 0}`, failure.error);
          response.destroy();
          ws.terminate();
        });
        ws.on('open', () => onOpen(ws));
        ws.on('message', (data, isBinary) => {
          lastHeardAt = Date.now();
          if (!isBinary) onMessage(data as Buffer);
        });
        ws.on('pong', () => {
          lastHeardAt = Date.now();
        });
        ws.on('close', onClose);
      } catch {
        // Неверный адрес или заголовок: разбор исключения мог бы показать значение ключа.
        queueMicrotask(onClose);
      }
    },
    send(frame: SttFrame) {
      const ws = socket;
      if (ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) return false;
      const { pcm } = frame;
      ws.send(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      sentSamples += pcm.length;
      lastAudioAt = Date.now();
      frameTimes.push({ end: sentSamples, ts: frame.ts });
      if (frameTimes.length > MAX_FRAME_TIMES) frameTimes.shift();
      return true;
    },
    finalize() {
      finalizedAtSec = sentSamples / SAMPLE_RATE;
      sendControl('Finalize');
    },
    stop() {
      const ws = socket;
      if (!ws || ended) {
        ended = true;
        clearTimers();
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const limit = setTimeout(() => ws.terminate(), settings.stopWaitMs);
        onEnded = () => {
          clearTimeout(limit);
          resolve();
        };
        if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
        else {
          sendControl('Finalize');
          sendControl('CloseStream');
        }
      });
    },
  };
}
