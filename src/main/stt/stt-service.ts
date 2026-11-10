import { SAMPLE_RATE, type AudioSource } from '../../shared/audio';
import { DEFAULT_STT_PROVIDER, sttIsLocal, type SttErrorCode, type SttEvent, type SttLanguage, type SttProviderName, type SttSourceState, type SttState } from '../../shared/stt';
import type { SttConnectionState, SttFrame, SttProvider } from './stt-provider';

export const BUFFER_SECONDS = 60;
const MAX_BUFFER_SAMPLES = BUFFER_SECONDS * SAMPLE_RATE;
const PUMP_INTERVAL_MS = 50;
// Сколько можно отправить разом сверх темпа: живые кадры не должны ждать из-за неровного таймера.
const BURST_SAMPLES = SAMPLE_RATE / 4;

export interface SttTimings {
  /** После последней паузы повторяется последняя. */
  retryDelaysMs: number[];
  /** Сколько тишины после кадра считать концом фразы. Детектор речи уже подержал 320 мс. */
  flushAfterMs: number;
  /** Сколько ждать ответа на просьбу завершить. flushAfterMs + closeAfterMs укладываются в N-2: ≤ 2 с. */
  closeAfterMs: number;
  /** Реплика без final в непрерывной речи. */
  maxOpenMs: number;
  /** Реплика оборванного соединения. Столько же живёт и её звук в буфере. */
  orphanMaxMs: number;
  /** Сколько соединение должно прожить, чтобы следующий обрыв считался новым: иначе «принял и закрыл» стал бы частым опросом. */
  stableMs: number;
  /** Deepgram принимает поток не быстрее 1,25 реального времени. */
  replayRate: number;
}

const DEFAULT_TIMINGS: SttTimings = {
  retryDelaysMs: [1000, 2000, 4000, 8000],
  flushAfterMs: 300,
  closeAfterMs: 1200,
  maxOpenMs: 30_000,
  orphanMaxMs: BUFFER_SECONDS * 1000,
  stableMs: 10_000,
  replayRate: 1.25,
};

export interface SttServiceDeps {
  /** Новое соединение. Хост и всё остальное про провайдера — там. */
  createProvider(): SttProvider;
  /** Только для соединения: расшифровка ключа может обращаться к связке ключей системы. */
  getKey(): string | null;
  /** Без расшифровки: проверяется часто. */
  hasKey(): boolean;
  language(): SttLanguage;
  /** Какой провайдер сейчас выбран: попадает в состояние, чтобы интерфейс называл его верно. */
  provider?(): SttProviderName;
  /** Термины активного профиля. Читаются при каждом соединении. */
  vocabulary?(): string[];
  timings?: Partial<SttTimings>;
}

export interface SttService {
  /** Идемпотентно: что слушать, решает AudioService. */
  setSourceActive(source: AudioSource, on: boolean): void;
  push(source: AudioSource, frame: SttFrame): void;
  /** Без чтения настроек: state() вызывается на каждый кадр. Обновляется при смене настроек и при новом соединении. */
  state(): SttState;
  /** Язык последнего соединения: по нему считаются расходы. Без чтения настроек. */
  speechLanguage(): SttLanguage;
  /** Сколько секунд звука держит кольцо, включая ждущее подтверждения. Для нагрузочного замера. */
  ringSeconds(source: AudioSource): number;
  /** Ключ сохранён или удалён: соединения переоткрываются, ошибка ключа снимается. */
  keysChanged(): void;
  onPartial(cb: (event: SttEvent) => void): () => void;
  onFinal(cb: (event: SttEvent) => void): () => void;
  onState(cb: (state: SttState) => void): () => void;
  dispose(): void;
}

interface BufferedFrame extends SttFrame {
  /** Абсолютный номер первого отсчёта с начала прослушивания. */
  start: number;
}

interface Channel {
  push(frame: SttFrame): void;
  /** dropRecorded — записанное к этому моменту новому соединению не отправляется. */
  reconnect(dropRecorded?: boolean): void;
  stop(): void;
  view(): SttSourceState;
  ringSeconds(): number;
}

const OFF_STATE: SttSourceState = { status: 'off', bufferedSec: 0, lostSec: 0 };

