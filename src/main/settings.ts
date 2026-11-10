import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import Store from 'electron-store';
import { journal } from './journal';
import { CONFIG_BACKUP, CONFIG_FILE, createBackupWriter, nodeConfigFs, parseConfig, recoverConfig, repairTypes, SETTINGS_SCHEMA } from './settings-file';
import { migrateSettings } from './settings-migrations';
import { LAYOUT_VERSION, migrateLayout, sanitizeSettings, type Settings } from './window-geometry';

export type { Settings };
export { CONFIG_BACKUP };

/** restored — файл был битый, взят резерв; reset — битые оба (или резерв не лёг), настройки с нуля. Сообщается пользователю один раз. */
export type SettingsRecovery = 'restored' | 'reset';

export interface SettingsService {
  get(): Settings;
  update(patch: Partial<Settings>): void;
  recovery(): SettingsRecovery | null;
  /** Перед выходом: отложенный резерв дописывается сразу. */
  flush(): void;
}

/** Резерв — через столько после последнего изменения. */
const BACKUP_DELAY_MS = 1500;

/** Значение неверного типа: схема отказалась бы открывать файл. Чиним только его, остальное, включая неизвестные ключи, оставляем. */
function repairFile(dir: string): void {
  const text = nodeConfigFs.read(join(dir, CONFIG_FILE));
  const raw = text === null ? null : parseConfig(text);
  if (!raw) return;
  const { data, changed } = repairTypes(raw, SETTINGS_SCHEMA, sanitizeSettings(raw) as unknown as Record<string, unknown>);
  if (!changed) return;
  try {
    nodeConfigFs.writeAtomic(join(dir, CONFIG_FILE), JSON.stringify(data, null, '\t'));
    journal.warn('settings', 'type-repaired');
  } catch (error) {
    journal.warn('settings', 'repair-failed', error instanceof Error ? error.name : '');
  }
}

export function createSettings(): SettingsService {
  const dir = app.getPath('userData');
  const { recovery, protectBackup } = recoverConfig(dir, nodeConfigFs, Date.now());
  if (recovery === 'restored') journal.warn('settings', 'restored');
  if (recovery === 'reset') journal.warn('settings', protectBackup === 'always' ? 'restore-failed' : 'reset');
  repairFile(dir);
  // Последний предохранитель: сюда доходит только то, что не поймали recoverConfig и repairFile.
  const store = new Store<Settings>({ schema: SETTINGS_SCHEMA, clearInvalidConfig: true });
  let backedUp: string | null = null;
  const backup = () => {
    if (protectBackup === 'always') return;
    try {
      const content = JSON.stringify(store.store, null, '\t');
      if (content === backedUp || parseConfig(content) === null) return;
      nodeConfigFs.writeAtomic(join(dir, CONFIG_BACKUP), content);
      backedUp = content;
    } catch (error) {
      journal.warn('settings', 'backup-failed', error instanceof Error ? error.name : '');
    }
  };
  const writer = createBackupWriter(backup, BACKUP_DELAY_MS);
  // Схема файла: версия и миграции. Файл из будущей версии не переписываем.
  const migration = migrateSettings(store.store, { hasDeepgramKey: existsSync(join(dir, 'deepgram-key.enc')) });
  if (migration.changed) {
    const { data } = repairTypes(migration.data, SETTINGS_SCHEMA, sanitizeSettings(migration.data) as unknown as Record<string, unknown>);
    try {
      store.store = data as Partial<Settings> as Settings;
    } catch {
      store.store = sanitizeSettings(migration.data);
    }
  }
  const before = sanitizeSettings(store.store);
  const migrated = migrateLayout(before);
  if (migrated !== before) {
    if (!migrated.bounds) store.delete('bounds');
    store.set('layoutVersion', LAYOUT_VERSION);
  }
  // Основной файл создан с нуля, а исправный резерв есть: при запуске его не затираем пустыми настройками.
  if (protectBackup === 'none') backup();
  return {
    // Диапазон схема не проверяет намеренно: значение вне диапазона приводится к нему, а не теряется.
    get: () => sanitizeSettings(store.store),
    update: (patch) => {
      for (const [key, value] of Object.entries(patch) as [keyof Settings, unknown][]) {
        if (value === undefined) store.delete(key);
        else store.set({ [key]: value } as Partial<Settings>);
      }
      // Запись прошла: она станет последней исправной копией, когда изменения утихнут.
      writer.schedule();
    },
    recovery: () => recovery,
    flush: () => writer.flush(),
  };
}
