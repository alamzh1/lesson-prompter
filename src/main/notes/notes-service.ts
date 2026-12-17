import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, watch as fsWatch, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { NotesConflict, NotesConflictChoice, NotesKind, NotesOpenError, NotesOpenResult, NotesPosition, NotesSaveError, NotesState, RecentNote } from '../../shared/ipc';
import { NOTES_EXTENSIONS, NOTES_MAX_BYTES, RECENT_NOTES_MAX } from '../../shared/notes';
import { sanitizePosition, type Settings } from '../window-geometry';
import { excerptNotes } from './notes-excerpt';
import { uniqueNotePath } from './profile-note';
import { journal } from '../journal';

const MAX_MARK_LENGTH = 500;
const EMPTY_POSITION: NotesPosition = { line: 0, scrollTop: 0, editorScrollTop: 0, cursor: 0 };

export interface NotesDeps {
  settings: { get(): Settings; update(patch: Partial<Settings>): void };
  /** Куда лечь правкам, которые не удалось записать в сам файл. */
  recoveryPath: string;
  onState(state: NotesState): void;
  autosaveMs?: number;
  retryMs?: number;
  memoSaveMs?: number;
  watchDebounceMs?: number;
  /** Слежение за каталогом файла: редакторы заменяют файл переименованием, слежка за самим файлом при этом теряется. */
  watch?(dir: string, onEvent: (file: string | null) => void): () => void;
}

export interface NotesService {
  open(path: string): NotesOpenResult;
  /** Для интерфейса: открывает только то, что уже есть в списке недавних. */
  openRecent(path: string): NotesOpenResult;
  /** «Вставить текст»: пустой «<base>.md» (или свободное имя рядом) в dir, открыт сразу в режиме правки. */
  create(dir: string, base: string): NotesOpenResult;
  /** В недавние первым, не открывая: открытый конспект не меняется. */
  remember(path: string): void;
  /** При запуске: последний конспект и незаписанные правки. */
  restore(): void;
  save(text: string): NotesState;
  /** Текст из редактора: сразу в памяти main, на диск — после паузы. */
  edit(text: string): void;
  setEditing(editing: boolean): void;
  setPosition(position: NotesPosition): void;
  toggleMark(key: string): void;
  resolveConflict(choice: NotesConflictChoice): void;
  recent(): RecentNote[];
  state(): NotesState;
  excerpt(options?: { limit?: number; anchor?: Pick<NotesPosition, 'line'> }): string;
  /** Записать всё немедленно: перед выходом. */
  flush(): void;
  dispose(): void;
}

interface DiskStamp {
  mtimeMs: number;
  size: number;
}

interface Recovery {
  path: string;
  text: string;
  baseText: string;
}

type ReadResult = { ok: true; realPath: string; text: string; stamp: DiskStamp } | { ok: false; error: NotesOpenError };

function kindOf(path: string): NotesKind {
  return extname(path).toLowerCase() === '.md' ? 'markdown' : 'text';
}

