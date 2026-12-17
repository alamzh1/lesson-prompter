// Локальный журнал ошибок: папка logs/ в данных приложения. Никуда не отправляется; наружу уходит только файл отчёта,
// который пользователь сам сохраняет из настроек. Без Electron: тесты идут на обычном Node.
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type JournalLevel = 'error' | 'warn' | 'info';

const MAX_MESSAGE = 300;
const MAX_PENDING = 1000;
const FLUSH_MS = 1000;
export const JOURNAL_MAX_BYTES = 1024 * 1024;
export const JOURNAL_FILES = 3;
const BASE = 'lesson-prompter';

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Единственное место, через которое текст попадает в журнал. Убирает ключи, заголовки авторизации, ключи в адресах,
 * длинные токены и домашнюю папку; делает одну строку не длиннее предела. Содержимое урока сюда не передают вовсе:
 * распознать фразу ученика функция не может, поэтому её просто не зовут с таким текстом.
 */
export function sanitizeLogText(text: string, home: string): string {
  let out = text.replace(/[\r\n\t\v\f]+/g, ' ');
  if (home && home.length > 1) out = out.replace(new RegExp(escapeRegExp(home), /\\|^[A-Za-z]:/.test(home) ? 'gi' : 'g'), '~');
  out = out
    .replace(/\/(?:Users|home)\/[^/\s'"`]+/g, '~')
    .replace(/\/Volumes\/[^\s'"`]+/g, '/Volumes/…')
    .replace(/\b[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\\\s'"`]+/gi, '~')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***')
    .replace(/sk-(?!ant-\*)[A-Za-z0-9_-]{16,}/g, 'sk-***')
    .replace(/(authorization["']?\s*[:=]\s*["']?)(?:(?:token|bearer|basic)\s+)?[^\s"',;}]+/gi, '$1***')
    .replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1***')
    .replace(/\b(token|bearer|basic)\s+(?!\*\*\*)[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***')
    // JWT (ID- и access-токены ChatGPT): сегменты бывают короче 40 знаков, поэтому ловим по форме.
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]*)?/g, '***')
    // OAuth в адресе и в теле формы: код, verifier, state, nonce, токены.
    .replace(/((?:^|[?&\s])(?:key|token|api_key|apikey|access_token|refresh_token|id_token|id_token_hint|code|code_verifier|code_challenge|state|nonce)=)[^&\s"']+/gi, '$1***')
    .replace(/("(?:access_token|refresh_token|id_token|code|code_verifier)"\s*:\s*")[^"]*/gi, '$1***')
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '***')
    .replace(/[A-Za-z0-9_-]{40,}/g, '***');
  out = out.trim();
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE - 1)}…` : out;
}

/**
 * Фразы console.error/warn из кода приложения: только они попадают в журнал как текст. Любая другая строка (в том числе
 * из чужого кода или с подставленным значением) пишется пометкой [text]: в ней может оказаться путь или текст урока.
 */
export const CONSOLE_PHRASES: ReadonlySet<string> = new Set([
  'Хоткей не зарегистрирован',
  'Процесс интерфейса завершился:',
  'Интерфейс падает снова и снова, перезапуск остановлен',
  'Интерфейс не перезапустился',
  'Esc занят другой программой',
  'Нагрузочный прогон упал',
  'Приложение не запустилось',
  'Запрос разрешения на запись экрана не удался',
  'Самопроверка: не удалось вернуть окно в прежний вид',
  'Самопроверка: проверка не завершилась',
  'Самопроверка: итог не доставлен',
  'Модуль системного звука не загрузился',
  'Детектор речи не смог обработать кадр',
  'Источник звука не запустился',
  'Окно захвата не остановилось',
  'Детектор речи не загрузился',
  'Окно захвата не запустило источник',
  'Слежение за файлом конспекта прервалось',
  'Слежение за файлом конспекта не запустилось',
  'Запасная копия конспекта не записана',
  'Запасная копия конспекта не удалена',
  'Запасная копия конспекта не прочитана',
  'Конспект не записан',
  'Прослушивание не запустилось',
  'Прослушивание не остановилось',
  'Необработанное отклонение промиса',
]);

/** Ошибка для журнала: только имя, код и системный вызов. Сообщение не берём: в нём бывают пути и куски текста. */
export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof Error) {
    const { code, syscall } = error as NodeJS.ErrnoException;
    return { code: typeof code === 'string' ? code : error.name, message: typeof syscall === 'string' ? `${error.name} ${syscall}` : error.name };
  }
  return { code: typeof error, message: '' };
}

/** Аргументы console.error одной строкой: свои фразы как есть, ошибки — имя, код и syscall, всё прочее — пометка типа. */
export function formatConsoleArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return CONSOLE_PHRASES.has(arg) ? arg : '[text]';
      if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg);
      if (arg instanceof Error) {
        const { code, syscall } = arg as NodeJS.ErrnoException;
        return `${arg.name}${typeof code === 'string' ? `[${code}]` : ''}${typeof syscall === 'string' ? `(${syscall})` : ''}`;
      }
      return `[${arg === null ? 'null' : typeof arg}]`;
    })
    .join(' ');
}

export interface JournalFs {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  appendFile(path: string, data: string): Promise<void>;
  stat(path: string): Promise<{ size: number }>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
}

const nodeFs: JournalFs = { mkdir, appendFile, stat, rename, rm, readFile };

export interface Journal {
  log(level: JournalLevel, module: string, code: string, message?: string): void;
  /** Дописать накопленное. Ошибку диска не бросает. */
  flush(): Promise<void>;
  /** Перед выходом: остаток без ожидания цикла событий. */
  flushSync(): void;
  /** Весь журнал, от старых строк к новым. */
  read(): Promise<string>;
  pending(): number;
  dir: string;
}

export function createJournal(deps: { dir: string; home: string; maxBytes?: number; files?: number; now?(): number; fs?: JournalFs }): Journal {
  const maxBytes = deps.maxBytes ?? JOURNAL_MAX_BYTES;
  const count = deps.files ?? JOURNAL_FILES;
  const now = deps.now ?? (() => Date.now());
  const fs = deps.fs ?? nodeFs;
  const name = (index: number) => join(deps.dir, index === 0 ? `${BASE}.log` : `${BASE}.${index}.log`);
  let buffer: string[] = [];
  let dropped = 0;
  let last: { key: string; level: JournalLevel; module: string; code: string } | null = null;
  let repeats = 0;
  let size: number | null = null;
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const field = (text: string) => sanitizeLogText(text, deps.home).replace(/\s+/g, ' ').slice(0, 64) || '-';
  const line = (level: JournalLevel, module: string, code: string, message: string) => `${new Date(now()).toISOString()}\t${level}\t${module}\t${code}\t${message}\n`;
  const push = (text: string) => {
    if (buffer.length >= MAX_PENDING) dropped++;
    else buffer.push(text);
  };
  const emitRepeats = () => {
    if (!last || repeats === 0) return;
    push(line(last.level, last.module, last.code, `повторилось ${repeats} раз`));
    repeats = 0;
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, FLUSH_MS);
    timer.unref?.();
  };

  const rotate = async () => {
    await fs.rm(name(count - 1), { force: true }).catch(() => undefined);
    for (let index = count - 1; index >= 1; index--) await fs.rename(name(index - 1), name(index)).catch(() => undefined);
    size = 0;
  };

  const take = (): string[] => {
    emitRepeats();
    const lines = buffer;
    buffer = [];
    if (dropped > 0) {
      lines.push(line('warn', 'journal', 'dropped', `пропущено строк: ${dropped}`));
      dropped = 0;
    }
    return lines;
  };

  const write = async (lines: string[]) => {
    if (lines.length === 0) return;
    try {
      await fs.mkdir(deps.dir, { recursive: true });
      if (size === null) size = await fs.stat(name(0)).then((s) => s.size, () => 0);
      let group = '';
      let groupBytes = 0;
      for (const text of lines) {
        const bytes = Buffer.byteLength(text);
        if (size + groupBytes + bytes > maxBytes && size + groupBytes > 0) {
          if (group) {
            await fs.appendFile(name(0), group);
            size += groupBytes;
          }
          group = '';
          groupBytes = 0;
          await rotate();
        }
        group += text;
        groupBytes += bytes;
      }
      if (group) {
        await fs.appendFile(name(0), group);
        size += groupBytes;
      }
    } catch {
      // Диск полон или папка недоступна: эти строки теряются, приложение работает дальше.
      size = null;
    }
  };

  const flush = (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const lines = take();
    chain = chain.then(() => write(lines));
    return chain;
  };

  return {
    dir: deps.dir,
    log(level, module, code, message = '') {
      const clean = sanitizeLogText(message, deps.home);
      const key = `${level}\t${module}\t${code}\t${clean}`;
      if (last?.key === key) {
        repeats++;
        return;
      }
      emitRepeats();
      last = { key, level, module: field(module), code: field(code) };
      push(line(level, last.module, last.code, clean));
      schedule();
    },
    flush,
    flushSync() {
      const lines = take();
      if (lines.length === 0) return;
      try {
        mkdirSync(deps.dir, { recursive: true });
        const current = (() => {
          try {
            return statSync(name(0)).size;
          } catch {
            return 0;
          }
        })();
        // Перед выходом ротацию не делаем: последние строки важнее предела на несколько килобайт.
        if (current < maxBytes * 2) appendFileSync(name(0), lines.join(''));
      } catch {
        // Выход не должен зависеть от диска.
      }
    },
    async read() {
      await flush();
      const parts: string[] = [];
      for (let index = count - 1; index >= 0; index--) parts.push(await fs.readFile(name(index), 'utf8').catch(() => ''));
      return parts.join('');
    },
    pending: () => buffer.length,
  };
}

/** Журнал процесса. Пока его не поставили (юнит-тесты), вызовы ничего не делают. */
let current: Journal | null = null;

export function installJournal(journal: Journal | null): void {
  current = journal;
}

export const journal = {
  error: (module: string, code: string, message?: string) => current?.log('error', module, code, message),
  warn: (module: string, code: string, message?: string) => current?.log('warn', module, code, message),
  info: (module: string, code: string, message?: string) => current?.log('info', module, code, message),
};
