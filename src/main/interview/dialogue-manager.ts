// Менеджер диалога собеседования: из финалов распознавания и переходов VAD складывает реплики.
// Чистый модуль: часы и таймеры — зависимости, Electron не нужен, сценарии проверяются юнитами.

import { randomUUID } from 'node:crypto';
import type { AudioSource } from '../../shared/audio';
import type { InterviewRole, InterviewTimings, InterviewUtterance } from '../../shared/ipc';
import { isIncompleteUtterance, isInterviewQuestion } from '../../shared/question';
import type { SttEvent } from '../../shared/stt';
import type { VoiceEvent } from '../audio/audio-service';

/** Кто говорит. Сейчас — по источнику звука; сюда же встанет диаризация. */
export interface SpeakerResolver {
  role(event: SttEvent): InterviewRole;
}

/** Собеседник — всегда звук созвона (системный звук), «Я» — микрофон (ADR 0004, 0011). */
export const INTERVIEWER_SOURCE: AudioSource = 'student';

/** Голоса внутри одного источника не разделяются: собеседник — весь источник. */
export function sourceSpeakerResolver(interviewerSource: () => AudioSource): SpeakerResolver {
  return { role: (event) => (event.speaker === interviewerSource() ? 'interviewer' : 'candidate') };
}

export interface DialogueDeps {
  now(): number;
  endPauseMs(): number;
  resolver: SpeakerResolver;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Сколько ждать финала после конца речи, мс. */
  finalWaitMs?: number;
}
export interface CompletedUtterance {
  utterance: InterviewUtterance;
  timings: Pick<InterviewTimings, 'endDetectMs' | 'sttMs' | 'classifyMs'>;
}
export interface DialogueManager {
  onFinal(event: SttEvent): void;
  onVoice(e: VoiceEvent): void;
  /** Законченные реплики по времени начала, не больше HISTORY_LIMIT. */
  history(): InterviewUtterance[];
  /** Последний законченный вопрос интервьюера. */
  lastQuestion(): InterviewUtterance | null;
  /** Открытая реплика интервьюера. */
  pending(): InterviewUtterance | null;
  onComplete(cb: (c: CompletedUtterance) => void): () => void;
  onChange(cb: () => void): () => void;
  setRole(id: string, role: InterviewRole): boolean;
  reset(): void;
  dispose(): void;
}

const FINAL_WAIT_MS = 4000;
const HISTORY_LIMIT = 200;
// Неполная фраза интервьюера («расскажите, как вы…») ждёт продолжения дольше обычной паузы.
const INCOMPLETE_MIN_WAIT_MS = 3000;
const INCOMPLETE_PAUSES = 3;

interface Segment { text: string; ts: number; order: number }
interface Utterance {
  id: string;
  role: InterviewRole;
  segments: Map<string, Segment>;
  startedAt: number;
  /** Когда реплика заведена: всё, что VAD сказал раньше, к ней не относится. */
  openedAt: number;
  /** Приход последнего финала по часам main; null — финалов не было. */
  lastFinalAt: number | null;
  endedAt: number | null;
  question: boolean;
}
interface Voice { speaking: boolean; endedAt: number | null }

const textOf = (u: Utterance): string =>
  [...u.segments.values()]
    .sort((a, b) => a.ts - b.ts || a.order - b.order)
    .map((s) => s.text)
    .join(' ');

const ROLES: InterviewRole[] = ['interviewer', 'candidate'];

