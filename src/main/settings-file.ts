// Файл настроек на диске: схема типов, восстановление из резерва, починка типов, резерв. Без Electron: тесты идут на обычном Node.
import { copyFileSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Raw = Record<string, unknown>;
interface FieldSchema {
  type: 'number' | 'string' | 'boolean' | 'object' | 'array';
  properties?: Record<string, { type: 'number' }>;
  required?: readonly string[];
  items?: { type: 'string' };
}

/** Схема electron-store: только типы. Диапазоны приводит sanitizeSettings, чтобы значение не терялось. */
export const SETTINGS_SCHEMA = {
  opacity: { type: 'number', default: 100 },
  bounds: {
    type: 'object',
    properties: {
      x: { type: 'number' },
      y: { type: 'number' },
      width: { type: 'number' },
      height: { type: 'number' },
    },
    required: ['x', 'y', 'width', 'height'],
  },
  model: { type: 'string' },
  hintBarDismissed: { type: 'boolean' },
  welcomeShown: { type: 'boolean' },
  welcomeVersion: { type: 'number' },
  sttLanguage: { type: 'string' },
  sttProvider: { type: 'string' },
  whisperModel: { type: 'string' },
  layoutVersion: { type: 'number' },
  activeTab: { type: 'string' },
  fontSize: { type: 'number' },
  teleprompterSpeed: { type: 'number' },
  recentNotes: { type: 'array', items: { type: 'string' } },
  lastNotePath: { type: 'string' },
  noteMemos: { type: 'object' },
  micId: { type: 'string' },
  systemAudio: { type: 'boolean' },
  systemDeviceId: { type: 'string' },
  answerSource: { type: 'string' },
  openaiModel: { type: 'string' },
  chatgptModel: { type: 'string' },
  chatgptHostId: { type: 'string' },
  chatgptNoticeShown: { type: 'boolean' },
  answerInstructions: { type: 'string' },
  vocabulary: { type: 'array', items: { type: 'string' } },
  withScreen: { type: 'boolean' },
  profileNoteText: { type: 'string' },
  profileNoteOpen: { type: 'boolean' },
  schemaVersion: { type: 'number' },
  hotkeys: { type: 'object' },
  arrowHotkeys: { type: 'boolean' },
  theme: { type: 'string' },
  language: { type: 'string' },
  exportDir: { type: 'string' },
  wizardStatus: { type: 'string' },
  wizardStep: { type: 'number' },
  interview: { type: 'object' },
} as const;

const isPlainObject = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

function matches(value: unknown, schema: FieldSchema): boolean {
  switch (schema.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value) && (schema.items === undefined || value.every((item) => typeof item === schema.items?.type));
    case 'object':
      if (!isPlainObject(value)) return false;
      if (schema.required?.some((key) => !(key in value))) return false;
      return Object.entries(schema.properties ?? {}).every(([key, field]) => !(key in value) || matches(value[key], field));
  }
}

/** Разбор содержимого файла: только объект считается настройками. */
export function parseConfig(text: string): Raw | null {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

export type RecoveryPlan = { kind: 'ok' } | { kind: 'restore'; content: string } | { kind: 'reset' };

/** main и backup — содержимое файлов, null — файла нет. Отсутствующий файл — не порча: первый запуск или удалён руками. */
export function planRecovery(files: { main: string | null; backup: string | null }): RecoveryPlan {
  if (files.main === null || parseConfig(files.main) !== null) return { kind: 'ok' };
  if (files.backup !== null && parseConfig(files.backup) !== null) return { kind: 'restore', content: files.backup };
  return { kind: 'reset' };
}

/** config.json → config.corrupt-<время>.json: битый файл не удаляется, его можно разобрать или вернуть руками. */
export function corruptName(file: string, at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  return file.replace(/\.json$/, `.corrupt-${stamp}.json`);
}

/**
 * Значения неверного типа: схема отказалась бы открыть файл. Заменяем только их — исправленным значением, если оно подходит,
 * иначе удаляем. Неизвестные ключи (файл новой версии) остаются как были, умолчания в файл не дописываются.
 */
export function repairTypes(raw: Raw, schema: Record<string, FieldSchema>, fixed: Raw): { data: Raw; changed: boolean } {
  const data: Raw = { ...raw };
  let changed = false;
  for (const [key, field] of Object.entries(schema)) {
    if (!(key in data) || matches(data[key], field)) continue;
    changed = true;
    if (key in fixed && matches(fixed[key], field)) data[key] = fixed[key];
    else delete data[key];
  }
  return { data, changed };
}

export const CONFIG_FILE = 'config.json';
/** Последняя исправная копия. Ключей в ней нет: они лежат отдельно, в *.enc. */
export const CONFIG_BACKUP = 'config.backup.json';
/** Сколько битых копий каждого файла держать рядом. */
export const CORRUPT_KEEP = 3;

export interface ConfigFs {
  read(path: string): string | null;
  /** Временный файл и переименование: оборванная запись не оставит половину файла. */
  writeAtomic(path: string, content: string): void;
  copy(from: string, to: string): void;
  list(dir: string): string[];
  remove(path: string): void;
}

export const nodeConfigFs: ConfigFs = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  writeAtomic: (path, content) => {
    const temp = `${path}.tmp`;
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, path);
  },
  copy: (from, to) => copyFileSync(from, to),
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  remove: (path) => rmSync(path, { force: true }),
};