export function createSttService(deps: SttServiceDeps): SttService {
  const timings: SttTimings = { ...DEFAULT_TIMINGS, ...deps.timings };
  const partialListeners = new Set<(event: SttEvent) => void>();
  const finalListeners = new Set<(event: SttEvent) => void>();
  const stateListeners = new Set<(state: SttState) => void>();
  const channels = new Map<AudioSource, Channel>();
  // Потеря из прошлого прослушивания остаётся на виду, пока не начнётся новое.
  const stopped: Record<AudioSource, SttSourceState> = { teacher: OFF_STATE, student: OFF_STATE };
  let lastPublished = '';
  let hasKey = deps.hasKey();
  // Настройки живут в файле, а состояние собирается на каждый кадр: здесь только копии.
  let provider: SttProviderName = deps.provider?.() ?? DEFAULT_STT_PROVIDER;
  let language: SttLanguage = deps.language();
  let disposed = false;

  const state = (): SttState => ({
    provider,
    hasKey,
    teacher: channels.get('teacher')?.view() ?? stopped.teacher,
    student: channels.get('student')?.view() ?? stopped.student,
  });

  const publishState = () => {
    const next = state();
    const fingerprint = JSON.stringify(next);
    if (fingerprint === lastPublished) return;
    lastPublished = fingerprint;
    stateListeners.forEach((listener) => listener(next));
  };

  const createChannel = (source: AudioSource): Channel => {
    // Кольцо хранит и неотправленное, и отправленное без подтверждения: улетевшее в оборвавшийся сокет не потеряется.
    let frames: BufferedFrame[] = [];
    let nextIndex = 0; // какой кадр из frames отправлять следующим
    let total = 0; // сколько отсчётов пришло
    let base = 0; // номер первого отсчёта в кольце
    let sent = 0; // до какого отсчёта отправлено в текущее соединение
    let acked = 0; // до какого отсчёта подтверждено сервером
    let connectionBase = 0; // с какого отсчёта начато текущее соединение
    let lossReported = 0; // до какого отсчёта потеря уже посчитана
    let lostSamples = 0;
    let sentAtDrop = 0;

    let connection: SttProvider | null = null;
    let connected = false;
    let status: SttSourceState['status'] = 'connecting';
    let error: SttErrorCode | undefined;
    let retryInSec: number | undefined;
    let attempt = 0;
    let openedAt = 0;
    let budget = BURST_SAMPLES;
    let budgetAt = Date.now();
    let audioSinceFlush = false;
    let stopping = false;

    let open: SttEvent | null = null; // показанная, ещё не закрытая реплика
    let orphan: SttEvent | null = null; // реплика оборвавшегося соединения: её звук уйдёт заново
    const ids = new Map<string, { id: string; ts: number }>();

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let pumpTimer: ReturnType<typeof setTimeout> | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    let maxOpenTimer: ReturnType<typeof setTimeout> | null = null;
    let orphanTimer: ReturnType<typeof setTimeout> | null = null;

    const cancel = (timer: ReturnType<typeof setTimeout> | null): null => {
      if (timer) clearTimeout(timer);
      return null;
    };
    const cancelSpeechTimers = () => {
      flushTimer = cancel(flushTimer);
      closeTimer = cancel(closeTimer);
    };

    const emitFinal = (event: SttEvent) => finalListeners.forEach((listener) => listener(event));

    const closeOpen = () => {
      maxOpenTimer = cancel(maxOpenTimer);
      if (!open) return;
      const event = open;
      open = null;
      emitFinal(event);
    };

    /** Текст реплики остаётся как есть; её звук больше не нужен, иначе после восстановления вышел бы дубль. */
    const closeOrphan = () => {
      orphanTimer = cancel(orphanTimer);
      if (!orphan) return;
      const event = orphan;
      orphan = null;
      emitFinal(event);
      if (!connected) {
        acked = Math.max(acked, sentAtDrop);
        trimConfirmed();
        rewind();
      }
    };

    const rewind = () => {
      nextIndex = 0;
      sent = frames[0]?.start ?? total;
      connectionBase = sent;
    };

    /** Живому соединению отправленное не считается потерянным: его ещё может подтвердить сервер. */
    const accountLoss = () => {
      const floor = Math.max(connected ? sent : acked, lossReported);
      if (base <= floor) return;
      lostSamples += base - floor;
      lossReported = base;
      if (!connected) closeOrphan();
    };

    const trimConfirmed = () => {
      let dropped = 0;
      while (dropped < frames.length && frames[dropped]!.start + frames[dropped]!.pcm.length <= acked) dropped++;
      if (dropped > 0) {
        frames = frames.slice(dropped);
        nextIndex = Math.max(0, nextIndex - dropped);
      }
      base = frames[0]?.start ?? total;
    };

    const evictOverflow = () => {
      let dropped = 0;
      let size = total - base;
      while (size > MAX_BUFFER_SAMPLES) {
        size -= frames[dropped]!.pcm.length;
        dropped++;
      }
      if (dropped === 0) return;
      frames = frames.slice(dropped);
      nextIndex = Math.max(0, nextIndex - dropped);
      base = frames[0]?.start ?? total;
      accountLoss();
      if (sent < base) sent = base;
    };

    const armClose = () => {
      closeTimer ??= setTimeout(() => {
        closeTimer = null;
        closeOpen();
        closeOrphan();
      }, timings.closeAfterMs);
    };

    const armFlush = () => {
      if (flushTimer || closeTimer || !(audioSinceFlush || open || orphan)) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        audioSinceFlush = false;
        connection?.finalize();
        if (open || orphan) armClose();
      }, timings.flushAfterMs);
    };

    const pump = () => {
      pumpTimer = cancel(pumpTimer);
      if (!connected || !connection) return;
      const at = Date.now();
      budget = Math.min(BURST_SAMPLES, budget + ((at - budgetAt) / 1000) * SAMPLE_RATE * timings.replayRate);
      budgetAt = at;
      const paced = !connection.unpaced;
      while (nextIndex < frames.length) {
        const frame = frames[nextIndex]!;
        if ((paced && budget < frame.pcm.length) || !connection.send(frame)) break;
        budget -= frame.pcm.length;
        nextIndex++;
        sent = frame.start + frame.pcm.length;
        audioSinceFlush = true;
        cancelSpeechTimers();
      }
      if (nextIndex < frames.length) pumpTimer = setTimeout(pump, PUMP_INTERVAL_MS);
      else armFlush();
      publishState();
    };

    const onPartial = (raw: SttEvent) => {
      const event = publishedEvent(raw);
      open = event;
      partialListeners.forEach((listener) => listener(event));
      // Сервер говорит, а звука больше нет: ждать бесконечно нельзя.
      if (connected && !flushTimer && nextIndex >= frames.length) armClose();
      maxOpenTimer ??= setTimeout(() => {
        maxOpenTimer = null;
        connection?.finalize();
        maxOpenTimer = setTimeout(closeOpen, timings.closeAfterMs);
      }, timings.maxOpenMs);
    };

    const onFinal = (raw: SttEvent) => {
      const event = publishedEvent(raw);
      ids.delete(raw.id);
      if (open?.id === event.id) {
        open = null;
        maxOpenTimer = cancel(maxOpenTimer);
        closeTimer = cancel(closeTimer);
      }
      emitFinal(event);
    };

    /** Метка говорящего — только по источнику. Первая реплика после обрыва продолжает оборванную. */
    const publishedEvent = (raw: SttEvent): SttEvent => {
      let mapped = ids.get(raw.id);
      if (!mapped) {
        mapped = orphan ? { id: orphan.id, ts: orphan.ts } : { id: raw.id, ts: raw.ts };
        orphan = null;
        orphanTimer = cancel(orphanTimer);
        ids.set(raw.id, mapped);
      }
      return { ...raw, id: mapped.id, ts: mapped.ts, speaker: source };
    };

    const onConfirmed = (samples: number) => {
      acked = Math.max(acked, Math.min(sent, connectionBase + samples));
      trimConfirmed();
    };

    const scheduleRetry = () => {
      const delays = timings.retryDelaysMs;
      const delay = delays[Math.min(attempt, delays.length - 1)]!;
      attempt++;
      status = 'retrying';
      retryInSec = delay / 1000;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const fail = (code: SttErrorCode) => {
      status = 'error';
      error = code;
      retryInSec = undefined;
      frames = [];
      nextIndex = 0;
      base = total;
      sent = total;
      acked = total;
      lossReported = total;
      connectionBase = total;
      cancelSpeechTimers();
      closeOpen();
      closeOrphan();
    };

    /** Всё неподтверждённое забыто и считается потерянным: новому соединению его слать нельзя. */
    const forgetRecorded = () => {
      lostSamples += Math.max(0, total - Math.max(acked, lossReported));
      frames = [];
      nextIndex = 0;
      base = total;
      sent = total;
      acked = total;
      lossReported = total;
      connectionBase = total;
      sentAtDrop = total;
      closeOrphan();
    };

    /** Соединения больше нет: неподтверждённое уйдёт заново, открытая реплика ждёт своего звука. */
    const detach = () => {
      connection = null;
      connected = false;
      pumpTimer = cancel(pumpTimer);
      cancelSpeechTimers();
      maxOpenTimer = cancel(maxOpenTimer);
      ids.clear();
      openedAt = 0;
      sentAtDrop = sent;
      rewind();
      if (open) {
        orphan = open;
        open = null;
        orphanTimer ??= setTimeout(closeOrphan, timings.orphanMaxMs);
      }
      accountLoss();
    };

    const onConnectionLost = (next: Extract<SttConnectionState, { status: 'closed' }>) => {
      if (openedAt > 0 && Date.now() - openedAt >= timings.stableMs) attempt = 0;
      detach();
      if (next.fatal) fail(next.error ?? 'server');
      else {
        error = next.error;
        scheduleRetry();
      }
      publishState();
    };

    const connect = () => {
      const apiKey = deps.getKey();
      hasKey = deps.hasKey();
      if (apiKey === null) {
        fail('no-key');
        publishState();
        return;
      }
      status = attempt > 0 ? 'retrying' : 'connecting';
      retryInSec = undefined;
      const current = deps.createProvider();
      connection = current;
      const live = () => connection === current;
      language = deps.language();
      current.start(
        { source, language, apiKey, ...(deps.vocabulary ? { vocabulary: deps.vocabulary() } : {}) },
        {
          onPartial: (event) => {
            if (live()) onPartial(event);
          },
          onFinal: (event) => {
            if (live()) onFinal(event);
          },
          onConfirmed: (samples) => {
            if (live()) onConfirmed(samples);
          },
          onState: (next) => {
            if (!live() || stopping) return;
            if (next.status === 'closed') {
              onConnectionLost(next);
              return;
            }
            connected = true;
            openedAt = Date.now();
            status = 'open';
            error = undefined;
            budget = BURST_SAMPLES;
            budgetAt = openedAt;
            pump();
            publishState();
          },
        },
      );
      publishState();
    };

    const channel: Channel = {
      push(frame) {
        // Некуда отправить и не с чем повторять: копить нечего, звук остаётся только в прошлом кадре.
        if (status === 'error') return;
        frames.push({ ...frame, start: total });
        total += frame.pcm.length;
        evictOverflow();
        pump();
        publishState();
      },
      reconnect(dropRecorded = false) {
        retryTimer = cancel(retryTimer);
        const old = connection;
        detach();
        void old?.stop().catch(() => undefined);
        if (dropRecorded) forgetRecorded();
        attempt = 0;
        status = 'connecting';
        error = undefined;
        connect();
      },
      stop() {
        stopping = true;
        retryTimer = cancel(retryTimer);
        pumpTimer = cancel(pumpTimer);
        cancelSpeechTimers();
        maxOpenTimer = cancel(maxOpenTimer);
        accountLoss();
        lostSamples += Math.max(0, total - Math.max(sent, lossReported));
        frames = [];
        const finish = () => {
          connection = null;
          connected = false;
          cancelSpeechTimers();
          closeOpen();
          closeOrphan();
        };
        if (connection) void connection.stop().catch(() => undefined).then(finish);
        else finish();
      },
      view() {
        const view: SttSourceState = {
          status,
          bufferedSec: Math.round(Math.max(0, total - sent) / SAMPLE_RATE),
          lostSec: Math.ceil(lostSamples / SAMPLE_RATE),
        };
        if (error) view.error = error;
        if (retryInSec !== undefined) view.retryInSec = retryInSec;
        return view;
      },
      ringSeconds: () => frames.reduce((sum, frame) => sum + frame.pcm.length, 0) / SAMPLE_RATE,
    };
    // Запоминается до первого соединения: provider.start может сообщить о сбое сразу.
    channels.set(source, channel);
    connect();
    return channel;
  };

  const subscribe = <T>(listeners: Set<T>, cb: T) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };

  const stopChannel = (source: AudioSource) => {
    const channel = channels.get(source);
    if (!channel) return;
    channel.stop();
    stopped[source] = { ...channel.view(), status: 'off', bufferedSec: 0 };
    delete stopped[source].error;
    delete stopped[source].retryInSec;
    channels.delete(source);
  };

  return {
    setSourceActive(source, on) {
      if (disposed || channels.has(source) === on) return;
      if (on) {
        stopped[source] = OFF_STATE;
        createChannel(source);
      } else stopChannel(source);
      publishState();
    },
    push(source, frame) {
      channels.get(source)?.push(frame);
    },
    state,
    speechLanguage: () => language,
    ringSeconds: (source) => channels.get(source)?.ringSeconds() ?? 0,
    keysChanged() {
      hasKey = deps.hasKey();
      const previous = provider;
      provider = deps.provider?.() ?? DEFAULT_STT_PROVIDER;
      language = deps.language();
      // Эта речь записывалась при обещании, что звук не покидает компьютер: в облако она не уходит и при смене движка.
      const leavesComputer = sttIsLocal(previous) && !sttIsLocal(provider);
      channels.forEach((channel) => channel.reconnect(leavesComputer));
      publishState();
    },
    onPartial: (cb) => subscribe(partialListeners, cb),
    onFinal: (cb) => subscribe(finalListeners, cb),
    onState: (cb) => subscribe(stateListeners, cb),
    dispose() {
      disposed = true;
      stopChannel('teacher');
      stopChannel('student');
    },
  };
}
