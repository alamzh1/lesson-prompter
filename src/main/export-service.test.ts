import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InterviewAnswer } from '../shared/ipc';
import type { ExportLabels } from './export-format';
import { createExportService, createLessonLog } from './export-service';

const labels: ExportLabels = {
  title: 'Урок', exportedAt: 'Экспорт', notes: 'Конспект', counts: (r, a) => `${r}/${a}`, timeline: 'Ход', teacher: 'Я', student: 'Собеседник',
  answer: 'Ответ', supports: 'Опоры', withScreen: 'экран', insufficient: 'мало данных', truncated: 'оборван', empty: 'пусто',
};
const NOW = new Date(2026, 10, 3, 15, 42, 0).getTime();
const answer = (answerId: string, text: string, over: Partial<InterviewAnswer> = {}): InterviewAnswer => ({
  answerId, questionId: null, question: 'q', length: 'normal', origin: 'manual', text, status: 'done', insufficient: false, meta: false, unsupportedNumbers: [], truncated: false, withScreen: false,
  timings: { endDetectMs: null, sttMs: null, classifyMs: null, firstTokenMs: null, totalMs: null }, startedAt: NOW, ...over,
});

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

  it('ответы копятся по answerId: только законченные, комментарий модели и недописанный — нет; очистка сервиса ответов урок не трогает', () => {
    const log = createLessonLog();
    log.syncAnswer(answer('a1', 'нач', { status: 'streaming' }));
    log.syncAnswer(answer('a1', 'начало и конец'));
    log.syncAnswer(answer('a2', 'На экране открыт ChatGPT.', { meta: true }));
    log.syncAnswer(answer('a3', '', { status: 'error', error: 'network' }));
    log.syncAnswer(answer('a4', 'вторая'));
    // Сервис ответов сброшен: состояние без ответа, урок помнит всё.
    log.syncAnswer(null);
    expect(log.answers().map((a) => [a.answerId, a.text])).toEqual([['a1', 'начало и конец'], ['a4', 'вторая']]);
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
    log.syncAnswer(answer('a1', 'ответ'));
    return { log, service: createExportService({ log, notesName: () => 'plan.md', labels: () => labels, now: () => NOW }) };
  };

  it('пишет .md с расшифровкой и ответами', () => {
    const { service } = make();
    const result = service.exportLesson(dir);
    expect(result).toMatchObject({ ok: true, name: 'lesson-2026-11-03-1542.md', replicas: 1, answers: 1 });
    const text = readFileSync(join(dir, 'lesson-2026-11-03-1542.md'), 'utf8');
    expect(text).toContain('**[15:41:00] Я:** Здравствуйте');
    expect(text).toContain('### [15:42:00] Ответ');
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
    expect(log.answers()).toHaveLength(1);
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

  it('после успешного экспорта сохранён; новая реплика или новый ответ — снова нет', () => {
    const log = createLessonLog();
    const service = createExportService({ log, notesName: () => null, labels: () => labels, now: () => NOW });
    log.syncAnswer(answer('a1', 'первый'));
    expect(service.exportLesson(dir).ok).toBe(true);
    expect(service.unsaved()).toBe(false);
    // То же состояние ещё раз (каждое событие сервиса ответов) — урок не изменился.
    log.syncAnswer(answer('a1', 'первый'));
    log.syncAnswer(answer('a2', 'нач', { status: 'streaming' }));
    expect(service.unsaved()).toBe(false);
    // Ответ дописался после экспорта: в файле его нет.
    log.syncAnswer(answer('a2', 'начало и конец'));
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
