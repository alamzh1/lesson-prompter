import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HintRecord } from '../shared/ipc';
import type { ExportLabels } from './export-format';
import { createExportService, createLessonLog } from './export-service';

const labels: ExportLabels = {
  title: 'Урок', exportedAt: 'Экспорт', notes: 'Конспект', counts: (r, h) => `${r}/${h}`, timeline: 'Ход', teacher: 'Преподаватель', student: 'Ученик',
  hint: 'Подсказка', fromStudent: 'ученик', auto: 'авто', withScreen: 'экран', cancelled: 'отменён', truncated: 'оборван', failed: 'нет ответа', empty: 'пусто',
};
const NOW = new Date(2026, 10, 3, 15, 42, 0).getTime();
const hint = (hintId: string, text: string, startedAt = NOW): HintRecord => ({ hintId, question: 'q', withScreen: false, text, status: 'done', truncated: false, startedAt });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lp-export-'));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe('журнал урока', () => {
  it('реплика с тем же id заменяет текст; порядок по времени; очистка опустошает', () => {
    const log = createLessonLog();
    log.addFinal({ id: 'a', speaker: 'teacher', text: 'раз', ts: 20 });
    log.addFinal({ id: 'b', speaker: 'student', text: 'два', ts: 10 });
    log.addFinal({ id: 'a', speaker: 'teacher', text: 'раз!', ts: 20 });
    expect(log.transcript().map((e) => e.text)).toEqual(['два', 'раз!']);
    log.clear();
    expect(log.transcript()).toEqual([]);
  });

  it('подсказки обновляются по hintId и переживают очистку чата в интерфейсе', () => {
    const log = createLessonLog();
    log.syncHints([hint('h1', 'нач')]);
    log.syncHints([hint('h1', 'начало и конец'), hint('h2', 'вторая')]);
    // Чат очищен кнопкой: в сервисе подсказок пусто, но урок помнит всё.
    log.syncHints([]);
    expect(log.hints().map((h) => [h.hintId, h.text])).toEqual([['h1', 'начало и конец'], ['h2', 'вторая']]);
  });

  it('не растёт без предела', () => {
    const log = createLessonLog();
    for (let i = 0; i < 30_000; i++) log.addFinal({ id: `e${i}`, speaker: 'teacher', text: 'x', ts: i });
    expect(log.transcript().length).toBeLessThanOrEqual(20_000);
    expect(log.transcript().at(-1)?.id).toBe('e29999');
  });
});

describe('экспорт урока в файл', () => {
  const make = () => {
    const log = createLessonLog();
    log.addFinal({ id: '1', speaker: 'teacher', text: 'Здравствуйте', ts: NOW - 60_000 });
    log.syncHints([hint('h1', 'ответ')]);
    return { log, service: createExportService({ log, notesName: () => 'plan.md', labels: () => labels, now: () => NOW }) };
  };

  it('пишет .md с расшифровкой и подсказками', () => {
    const { service } = make();
    const result = service.exportLesson(dir);
    expect(result).toMatchObject({ ok: true, name: 'lesson-2026-11-03-1542.md', replicas: 1, hints: 1 });
    const text = readFileSync(join(dir, 'lesson-2026-11-03-1542.md'), 'utf8');
    expect(text).toContain('**[15:41:00] Преподаватель:** Здравствуйте');
    expect(text).toContain('### [15:42:00] Подсказка');
    expect(text).toContain('Конспект: plan.md');
  });

  it('второй экспорт в ту же минуту не затирает первый', () => {
    const { service } = make();
    service.exportLesson(dir);
    const second = service.exportLesson(dir);
    expect(second.ok && second.name).toBe('lesson-2026-11-03-1542-2.md');
    expect(readdirSync(dir).sort()).toEqual(['lesson-2026-11-03-1542-2.md', 'lesson-2026-11-03-1542.md']);
  });

  it('создаёт папку, если её нет', () => {
    const { service } = make();
    const nested = join(dir, 'a', 'b');
    expect(service.exportLesson(nested).ok).toBe(true);
    expect(existsSync(join(nested, 'lesson-2026-11-03-1542.md'))).toBe(true);
  });

  it('ошибка записи: урок цел, файла-огрызка нет, после исправления папки тот же урок сохраняется', () => {
    const { service, log } = make();
    const blocker = join(dir, 'file-not-folder');
    writeFileSync(blocker, 'x');
    expect(service.exportLesson(join(blocker, 'sub'))).toEqual({ ok: false, error: 'write-failed' });
    expect(readdirSync(dir)).toEqual(['file-not-folder']);
    expect(log.transcript()).toHaveLength(1);
    expect(log.hints()).toHaveLength(1);
    const again = service.exportLesson(dir);
    expect(again.ok).toBe(true);
    expect(readFileSync(join(dir, 'lesson-2026-11-03-1542.md'), 'utf8')).toContain('Здравствуйте');
  });

  it('пустой урок: файл не создаётся', () => {
    const service = createExportService({ log: createLessonLog(), notesName: () => null, labels: () => labels, now: () => NOW });
    expect(service.exportLesson(dir)).toEqual({ ok: false, error: 'empty' });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('неэкспортированный урок', () => {
  it('пустой урок не считается несохранённым; реплика делает его несохранённым', () => {
    const log = createLessonLog();
    const service = createExportService({ log, notesName: () => null, labels: () => labels, now: () => NOW });
    expect(service.unsaved()).toBe(false);
    log.addFinal({ id: 'a', speaker: 'teacher', text: 'раз', ts: 1 });
    expect(service.unsaved()).toBe(true);
  });

  it('после успешного экспорта сохранён; новая реплика или изменённая подсказка — снова нет', () => {
    const log = createLessonLog();
    const service = createExportService({ log, notesName: () => null, labels: () => labels, now: () => NOW });
    log.syncHints([{ ...hint('h1', 'нач'), status: 'streaming' }]);
    expect(service.exportLesson(dir).ok).toBe(true);
    expect(service.unsaved()).toBe(false);
    // Те же записи ещё раз (событие started/screen) — урок не изменился.
    log.syncHints([{ ...hint('h1', 'нач'), status: 'streaming' }]);
    expect(service.unsaved()).toBe(false);
    // Ответ дописался после экспорта: в файле его нет.
    log.syncHints([hint('h1', 'начало и конец')]);
    expect(service.unsaved()).toBe(true);
    expect(service.exportLesson(dir).ok).toBe(true);
    log.addFinal({ id: 'x', speaker: 'student', text: 'вопрос', ts: 5 });
    expect(service.unsaved()).toBe(true);
  });

  it('неудачный экспорт не отмечает урок сохранённым; очистка — пустой урок', () => {
    const log = createLessonLog();
    const service = createExportService({ log, notesName: () => null, labels: () => labels, now: () => NOW });
    log.addFinal({ id: 'a', speaker: 'teacher', text: 'раз', ts: 1 });
    writeFileSync(join(dir, 'file'), 'x');
    expect(service.exportLesson(join(dir, 'file', 'sub')).ok).toBe(false);
    expect(service.unsaved()).toBe(true);
    log.clear();
    expect(service.unsaved()).toBe(false);
  });
});