function hasNotesExtension(path: string): boolean {
  return (NOTES_EXTENSIONS as readonly string[]).includes(extname(path).slice(1).toLowerCase());
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function readNote(path: string): ReadResult {
  if (!hasNotesExtension(path)) return { ok: false, error: 'bad-extension' };
  try {
    // Настоящий путь: файл заменяется переименованием, и ссылка на него иначе превратилась бы в копию.
    const realPath = realpathSync(path);
    const stat = statSync(realPath);
    if (!stat.isFile()) return { ok: false, error: 'unreadable' };
    if (stat.size > NOTES_MAX_BYTES) return { ok: false, error: 'too-large' };
    const text = decodeText(readFileSync(realPath));
    if (text === null) return { ok: false, error: 'not-text' };
    return { ok: true, realPath, text, stamp: { mtimeMs: stat.mtimeMs, size: stat.size } };
  } catch (error) {
    return { ok: false, error: errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

/** Почему файл не прочитан — словами конфликта. «Удалён» только при настоящем ENOENT. */
function conflictFromRead(error: NotesOpenError): NotesConflict {
  if (error === 'missing') return 'deleted';
  return error === 'too-large' || error === 'not-text' ? error : 'unreadable';
}

/** Запись через временный файл: сбой посреди записи не оставляет конспект обрезанным. */
function writeNote(path: string, text: string): DiskStamp {
  let mode: number | undefined;
  try {
    accessSync(path, constants.W_OK);
    mode = statSync(path).mode & 0o777;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, text);
    if (mode !== undefined) chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    // Каталог закрыт на запись, а сам файл нет: пишем напрямую.
    if (errorCode(error) !== 'EACCES' && errorCode(error) !== 'EPERM' && errorCode(error) !== 'EROFS') throw error;
    writeFileSync(path, text);
  }
  const stat = statSync(path);
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

function watchDirectory(dir: string, onEvent: (file: string | null) => void): () => void {
  try {
    const watcher = fsWatch(dir, { persistent: false }, (_event, file) => onEvent(file));
    watcher.on('error', (error) => console.error('Слежение за файлом конспекта прервалось', error));
    return () => watcher.close();
  } catch (error) {
    // Без слежки внешнее изменение всё равно поймает проверка перед записью.
    console.error('Слежение за файлом конспекта не запустилось', error);
    return () => undefined;
  }
}

export function createNotesService(deps: NotesDeps): NotesService {
  const autosaveMs = deps.autosaveMs ?? 800;
  const retryMs = deps.retryMs ?? 5000;
  const memoSaveMs = deps.memoSaveMs ?? 1000;
  const watchDebounceMs = deps.watchDebounceMs ?? 150;
  const watch = deps.watch ?? watchDirectory;
  const { settings } = deps;

  let path: string | null = null;
  let text = '';
  let diskText = '';
  let stamp: DiskStamp | null = null;
  let dirty = false;
  let editing = false;
  let conflict: NotesConflict | null = null;
  let saveError: NotesSaveError | null = null;
  let position: NotesPosition = { ...EMPTY_POSITION };
  let marks: string[] = [];
  let revision = 0;

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let memoTimer: ReturnType<typeof setTimeout> | null = null;
  let watchTimer: ReturnType<typeof setTimeout> | null = null;
  let stopWatching: () => void = () => undefined;

  const state = (): NotesState => ({
    path,
    name: path === null ? null : basename(path),
    kind: path === null ? 'text' : kindOf(path),
    text,
    revision,
    dirty,
    editing,
    conflict,
    saveError,
    position: { ...position },
    marks: [...marks],
  });
  const emit = () => deps.onState(state());

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null) => {
    if (timer) clearTimeout(timer);
  };

  const writeRecovery = () => {
    if (path === null) return;
    const recovery: Recovery = { path, text, baseText: diskText };
    try {
      mkdirSync(dirname(deps.recoveryPath), { recursive: true });
      writeFileSync(deps.recoveryPath, JSON.stringify(recovery), { mode: 0o600 });
    } catch (error) {
      console.error('Запасная копия конспекта не записана', error);
    }
  };

  const clearRecovery = () => {
    try {
      unlinkSync(deps.recoveryPath);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') console.error('Запасная копия конспекта не удалена', error);
    }
  };

  const readRecovery = (): Recovery | null => {
    try {
      const raw = JSON.parse(readFileSync(deps.recoveryPath, 'utf8')) as Partial<Recovery>;
      if (typeof raw.path === 'string' && typeof raw.text === 'string' && typeof raw.baseText === 'string') {
        return { path: raw.path, text: raw.text, baseText: raw.baseText };
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') console.error('Запасная копия конспекта не прочитана', error);
    }
    return null;
  };

  const persistMemo = () => {
    clearTimer(memoTimer);
    memoTimer = null;
    if (path === null) return;
    const memos = { ...settings.get().noteMemos };
    // Удалить и добавить заново: при обрезке списка уходят самые давние файлы.
    delete memos[path];
    memos[path] = { position: { ...position }, marks: [...marks] };
    settings.update({ noteMemos: memos });
  };

  const removeFromRecent = (target: string) => {
    const current = settings.get();
    settings.update({
      recentNotes: current.recentNotes.filter((p) => p !== target),
      ...(current.lastNotePath === target ? { lastNotePath: undefined } : {}),
    });
  };

  const scheduleSave = (delay: number) => {
    clearTimer(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeCurrent();
    }, delay);
    saveTimer.unref?.();
  };

  /** Что случилось с файлом с прошлого чтения. Чтение диска здесь: без него одинаковая отметка не докажет ничего, а разная — ещё не изменение. */
  const probeDisk = (): 'same' | 'changed' | 'deleted' => {
    if (path === null) return 'same';
    let current: DiskStamp;
    try {
      const stat = statSync(path);
      current = { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return 'deleted';
      return 'same';
    }
    if (stamp && current.mtimeMs === stamp.mtimeMs && current.size === stamp.size) return 'same';
    const read = readNote(path);
    if (read.ok && read.text === diskText) {
      stamp = read.stamp;
      return 'same';
    }
    return 'changed';
  };

  const enterConflict = (kind: NotesConflict) => {
    conflict = kind;
    dirty = true;
    clearTimer(saveTimer);
    saveTimer = null;
    writeRecovery();
  };

  const writeCurrent = (force = false): void => {
    if (path === null || !dirty || (conflict && !force)) return;
    clearTimer(saveTimer);
    saveTimer = null;
    if (!force) {
      const disk = probeDisk();
      if (disk !== 'same') {
        enterConflict(disk);
        emit();
        return;
      }
    }
    if (Buffer.byteLength(text) > NOTES_MAX_BYTES) {
      saveError = 'too-large';
      writeRecovery();
      emit();
      return;
    }
    try {
      stamp = writeNote(path, text);
      diskText = text;
      dirty = false;
      conflict = null;
      saveError = null;
      clearRecovery();
    } catch (error) {
      console.error('Конспект не записан', errorCode(error));
      saveError = 'write-failed';
      writeRecovery();
      scheduleSave(retryMs);
    }
    emit();
  };

  const checkOutside = () => {
    if (path === null) return;
    if (conflict) return;
    const disk = probeDisk();
    if (disk === 'same') return;
    if (disk === 'changed' && !dirty) {
      const read = readNote(path);
      if (read.ok) {
        text = read.text;
        diskText = read.text;
        stamp = read.stamp;
        revision++;
        emit();
        return;
      }
    }
    enterConflict(disk);
    emit();
  };

  const startWatching = (target: string) => {
    stopWatching();
    const name = basename(target).normalize('NFC');
    stopWatching = watch(dirname(target), (file) => {
      // macOS может вернуть имя в другой нормальной форме: для русских «й» и «ё» это важно.
      if (file !== null && file.normalize('NFC') !== name) return;
      clearTimer(watchTimer);
      watchTimer = setTimeout(checkOutside, watchDebounceMs);
      watchTimer.unref?.();
    });
  };

  const adopt = (realPath: string, content: string, diskStamp: DiskStamp | null) => {
    clearTimer(saveTimer);
    saveTimer = null;
    path = realPath;
    text = content;
    diskText = content;
    stamp = diskStamp;
    dirty = false;
    editing = false;
    conflict = null;
    saveError = null;
    revision++;
    const memo = settings.get().noteMemos[realPath];
    position = memo ? { ...memo.position } : { ...EMPTY_POSITION };
    marks = memo ? [...memo.marks] : [];
    settings.update({
      recentNotes: [realPath, ...settings.get().recentNotes.filter((p) => p !== realPath)].slice(0, RECENT_NOTES_MAX),
      lastNotePath: realPath,
    });
    startWatching(realPath);
  };

  const close = () => {
    const closing = path;
    stopWatching();
    stopWatching = () => undefined;
    clearTimer(saveTimer);
    saveTimer = null;
    path = null;
    text = '';
    diskText = '';
    stamp = null;
    dirty = false;
    editing = false;
    conflict = null;
    saveError = null;
    position = { ...EMPTY_POSITION };
    marks = [];
    revision++;
    if (closing) removeFromRecent(closing);
    clearRecovery();
  };

  const open = (target: string): NotesOpenResult => {
    const read = readNote(target);
    if (!read.ok) {
      if (read.error === 'missing') removeFromRecent(target);
      return read;
    }
    if (read.realPath === path) return { ok: true, state: state() };
    if (path !== null) {
      writeCurrent();
      if (dirty) return { ok: false, error: 'current-unsaved' };
      persistMemo();
    }
    adopt(read.realPath, read.text, read.stamp);
    emit();
    return { ok: true, state: state() };
  };

  const edit = (next: string) => {
    if (path === null || next === text) return;
    const wasDirty = dirty;
    text = next;
    dirty = conflict !== null || text !== diskText;
    if (conflict) {
      writeRecovery();
    } else if (dirty) {
      scheduleSave(autosaveMs);
    } else {
      clearTimer(saveTimer);
      saveTimer = null;
      saveError = null;
      clearRecovery();
    }
    if (dirty !== wasDirty) emit();
  };

  const create = (dir: string, base: string): NotesOpenResult => {
    // Текущие правки сначала на диск: если не ложатся, новый конспект их не вытесняет.
    if (path !== null) {
      writeCurrent();
      if (dirty) return { ok: false, error: 'current-unsaved' };
    }
    let target: string;
    try {
      mkdirSync(dir, { recursive: true });
      target = uniqueNotePath(dir, base, existsSync);
      writeFileSync(target, '', { flag: 'wx' });
    } catch (error) {
      journal.warn('notes', 'create-failed', errorCode(error) ?? '');
      return { ok: false, error: 'unreadable' };
    }
    const read = readNote(target);
    if (!read.ok) return read;
    if (path !== null) persistMemo();
    // Одно событие сразу с режимом правки: окно ставит курсор в редактор по нему.
    adopt(read.realPath, read.text, read.stamp);
    editing = true;
    emit();
    return { ok: true, state: state() };
  };

  return {
    open,
    create,
    remember: (target) => {
      settings.update({ recentNotes: [target, ...settings.get().recentNotes.filter((p) => p !== target)].slice(0, RECENT_NOTES_MAX) });
    },
    openRecent: (target) => (settings.get().recentNotes.includes(target) ? open(target) : { ok: false, error: 'missing' }),
    restore: () => {
      const recovery = readRecovery();
      if (!recovery) {
        const last = settings.get().lastNotePath;
        if (last) open(last);
        return;
      }
      const read = readNote(recovery.path);
      if (read.ok) {
        adopt(read.realPath, read.text, read.stamp);
        if (recovery.text === read.text) {
          clearRecovery();
          return;
        }
        text = recovery.text;
        dirty = true;
        if (read.text !== recovery.baseText) conflict = 'changed';
        else scheduleSave(0);
        return;
      }
      adopt(recovery.path, recovery.text, null);
      diskText = recovery.baseText;
      dirty = true;
      conflict = conflictFromRead(read.error);
    },
    save: (next) => {
      edit(next);
      writeCurrent();
      return state();
    },
    edit,
    setEditing: (on) => {
      if (path === null || editing === on) return;
      editing = on;
      if (!on) writeCurrent();
      emit();
    },
    setPosition: (next) => {
      if (path === null) return;
      position = sanitizePosition(next);
      if (!memoTimer) {
        memoTimer = setTimeout(persistMemo, memoSaveMs);
        memoTimer.unref?.();
      }
    },
    toggleMark: (key) => {
      if (path === null || key.length > MAX_MARK_LENGTH) return;
      marks = marks.includes(key) ? marks.filter((m) => m !== key) : [...marks, key];
      persistMemo();
      emit();
    },
    resolveConflict: (choice) => {
      if (path === null || !conflict) return;
      if (choice === 'mine') {
        writeCurrent(true);
        return;
      }
      const read = readNote(path);
      if (!read.ok) {
        // Закрыть и стереть копию можно только после того, как пользователь видел настоящую причину: файла правда нет.
        if (read.error === 'missing' && conflict === 'deleted') close();
        else enterConflict(conflictFromRead(read.error));
      } else if (conflict === 'changed' || conflict === 'deleted') {
        text = read.text;
        diskText = read.text;
        stamp = read.stamp;
        dirty = false;
        conflict = null;
        saveError = null;
        revision++;
        clearRecovery();
      } else {
        // Файл снова читается. Кнопка означала «прочитать снова», а не «выбросить правки».
        stamp = read.stamp;
        if (read.text === text) {
          diskText = read.text;
          dirty = false;
          conflict = null;
          clearRecovery();
        } else if (read.text === diskText) {
          conflict = null;
          scheduleSave(0);
        } else enterConflict('changed');
      }
      emit();
    },
    recent: () => settings.get().recentNotes.map((p) => ({ path: p, name: basename(p) })),
    state,
    excerpt: (options = {}) =>
      excerptNotes(text, {
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        line: options.anchor?.line ?? position.line,
      }),
    flush: () => {
      writeCurrent();
      if (dirty) writeRecovery();
      clearTimer(saveTimer);
      saveTimer = null;
      persistMemo();
    },
    dispose: () => {
      if (memoTimer) persistMemo();
      for (const timer of [saveTimer, watchTimer]) clearTimer(timer);
      saveTimer = null;
      watchTimer = null;
      stopWatching();
    },
  };
}
