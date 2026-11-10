import { AUTO_HINT_COOLDOWN_MS, AUTO_HINT_SESSION_LIMIT } from '../../shared/session';
import type { SttEvent } from '../../shared/stt';
import { looksLikeQuestion, normalizeQuestion } from '../../shared/question';

export { AUTO_HINT_COOLDOWN_MS, AUTO_HINT_SESSION_LIMIT };

// Реплика из буфера после обрыва связи: вопрос уже прозвучал давно, отвечать на него поздно.
const MAX_AGE_MS = 60_000;
const MIN_WORDS = 2;

export interface AutoHintDeps {
  enabled(): boolean;
  sessionActive(): boolean;
  now(): number;
  /** null — запрос не ушёл (занято или нет ключа). */
  request(question: string): string | null;
}

export interface AutoHint {
  onFinal(event: SttEvent): void;
  limitReached(): boolean;
  reset(): void;
}

/**
 * Только реакция на новую реплику, без таймеров и очереди: сама по себе автоподсказка не сработает
 * ни разу, поэтому зациклиться ей нечем. Пропущенный в паузе вопрос пропадает, а не копится.
 */
export function createAutoHint(deps: AutoHintDeps): AutoHint {
  let seenIds = new Set<string>();
  let seenTexts = new Set<string>();
  let lastFiredAt = Number.NEGATIVE_INFINITY;
  let fired = 0;

  return {
    onFinal(event) {
      if (!deps.enabled() || !deps.sessionActive() || event.speaker !== 'student') return;
      if (seenIds.has(event.id)) return;
      const text = event.text.trim();
      if (!looksLikeQuestion(text)) return;
      const normalized = normalizeQuestion(text);
      if (normalized.split(' ').length < MIN_WORDS || seenTexts.has(normalized)) return;
      const now = deps.now();
      if (now - event.ts > MAX_AGE_MS || now - lastFiredAt < AUTO_HINT_COOLDOWN_MS || fired >= AUTO_HINT_SESSION_LIMIT) return;
      if (deps.request(text) === null) return;
      seenIds.add(event.id);
      seenTexts.add(normalized);
      lastFiredAt = now;
      fired++;
    },
    limitReached: () => fired >= AUTO_HINT_SESSION_LIMIT,
    reset() {
      seenIds = new Set();
      seenTexts = new Set();
      lastFiredAt = Number.NEGATIVE_INFINITY;
      fired = 0;
    },
  };
}
