import { looksLikeQuestion } from '../../shared/question';
import type { SttEvent } from '../../shared/stt';

// Правило вопроса живёт в shared/question: им же пользуются автоподсказка и режим собеседования.
export { looksLikeQuestion };

export const TRANSCRIPT_WINDOW_MS = 30 * 60_000;
// Предохранитель поверх окна: реплики в 30 минутах столько не наберётся, если сервер не сошёл с ума.
const MAX_ENTRIES = 5000;

export interface TranscriptStore {
  /** Тот же id заменяет текст: так поздний ответ сервера уточняет реплику, закрытую приложением. */
  add(event: SttEvent): void;
  recent(n: number): SttEvent[];
  all(): SttEvent[];
  lastStudentQuestion(): SttEvent | null;
  clear(): void;
}

/** Только в памяти. Порядок — по времени речи: реплики из буфера после обрыва приходят с опозданием. */
export function createTranscriptStore(deps: { now?(): number } = {}): TranscriptStore {
  const now = deps.now ?? (() => Date.now());
  let entries: SttEvent[] = [];

  const prune = () => {
    const oldest = now() - TRANSCRIPT_WINDOW_MS;
    if (entries.length > 0 && entries[0]!.ts < oldest) entries = entries.filter((e) => e.ts >= oldest);
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  };

  return {
    add(event) {
      const existing = entries.findIndex((e) => e.id === event.id);
      if (existing >= 0) entries[existing] = { ...event };
      else {
        let at = entries.length;
        while (at > 0 && entries[at - 1]!.ts > event.ts) at--;
        entries.splice(at, 0, { ...event });
      }
      prune();
    },
    recent(n) {
      prune();
      return n > 0 ? entries.slice(-n).map((e) => ({ ...e })) : [];
    },
    all() {
      prune();
      return entries.map((e) => ({ ...e }));
    },
    lastStudentQuestion() {
      prune();
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]!;
        if (entry.speaker === 'student' && looksLikeQuestion(entry.text)) return { ...entry };
      }
      return null;
    },
    clear() {
      entries = [];
    },
  };
}
