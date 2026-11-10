import { META_PATTERNS } from '../shared/interview-quality';
import { END_PAUSE_DEFAULT_MS, END_PAUSE_MAX_MS, END_PAUSE_MIN_MS, MAX_WORK_ENTRIES, longerLength, shorterLength, type WorkEntry } from '../shared/interview';
import type { InterviewAnswer, InterviewChunk, InterviewGenerateResult, InterviewPhase, InterviewState, InterviewTimings } from '../shared/ipc';
import { strings } from './strings';

// Чистая логика панели собеседования: компоненты в vitest не тестируются, поэтому всё решаемое — здесь.

/** Только замеренное: незамеренное — прочерк, а не ноль. */
export function formatLatency(ms: number | null): string {
  const t = strings.interview.timings;
  if (ms === null) return t.none;
  return ms < 1000 ? t.ms(Math.round(ms)) : t.seconds((ms / 1000).toFixed(1));
}

const TIMING_KEYS = [
  ['endDetectMs', 'endDetect'],
  ['sttMs', 'stt'],
  ['classifyMs', 'classify'],
  ['firstTokenMs', 'firstToken'],
  ['totalMs', 'total'],
] as const;

export function timingRows(timings: InterviewTimings): { key: keyof InterviewTimings; label: string; value: string }[] {
  return TIMING_KEYS.map(([key, label]) => ({ key, label: strings.interview.timings[label], value: formatLatency(timings[key]) }));
}

export function phaseText(phase: InterviewPhase): string {
  return strings.interview.phases[phase];
}

type Refused = Extract<InterviewGenerateResult, { refused: string }>['refused'];

export function refusedText(refused: Refused): string {
  return strings.interview.refused[refused];
}

export interface LengthControls {
  shorter: boolean;
  longer: boolean;
  retry: boolean;
}

/** Доступность кнопок: нужен законченный ответ, на краях длины «Короче»/«Подробнее» гаснут. */
export function lengthControls(answer: InterviewAnswer | null): LengthControls {
  if (!answer || answer.status === 'streaming') return { shorter: false, longer: false, retry: false };
  return { shorter: shorterLength(answer.length) !== null, longer: longerLength(answer.length) !== null, retry: true };
}

/** Состояние из main не несёт текста в потоке: накопленное чанками не должно стираться. */
export function mergeInterviewState(prev: InterviewState | null, next: InterviewState): InterviewState {
  const keep = prev?.answer;
  if (next.answer && keep && next.answer.status === 'streaming' && next.answer.answerId === keep.answerId && next.answer.text.length < keep.text.length) {
    return { ...next, answer: { ...next.answer, text: keep.text } };
  }
  return next;
}

export function applyInterviewChunk(state: InterviewState | null, chunk: InterviewChunk): InterviewState | null {
  if (!state?.answer || state.answer.answerId !== chunk.answerId) return state;
  return { ...state, answer: { ...state.answer, text: state.answer.text + chunk.text } };
}

// Как в checkReply: маркер и открывающая кавычка не мешают узнать комментарий по первым словам.
const STREAM_MARKER = /\[\s*мало\s+данных\s*\]/giu;
const META_WINDOW = 200;
const looksMeta = (text: string) => {
  const head = text.replace(STREAM_MARKER, ' ').replace(/^[\s«"“„':—–-]+/u, '').slice(0, META_WINDOW);
  return META_PATTERNS.some((p) => p.test(head));
};

export interface ShownReply {
  text: string;
  /** Нехватка данных без реплики — не пустое место, а понятная пометка. */
  noData: boolean;
  /** Поток начался с комментария: текст скрыт, видна фаза «Пишу ответ» — main сам переспросит модель. */
  writing: boolean;
  /** Итог — комментарий и после повтора: текст скрыт до «Показать всё равно». */
  metaHidden: boolean;
}

export function shownReply(answer: InterviewAnswer | null, revealed = false): ShownReply {
  const none: ShownReply = { text: '', noData: false, writing: false, metaHidden: false };
  if (!answer) return none;
  if (answer.status === 'streaming') return looksMeta(answer.text) ? { ...none, writing: true } : { ...none, text: answer.text };
  // Комментарий с маркером нехватки main не повторяет — его и не прячем, пометки скажут остальное.
  if (answer.meta && !answer.insufficient && !revealed) return { ...none, metaHidden: true };
  return { ...none, text: answer.text, noData: answer.insufficient && answer.text.trim() === '' };
}

/** Что показать в превью полоски: начало реплики или название фазы. */
export function stripPreview(state: InterviewState | null): string {
  if (!state) return phaseText('waiting');
  if (state.phase === 'listening' && state.pending?.text) return `${phaseText('listening')}: ${state.pending.text}`;
  const reply = shownReply(state.answer);
  if (reply.noData) return strings.interview.noData;
  if (reply.metaHidden) return strings.interview.metaHidden;
  if (reply.writing) return phaseText('generating');
  if (reply.text && (state.phase === 'ready' || state.phase === 'generating' || state.phase === 'insufficient')) return reply.text;
  return phaseText(state.phase);
}

export function clampPauseMs(raw: number): number {
  if (!Number.isFinite(raw)) return END_PAUSE_DEFAULT_MS;
  return Math.min(END_PAUSE_MAX_MS, Math.max(END_PAUSE_MIN_MS, Math.round(raw)));
}

const emptyWork = (): WorkEntry => ({ company: '', role: '', period: '', duties: '', results: '' });

export function addWork(list: WorkEntry[]): WorkEntry[] {
  return list.length >= MAX_WORK_ENTRIES ? list : [...list, emptyWork()];
}

export function removeWork(list: WorkEntry[], index: number): WorkEntry[] {
  return list.filter((_, i) => i !== index);
}

export function updateWork(list: WorkEntry[], index: number, field: keyof WorkEntry, value: string): WorkEntry[] {
  return list.map((entry, i) => (i === index ? { ...entry, [field]: value } : entry));
}