/**
 * none — резерв пишется как обычно; startup — основной файл создаётся с нуля, а исправный резерв есть: при запуске резерв
 * не трогаем (иначе пустые настройки затёрли бы его); always — восстановить не удалось, до конца запуска резерв не пишется.
 */
export type BackupProtection = 'none' | 'startup' | 'always';

/** Битый файл сохраняется копией рядом; держим только последние CORRUPT_KEEP. Ошибка копии восстановление не останавливает. */
function keepCorrupt(dir: string, file: string, fs: ConfigFs, now: number): void {
  try {
    fs.copy(join(dir, file), join(dir, corruptName(file, now)));
  } catch {
    // Копию сохранить не удалось: восстановление всё равно важнее.
  }
  const prefix = file.replace(/\.json$/, '.corrupt-');
  const copies = fs.list(dir).filter((name) => name.startsWith(prefix) && name.endsWith('.json')).sort();
  for (const name of copies.slice(0, Math.max(0, copies.length - CORRUPT_KEEP))) {
    try {
      fs.remove(join(dir, name));
    } catch {
      // Лишняя старая копия — не беда.
    }
  }
}

/**
 * До открытия store. Порядок такой, чтобы ни одно падение посередине не оставило ни пустого config.json, ни затёртого резерва:
 * сначала копия битого файла, потом атомарная запись резерва поверх него.
 */
export function recoverConfig(dir: string, fs: ConfigFs, now: number): { recovery: 'restored' | 'reset' | null; protectBackup: BackupProtection } {
  const mainPath = join(dir, CONFIG_FILE);
  const backupPath = join(dir, CONFIG_BACKUP);
  const main = fs.read(mainPath);
  const backup = fs.read(backupPath);
  const plan = planRecovery({ main, backup });
  if (plan.kind === 'ok') return { recovery: null, protectBackup: main === null && backup !== null && parseConfig(backup) !== null ? 'startup' : 'none' };
  keepCorrupt(dir, CONFIG_FILE, fs, now);
  if (plan.kind === 'restore') {
    try {
      fs.writeAtomic(mainPath, plan.content);
      return { recovery: 'restored', protectBackup: 'none' };
    } catch {
      // Диск полон или нет доступа: config.json остался прежним битым, store начнёт с нуля, хороший резерв не трогаем.
      return { recovery: 'reset', protectBackup: 'always' };
    }
  }
  if (backup !== null) keepCorrupt(dir, CONFIG_BACKUP, fs, now);
  try {
    fs.remove(mainPath);
  } catch {
    // electron-store сам сбросит неразбираемый файл.
  }
  return { recovery: 'reset', protectBackup: 'none' };
}

/** Резерв пишется не на каждое изменение, а через delayMs после последнего: ползунок не удваивает синхронную запись. */
export function createBackupWriter(write: () => void, delayMs: number): { schedule(): void; flush(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    write();
  };
  return {
    schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
      timer.unref?.();
    },
    flush() {
      if (timer) run();
    },
  };
}
