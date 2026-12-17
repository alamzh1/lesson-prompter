import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { InterviewAnswer } from '../shared/ipc';
import type { SttEvent } from '../shared/stt';
import { exportFileName, formatLesson, type ExportLabels } from './export-format';

// Предохранитель: урок в 90 минут — несколько тысяч реплик; столько не наберётся, если сервер не сошёл с ума.
const MAX_EVENTS = 20_000;
const MAX_ANSWERS = 500;

/**
 * Весь урок в памяти, пока не начат новый сеанс. Расшифровка в TranscriptStore держит только последние
 * 30 минут, а сервис ответов — только последний ответ; экспорту нужен урок целиком.
 */
export interface LessonLog {
  addFinal(event: SttEvent): void;
  /** Текущий ответ из состояния сервиса: запоминается законченный, кроме комментария модели. */
  syncAnswer(answer: InterviewAnswer | null): void;
  transcript(): SttEvent[];
  answers(): InterviewAnswer[];
  clear(): void;
  /** Растёт при каждом изменении урока, никогда не сбрасывается: по нему экспорт узнаёт, сохранено ли последнее. */
  revision(): number;
}

export function createLessonLog(): LessonLog {
  let events: SttEvent[] = [];
  const answers = new Map<string, InterviewAnswer>();
  let revision = 0;
  return {
    revision: () => revision,
    addFinal(event) {
      revision++;
      const existing = events.findIndex((e) => e.id === event.id);
      if (existing >= 0) events[existing] = { ...event };
      else {
        let at = events.length;
        while (at > 0 && events[at - 1]!.ts > event.ts) at--;
        events.splice(at, 0, { ...event });
      }
      if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    },
    syncAnswer(answer) {
      if (!answer || answer.status !== 'done' || answer.meta) return;
      const known = answers.get(answer.answerId);
      // Тот же ответ приходит с каждым событием сервиса: урок меняется, только если в ответе что-то другое.
      if (known && JSON.stringify(known) === JSON.stringify(answer)) return;
      answers.set(answer.answerId, structuredClone(answer));
      revision++;
      while (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value as string);
    },
    transcript: () => events.map((e) => ({ ...e })),
    answers: () => [...answers.values()].map((a) => structuredClone(a)),
    clear() {
      events = [];
      answers.clear();
      revision++;
    },
  };
}

export type ExportError = 'empty' | 'write-failed';
export type ExportResult = { ok: true; path: string; name: string; replicas: number; answers: number } | { ok: false; error: ExportError };

export interface ExportService {
  exportLesson(dir: string): ExportResult;
  hasContent(): boolean;
  /** В уроке есть что терять: после последнего удачного экспорта появились реплики или ответы. */
  unsaved(): boolean;
}

const MAX_NAME_ATTEMPTS = 99;

export function createExportService(deps: { log: LessonLog; notesName(): string | null; labels(): ExportLabels; now?(): number }): ExportService {
  const now = deps.now ?? (() => Date.now());
  let exportedRevision = -1;
  const hasContent = () => deps.log.transcript().length > 0 || deps.log.answers().length > 0;
  return {
    hasContent,
    unsaved: () => hasContent() && deps.log.revision() !== exportedRevision,
    exportLesson(dir) {
      const revision = deps.log.revision();
      const transcript = deps.log.transcript();
      const answers = deps.log.answers();
      if (transcript.length === 0 && answers.length === 0) return { ok: false, error: 'empty' };
      const at = now();
      const text = formatLesson({ transcript, answers, notesName: deps.notesName(), exportedAt: at, labels: deps.labels() });
      const base = exportFileName(at);
      try {
        mkdirSync(dir, { recursive: true });
        for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
          const name = attempt === 1 ? base : base.replace(/\.md$/, `-${attempt}.md`);
          const path = join(dir, name);
          let fd: number;
          try {
            // 'wx': существующий файл не перезаписывается.
            fd = openSync(path, 'wx', 0o600);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
            throw error;
          }
          try {
            writeSync(fd, text);
          } catch (error) {
            // Огрызок недописанного файла не оставляем; удаляем только тот, что создали сами.
            closeSync(fd);
            rmSync(path, { force: true });
            throw error;
          }
          closeSync(fd);
          exportedRevision = revision;
          return { ok: true, path, name, replicas: transcript.length, answers: answers.length };
        }
        return { ok: false, error: 'write-failed' };
      } catch {
        return { ok: false, error: 'write-failed' };
      }
    },
  };
}
