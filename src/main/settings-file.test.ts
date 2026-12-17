import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { corruptName, createBackupWriter, nodeConfigFs, planRecovery, recoverConfig, repairTypes, SETTINGS_SCHEMA, type ConfigFs } from './settings-file';
import { migrateSettings, SETTINGS_SCHEMA_VERSION } from './settings-migrations';
import { sanitizeSettings } from './window-geometry';

const profiles = [
  { id: 'default', name: 'Общий', prompt: 'p', length: 'normal', format: 'auto' },
  { id: 'p1', name: 'Химия', prompt: 'q', length: 'short', format: 'auto', vocabulary: ['моль', 'валентность'] },
];
const good = JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, profiles, activeProfileId: 'p1', sttProvider: 'gigaam' });

describe('восстановление файла настроек', () => {
  it('исправный файл не трогается', () => {
    expect(planRecovery({ main: good, backup: null })).toEqual({ kind: 'ok' });
  });

  it('файла нет (первый запуск или удалён руками): не восстанавливаем, это не порча', () => {
    expect(planRecovery({ main: null, backup: good })).toEqual({ kind: 'ok' });
  });

  it('битый файл и исправный резерв: берётся резерв как есть, профили и словарь на месте', () => {
    for (const broken of ['{"profiles": [', '', 'null', '[1,2]', '\u0000\u0000']) {
      const plan = planRecovery({ main: broken, backup: good });
      expect(plan, JSON.stringify(broken)).toEqual({ kind: 'restore', content: good });
    }
  });

  it('битые оба: сброс, как раньше', () => {
    expect(planRecovery({ main: '{', backup: '{' })).toEqual({ kind: 'reset' });
    expect(planRecovery({ main: '{', backup: null })).toEqual({ kind: 'reset' });
  });

  it('восстановление из резерва — не «пустой файл»: шаг Deepgram не срабатывает и выбор не меняется', () => {
    const plan = planRecovery({ main: '{', backup: good });
    if (plan.kind !== 'restore') throw new Error('ожидался restore');
    const migrated = migrateSettings(JSON.parse(plan.content), { hasDeepgramKey: true });
    expect(migrated.changed).toBe(false);
    expect(migrated.data.sttProvider).toBe('gigaam');
    // Сброс после двух битых файлов по-прежнему не закрепляет Deepgram за ключом на диске.
    expect(migrateSettings({}, { hasDeepgramKey: true }).data.sttProvider).toBeUndefined();
  });

  it('имя для сохранённого битого файла: с меткой времени, без двоеточий', () => {
    expect(corruptName('config.json', Date.UTC(2026, 10, 5, 9, 8, 7, 6))).toBe('config.corrupt-2026-11-05T09-08-07-006Z.json');
    expect(corruptName('config.backup.json', 0)).toBe('config.backup.corrupt-1970-01-01T00-00-00-000Z.json');
  });
});

describe('починка типов без потери неизвестных ключей', () => {
  it('файл будущей версии: неверный тип известного ключа чинится, неизвестные ключи и их значения остаются', () => {
    const raw = { schemaVersion: 99, opacity: 'много', futureFeature: { a: 1 }, futureList: [1, 2], profiles, theme: 'dark' };
    const { data, changed } = repairTypes(raw, SETTINGS_SCHEMA, sanitizeSettings(raw) as unknown as Record<string, unknown>);
    expect(changed).toBe(true);
    expect(data.opacity).toBe(100);
    expect(data.futureFeature).toEqual({ a: 1 });
    expect(data.futureList).toEqual([1, 2]);
    expect(data.schemaVersion).toBe(99);
    expect(data.profiles).toEqual(profiles);
    expect(data.theme).toBe('dark');
  });

  it('значение без замены удаляется, а не подменяется умолчанием: умолчания в файл не пишутся', () => {
    const raw = { sttProvider: 5, bounds: { x: 1 }, recentNotes: ['a', 2] };
    const { data } = repairTypes(raw, SETTINGS_SCHEMA, {});
    expect('sttProvider' in data).toBe(false);
    expect('bounds' in data).toBe(false);
    expect('recentNotes' in data).toBe(false);
  });

  it('настройки ответа под защитой схемы: неверный тип чинится, прежние поля до миграции переживают починку; режима и предметов в схеме нет', () => {
    for (const gone of ['mode', 'autoHint', 'profiles', 'activeProfileId', 'systemPrompt', 'replicaCount']) expect(SETTINGS_SCHEMA).not.toHaveProperty(gone);
    expect(SETTINGS_SCHEMA).toHaveProperty('vocabulary.type', 'array');
    expect(SETTINGS_SCHEMA).toHaveProperty('answerInstructions.type', 'string');
    expect(SETTINGS_SCHEMA).toHaveProperty('interview.type', 'object');
    const broken = { interview: 'мусор', profiles };
    const { data, changed } = repairTypes(broken, SETTINGS_SCHEMA, sanitizeSettings(broken) as unknown as Record<string, unknown>);
    expect(changed).toBe(true);
    expect(data.interview).toEqual({ length: 'normal', endPauseMs: 900 });
    expect(data.profiles).toEqual(profiles);
    const good = { interview: { candidate: { name: 'Иван' } } };
    expect(repairTypes(good, SETTINGS_SCHEMA, sanitizeSettings(good) as unknown as Record<string, unknown>)).toEqual({ data: good, changed: false });
  });

  it('верные типы: ничего не меняется', () => {
    const raw = { opacity: 50, bounds: { x: 1, y: 2, width: 3, height: 4 }, recentNotes: ['a'], unknown: 'x' };
    expect(repairTypes(raw, SETTINGS_SCHEMA, {})).toEqual({ data: raw, changed: false });
  });
});

