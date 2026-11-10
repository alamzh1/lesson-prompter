import { SttFailure } from './batch-provider';
import { GIGAAM_THREADS, type GigaamReply, type GigaamRequest } from './gigaam-recognizer';
import { journal } from '../journal';

/** Отдельный процесс движка. В приложении — utilityProcess: main остаётся свободным, а падение самой модели не роняет приложение. */
export interface GigaamChild {
  pid?: number | undefined;
  postMessage(message: GigaamRequest): void;
  on(event: 'message', cb: (reply: GigaamReply) => void): void;
  on(event: 'exit', cb: () => void): void;
  /** Неисправимая ошибка V8: процесс завершается, exit придёт следом. */
  on(event: 'error', cb: () => void): void;
  kill(): unknown;
}

export interface GigaamEngineDeps {
  spawn(): GigaamChild;
  modelDir(): string;
  /** Сколько держать модель, когда её никто не держит: перезапуск источников не должен грузить её заново. */
  idleMs?: number;
  decodeTimeoutMs?: number;
  loadTimeoutMs?: number;
}

export interface GigaamEngine {
  /** Первый держатель поднимает процесс и загружает модель. Промис — когда она готова. */
  acquire(): Promise<void>;
  /** Последний держатель отпускает: процесс с моделью снимается и вся память возвращается системе. */
  release(): void;
  transcribe(pcm: Int16Array, hotwords: string): Promise<string>;
  /** Процесс умер сам, не по release. Между фразами иначе никто бы не узнал до следующей фразы. */
  onCrash(cb: (failure: SttFailure) => void): () => void;
  /** Модель сбоила подряд до предела: новых процессов нет, пока не resetFailures. */
  failing(): boolean;
  /** После переустановки модели или нового «Слушать»: снова пробует. */
  resetFailures(): void;
  running(): boolean;
  pid(): number | undefined;
  dispose(): void;
}

interface Pending {
  resolve(text: string): void;
  reject(error: SttFailure): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Running {
  child: GigaamChild;
  ready: Promise<void>;
  pending: Map<number, Pending>;
  settleReady(error?: SttFailure): void;
  /** Распознал хоть одну фразу: значит, модель исправна. */
  worked: boolean;
  finished: boolean;
  /** Снят нами за ненадобностью: это не сбой. */
  planned: boolean;
}

const DEFAULTS = { idleMs: 3000, decodeTimeoutMs: 60_000, loadTimeoutMs: 60_000 };
/** Сколько процессов подряд может упасть, не распознав ни фразы. Дальше это не случайность, а негодная модель. */
const MAX_FAILURES_IN_A_ROW = 3;

export function createGigaamEngine(deps: GigaamEngineDeps): GigaamEngine {
  const o = { ...DEFAULTS, ...deps };
  let current: Running | null = null;
  let holders = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextId = 1;
  let failuresInARow = 0;
  const crashListeners = new Set<(failure: SttFailure) => void>();
  const failure = () => (failuresInARow >= MAX_FAILURES_IN_A_ROW ? new SttFailure('model-damaged', true) : new SttFailure('engine-failed', false));

  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  /** Процесса больше нет: всё, что его ждало, получает сбой, подписчики узнают сразу. Повторный вызов для того же процесса ничего не делает. */
  const ended = (run: Running) => {
    if (run.finished) return;
    run.finished = true;
    if (current === run) current = null;
    if (!run.worked && !run.planned) failuresInARow++;
    const problem = failure();
    if (!run.planned) journal.warn('gigaam', 'process-ended', `${problem.code} подряд=${failuresInARow}`);
    run.settleReady(problem);
    for (const pending of run.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(problem);
    }
    run.pending.clear();
    if (!run.planned) [...crashListeners].forEach((listener) => listener(problem));
  };

  /** Сбой процесса: отказ движка, зависание, неисправимая ошибка. */
  const broken = (run: Running) => {
    ended(run);
    run.child.kill();
  };

  /** Плановая выгрузка. */
  const stop = (run: Running) => {
    run.planned = true;
    ended(run);
    run.child.kill();
  };

  const start = (): Running => {
    const child = deps.spawn();
    let settle: (error?: SttFailure) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      let done = false;
      settle = (error) => {
        if (done) return;
        done = true;
        clearTimeout(loadTimer);
        if (error) reject(error);
        else resolve();
      };
      const loadTimer = setTimeout(() => broken(run), o.loadTimeoutMs);
    });
    // Отказ обрабатывает тот, кто ждёт acquire; если ждущих уже нет, это не должно становиться необработанной ошибкой.
    ready.catch(() => undefined);
    const run: Running = { child, ready, pending: new Map(), settleReady: settle, worked: false, finished: false, planned: false };
    child.on('message', (reply) => {
      if (reply.type === 'ready') run.settleReady();
      else if (reply.type === 'result') {
        const pending = run.pending.get(reply.id);
        if (!pending) return;
        run.pending.delete(reply.id);
        clearTimeout(pending.timer);
        run.worked = true;
        failuresInARow = 0;
        pending.resolve(reply.text);
      } else if (reply.id === undefined) broken(run);
      else {
        const pending = run.pending.get(reply.id);
        if (!pending) return;
        run.pending.delete(reply.id);
        clearTimeout(pending.timer);
        journal.warn('gigaam', 'decode-failed');
        pending.reject(new SttFailure('engine-failed', false));
      }
    });
    child.on('exit', () => ended(run));
    child.on('error', () => broken(run));
    child.postMessage({ type: 'load', modelDir: deps.modelDir(), threads: GIGAAM_THREADS });
    return run;
  };

  return {
    acquire() {
      holders++;
      clearIdle();
      if (!current && failuresInARow >= MAX_FAILURES_IN_A_ROW) return Promise.reject(failure());
      current ??= start();
      return current.ready;
    },
    release() {
      holders = Math.max(0, holders - 1);
      if (holders > 0 || idleTimer) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (holders === 0 && current) stop(current);
      }, o.idleMs);
    },
    transcribe(pcm, hotwords) {
      const run = current;
      if (!run) return Promise.reject(new SttFailure('engine-failed', false));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => broken(run), o.decodeTimeoutMs);
        run.pending.set(id, { resolve, reject, timer });
        run.child.postMessage({ type: 'decode', id, pcm, hotwords });
      });
    },
    onCrash(cb) {
      crashListeners.add(cb);
      return () => {
        crashListeners.delete(cb);
      };
    },
    failing: () => failuresInARow >= MAX_FAILURES_IN_A_ROW,
    resetFailures() {
      failuresInARow = 0;
    },
    running: () => current !== null,
    pid: () => current?.child.pid,
    dispose() {
      clearIdle();
      holders = 0;
      if (current) stop(current);
    },
  };
}