export function createDialogueManager(deps: DialogueDeps): DialogueManager {
  const finalWaitMs = deps.finalWaitMs ?? FINAL_WAIT_MS;
  const completeListeners = new Set<(c: CompletedUtterance) => void>();
  const changeListeners = new Set<() => void>();
  let history: Utterance[] = [];
  let open: Record<InterviewRole, Utterance | null> = { interviewer: null, candidate: null };
  // Переходы VAD не сбрасываются в reset: это состояние звука, а не разговора.
  const voice: Record<InterviewRole, Voice> = { interviewer: { speaking: false, endedAt: null }, candidate: { speaking: false, endedAt: null } };
  const timers: Record<InterviewRole, unknown> = { interviewer: null, candidate: null };
  let order = 0;
  let disposed = false;

  const view = (u: Utterance): InterviewUtterance => ({
    id: u.id,
    role: u.role,
    text: textOf(u),
    startedAt: u.startedAt,
    endedAt: u.endedAt,
    complete: u.endedAt !== null,
    question: u.question,
  });
  const changed = () => changeListeners.forEach((listener) => listener());
  const classify = (role: InterviewRole, text: string): boolean => role === 'interviewer' && isInterviewQuestion(text) && !isIncompleteUtterance(text);

  const clearTimer = (role: InterviewRole) => {
    if (timers[role] === null) return;
    deps.clearTimer(timers[role]);
    timers[role] = null;
  };
  const schedule = (role: InterviewRole, at: number) => {
    clearTimer(role);
    timers[role] = deps.setTimer(() => {
      timers[role] = null;
      evaluate(role);
    }, Math.max(0, at - deps.now()));
  };

  /** Конец речи по VAD для этой реплики; null — VAD её конца не видел. */
  const vadEnd = (u: Utterance): number | null => {
    const v = voice[u.role];
    return !v.speaking && v.endedAt !== null && v.endedAt >= u.openedAt ? v.endedAt : null;
  };

  const close = (role: InterviewRole) => {
    const u = open[role];
    if (!u) return;
    open[role] = null;
    clearTimer(role);
    const at = deps.now();
    const text = textOf(u);
    const classifyStart = deps.now();
    u.question = classify(role, text);
    const classifyMs = deps.now() - classifyStart;
    u.endedAt = at;
    const end = vadEnd(u);
    history.push(u);
    // Финалы приходят не по порядку: история держится по времени начала.
    history.sort((a, b) => a.startedAt - b.startedAt);
    if (history.length > HISTORY_LIMIT) history = history.slice(history.length - HISTORY_LIMIT);
    const completed: CompletedUtterance = {
      utterance: view(u),
      timings: {
        endDetectMs: end === null ? null : at - end,
        sttMs: end !== null && u.lastFinalAt !== null && u.lastFinalAt >= end ? u.lastFinalAt - end : null,
        classifyMs,
      },
    };
    completeListeners.forEach((listener) => listener(completed));
    changed();
  };

  const discard = (role: InterviewRole) => {
    open[role] = null;
    clearTimer(role);
    changed();
  };

  /** Решение о конце реплики: на каждом событии и таймере, пауза — из настройки каждый раз. */
  const evaluate = (role: InterviewRole) => {
    const u = open[role];
    if (!u || voice[role].speaking) {
      clearTimer(role);
      return;
    }
    const pause = deps.endPauseMs();
    // VAD конца не видел (финал без событий голоса) — отсчёт от появления реплики.
    const end = vadEnd(u) ?? u.openedAt;
    const text = textOf(u);
    const finalAfterEnd = u.lastFinalAt !== null && u.lastFinalAt >= end;
    let closeAt = finalAfterEnd ? end + pause : end + Math.max(pause, finalWaitMs);
    if (text !== '' && role === 'interviewer' && isIncompleteUtterance(text)) closeAt = Math.max(closeAt, end + Math.max(pause * INCOMPLETE_PAUSES, INCOMPLETE_MIN_WAIT_MS));
    if (deps.now() < closeAt) return schedule(role, closeAt);
    // Речь была, а слов не распознано: закрывать нечего.
    if (text === '') discard(role);
    else close(role);
  };

  const openFor = (role: InterviewRole, startedAt: number): Utterance => {
    const existing = open[role];
    if (existing) return existing;
    const u: Utterance = { id: randomUUID(), role, segments: new Map(), startedAt, openedAt: Math.min(startedAt, deps.now()), lastFinalAt: null, endedAt: null, question: false };
    open[role] = u;
    return u;
  };

  const roleOfSource = (source: AudioSource, ts: number): InterviewRole => deps.resolver.role({ id: '', speaker: source, text: '', ts });

  return {
    onFinal: (event) => {
      if (disposed) return;
      const text = event.text.trim();
      if (text === '') return;
      // Повтор id у законченной реплики (дозапись после обрыва) правит её текст на месте.
      const closed = history.find((u) => u.segments.has(event.id));
      if (closed) {
        closed.segments.set(event.id, { ...closed.segments.get(event.id)!, text });
        closed.question = classify(closed.role, textOf(closed));
        changed();
        return;
      }
      const role = deps.resolver.role(event);
      const u = openFor(role, event.ts);
      const prior = u.segments.get(event.id);
      u.segments.set(event.id, { text, ts: event.ts, order: prior?.order ?? order++ });
      u.startedAt = Math.min(u.startedAt, event.ts);
      u.lastFinalAt = deps.now();
      changed();
      evaluate(role);
    },
    onVoice: (e) => {
      if (disposed) return;
      const role = roleOfSource(e.source, e.ts);
      const v = voice[role];
      if (v.speaking === e.speaking) return;
      v.speaking = e.speaking;
      if (!e.speaking) {
        v.endedAt = e.ts;
        evaluate(role);
        return;
      }
      clearTimer(role);
      // Перебивание: заговорила другая сторона — её собеседник закончил тем, что уже распознано.
      for (const other of ROLES) if (other !== role && open[other] && textOf(open[other]) !== '') close(other);
      if (!open[role]) {
        openFor(role, e.ts);
        changed();
      }
    },
    history: () => history.map(view),
    lastQuestion: () => {
      for (let i = history.length - 1; i >= 0; i--) if (history[i]!.question) return view(history[i]!);
      return null;
    },
    pending: () => (open.interviewer ? view(open.interviewer) : null),
    onComplete: (cb) => {
      completeListeners.add(cb);
      return () => {
        completeListeners.delete(cb);
      };
    },
    onChange: (cb) => {
      changeListeners.add(cb);
      return () => {
        changeListeners.delete(cb);
      };
    },
    setRole: (id, role) => {
      const u = history.find((item) => item.id === id);
      if (!u) return false;
      u.role = role;
      u.question = classify(role, textOf(u));
      changed();
      return true;
    },
    reset: () => {
      ROLES.forEach(clearTimer);
      history = [];
      open = { interviewer: null, candidate: null };
      changed();
    },
    dispose: () => {
      ROLES.forEach(clearTimer);
      history = [];
      open = { interviewer: null, candidate: null };
      disposed = true;
      completeListeners.clear();
      changeListeners.clear();
    },
  };
}