describe('файлы настроек на диске', () => {
  const dirs: string[] = [];
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lp-config-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });
  const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);
  const corrupt = (dir: string, prefix = 'config.corrupt-') => readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();

  it('восстановление: резерв атомарно ложится поверх битого, битый сохранён копией, резерв не тронут', () => {
    const dir = temp();
    writeFileSync(join(dir, 'config.json'), '{"profiles": [');
    writeFileSync(join(dir, 'config.backup.json'), good);
    expect(recoverConfig(dir, nodeConfigFs, NOW)).toEqual({ recovery: 'restored', protectBackup: 'none' });
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe(good);
    expect(readFileSync(join(dir, 'config.backup.json'), 'utf8')).toBe(good);
    expect(corrupt(dir).map((n) => readFileSync(join(dir, n), 'utf8'))).toEqual(['{"profiles": [']);
  });

  it('запись не удалась (ENOSPC): config.json не исчезает, хороший резерв не перезаписывается до конца запуска', () => {
    const dir = temp();
    writeFileSync(join(dir, 'config.json'), '{"profiles": [');
    writeFileSync(join(dir, 'config.backup.json'), good);
    const failing: ConfigFs = { ...nodeConfigFs, writeAtomic: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } };
    expect(recoverConfig(dir, failing, NOW)).toEqual({ recovery: 'reset', protectBackup: 'always' });
    expect(existsSync(join(dir, 'config.json'))).toBe(true);
    expect(readFileSync(join(dir, 'config.backup.json'), 'utf8')).toBe(good);
  });

  it('основного файла нет, а резерв есть: при запуске резерв не перезаписывается пустыми настройками', () => {
    const dir = temp();
    writeFileSync(join(dir, 'config.backup.json'), good);
    expect(recoverConfig(dir, nodeConfigFs, NOW)).toEqual({ recovery: null, protectBackup: 'startup' });
    expect(readFileSync(join(dir, 'config.backup.json'), 'utf8')).toBe(good);
  });

  it('битые оба: основной убран (store начнёт с нуля), оба сохранены копиями', () => {
    const dir = temp();
    writeFileSync(join(dir, 'config.json'), '{');
    writeFileSync(join(dir, 'config.backup.json'), 'nope');
    expect(recoverConfig(dir, nodeConfigFs, NOW)).toEqual({ recovery: 'reset', protectBackup: 'none' });
    expect(existsSync(join(dir, 'config.json'))).toBe(false);
    expect(corrupt(dir)).toHaveLength(1);
    expect(corrupt(dir, 'config.backup.corrupt-')).toHaveLength(1);
  });

  it('битых копий хранится не больше трёх: старые удаляются', () => {
    const dir = temp();
    for (let day = 1; day <= 5; day++) writeFileSync(join(dir, corruptName('config.json', Date.UTC(2026, 9, day))), `old${day}`);
    writeFileSync(join(dir, 'config.json'), '{');
    writeFileSync(join(dir, 'config.backup.json'), good);
    recoverConfig(dir, nodeConfigFs, NOW);
    const kept = corrupt(dir);
    expect(kept).toHaveLength(3);
    expect(kept.map((n) => readFileSync(join(dir, n), 'utf8'))).toEqual(['old4', 'old5', '{']);
  });

  it('резерв пишется отложенно: серия изменений — одна запись; flush при выходе дописывает сразу', () => {
    vi.useFakeTimers();
    let writes = 0;
    const writer = createBackupWriter(() => writes++, 1500);
    writer.schedule();
    writer.schedule();
    vi.advanceTimersByTime(1000);
    writer.schedule();
    expect(writes).toBe(0);
    vi.advanceTimersByTime(1499);
    expect(writes).toBe(0);
    vi.advanceTimersByTime(1);
    expect(writes).toBe(1);
    writer.flush();
    expect(writes, 'нечего дописывать').toBe(1);
    writer.schedule();
    writer.flush();
    expect(writes).toBe(2);
    vi.advanceTimersByTime(5000);
    expect(writes).toBe(2);
  });
});
