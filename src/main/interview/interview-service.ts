// Генерация ответа собеседования. Отдельно от hint-service: режим урока не меняется ни строкой.
// Один активный запрос; новый отменяет старый, куски отменённого отбрасываются по answerId.

import { AUTO_ANSWER_MAX_AGE_MS, AUTO_ANSWER_SESSION_LIMIT, longerLength, MIN_QUESTION_WORDS, shorterLength, type AppMode, type InterviewSettings } from '../../shared/interview';
import { checkReply } from '../../shared/interview-quality';
import type { HintErrorCode, InterviewAnswer, InterviewChunk, InterviewGenerateRequest, InterviewGenerateResult, InterviewOrigin, InterviewPhase, InterviewRole, InterviewState, InterviewTimings, InterviewUtterance } from '../../shared/ipc';
import type { AnswerLength } from '../../shared/llm';
import { isIncompleteUtterance, normalizeQuestion } from '../../shared/question';
import { LlmError, type LlmProvider, type LlmRequest, type LlmUsage } from '../hints/llm-provider';
import { journal } from '../journal';
import type { CompletedUtterance, DialogueManager } from './dialogue-manager';
import { buildInterviewRequest } from './interview-context';

export interface InterviewDeps {
  provider: LlmProvider;
  getApiKey(): string | null;
  now(): number;
  settings(): { mode: AppMode; interview: InterviewSettings; model: string };
  notesExcerpt(): string | null;
  /** Закрыто ли предупреждение о передаче данных: до этого в Anthropic ничего не уходит. */
  warningSeen(): boolean;
  /** Снимок основного монитора; бросает при отказе или сбое. */
  capture?(): Promise<{ jpegBase64: string }>;
  /** Идёт прослушивание: без него автоответа нет. */
  listening(): boolean;
  dialogue: DialogueManager;
  onUsage?(model: string, usage: LlmUsage): void;
  writeClipboard(text: string): void;
  events: { state(s: InterviewState): void; chunk(c: InterviewChunk): void };
}

export interface InterviewService {
  state(): InterviewState;
  generate(req: InterviewGenerateRequest): InterviewGenerateResult;
  cancel(): void;
  /** false — копировать нечего. */
  copy(): boolean;
  /** Ручной выбор говорящего: через менеджер диалога, он же пересчитывает последний вопрос. */
  setRole(id: string, role: InterviewRole): boolean;
  reset(): void;
  dispose(): void;
}

const STATE_HISTORY = 50;
const TIMINGS_KEPT = 50;

type DialogueTimings = Pick<InterviewTimings, 'endDetectMs' | 'sttMs' | 'classifyMs'>;
const NO_DIALOGUE_TIMINGS: DialogueTimings = { endDetectMs: null, sttMs: null, classifyMs: null };

/** Всё, что нужно, чтобы перегенерировать тот же ответ: «Короче/Подробнее» берут ту же историю, а не новую. */
interface Plan {
  question: string;
  questionId: string | null;
  /** Реплики, из которых сложен вопрос: прерванный вопрос и его продолжение. */
  parts: string[];
  timings: DialogueTimings;
  history: InterviewUtterance[];
  earlier: { question: string; text: string }[];
  length: AnswerLength;
  origin: InterviewOrigin;
}

const words = (text: string) => text.split(/\s+/).filter((w) => /[\p{L}\d]/u.test(w)).length;

export function createInterviewService(deps: InterviewDeps): InterviewService {
  const { dialogue } = deps;
  let answer: InterviewAnswer | null = null;
  let active: { answerId: string; controller: AbortController; origin: InterviewOrigin } | null = null;
  let lastPlan: Plan | null = null;
  let earlier: { question: string; text: string }[] = [];
  let nextId = 1;
  // Защита автоответа от повторов: id реплики и нормализованный текст.
  let seenIds = new Set<string>();
  let seenTexts = new Set<string>();
  let autoFired = 0;
  const timings = new Map<string, DialogueTimings>();
  // Автоответ, прерванный продолжением речи интервьюера: после конца продолжения отвечаем на «вопрос + продолжение».
  let interrupted: { question: string; ids: string[] } | null = null;

  const phase = (): InterviewPhase => {
    if (active) return 'generating';
    if (dialogue.pending()) return 'listening';
    if (answer?.status === 'error') return 'error';
    if (answer?.status === 'done') return answer.insufficient ? 'insufficient' : 'ready';
    return 'waiting';
  };

  const state = (): InterviewState => ({
    phase: phase(),
    question: dialogue.lastQuestion(),
    pending: dialogue.pending(),
    answer: answer ? { ...answer, unsupportedNumbers: [...answer.unsupportedNumbers], timings: { ...answer.timings } } : null,
    autoLimitReached: autoFired >= AUTO_ANSWER_SESSION_LIMIT,
    history: dialogue.history().slice(-STATE_HISTORY),
  });
  const emit = () => deps.events.state(state());

  /** Отмена без события: следом всё равно идёт новое состояние. */
  const abortActive = () => {
    if (!active) return;
    active.controller.abort();
    if (answer?.answerId === active.answerId && answer.status === 'streaming') answer.status = 'cancelled';
    active = null;
  };

  const fail = (target: InterviewAnswer, code: HintErrorCode) => {
    target.status = 'error';
    target.error = code;
    // Только код: вопрос, ответ и профиль в журнал не идут.
    journal.warn('interview', code);
  };

  const sourcesOf = (plan: Plan, s: InterviewSettings, notes: string | null): string =>
    [s.context, notes ?? '', ...plan.history.map((u) => u.text), ...plan.earlier.flatMap((a) => [a.question, a.text])].join('\n');

  async function run(plan: Plan, first: InterviewAnswer, wantScreen: boolean, controller: AbortController, startedAt: number): Promise<void> {
    const { signal } = controller;
    let current = first;
    try {
      const apiKey = deps.getApiKey();
      if (!apiKey) throw new LlmError('no-key');
      // Снимок живёт только в этой функции: в истории его нет, в чужой запрос ему не попасть.
      let imageJpegBase64: string | undefined;
      if (wantScreen && deps.capture) {
        try {
          imageJpegBase64 = (await deps.capture()).jpegBase64;
          current.withScreen = true;
        } catch {
          // Сбой снимка не мешает ответу: он идёт без картинки, withScreen остаётся ложью.
        }
        if (signal.aborted) return;
      }
      const s = deps.settings();
      let notes: string | null;
      try {
        notes = s.interview.useNotes ? deps.notesExcerpt() : null;
      } catch {
        throw new LlmError('context-failed');
      }
      const input = { apiKey, model: s.model, settings: s.interview, notesExcerpt: notes, history: plan.history, earlierAnswers: plan.earlier, question: plan.question, length: plan.length, ...(imageJpegBase64 ? { imageJpegBase64 } : {}) };
      const onUsage = (usage: LlmUsage) => deps.onUsage?.(s.model, usage);
      const attempt = async (target: InterviewAnswer, request: LlmRequest, maxTokens: number) =>
        deps.provider.stream(
          { ...request, maxTokens },
          signal,
          (text) => {
            if (signal.aborted || active?.answerId !== target.answerId) return;
            if (target.timings.firstTokenMs === null) target.timings.firstTokenMs = deps.now() - startedAt;
            target.text += text;
            deps.events.chunk({ answerId: target.answerId, text });
          },
          onUsage,
        );
      /** Повтор под новым id: окно начинает текст заново, куски прежней попытки к нему не прилипнут. */
      const renew = () => {
        const retry: InterviewAnswer = { ...current, answerId: `a${nextId++}`, text: '', timings: { ...current.timings, firstTokenMs: null } };
        answer = retry;
        if (active) active.answerId = retry.answerId;
        current = retry;
        emit();
      };
      /** null — запрос отменён. */
      const complete = async (request: LlmRequest): Promise<boolean | null> => {
        let { truncated } = await attempt(current, request, request.maxTokens);
        if (signal.aborted) return null;
        if (truncated) {
          // Обрезок не выдаётся за ответ: один повтор с удвоенным лимитом.
          renew();
          ({ truncated } = await attempt(current, request, request.maxTokens * 2));
          if (signal.aborted) return null;
        }
        return truncated;
      };
      let truncated = await complete(buildInterviewRequest(input));
      if (truncated === null) return;
      const sources = sourcesOf(plan, s.interview, notes);
      let check = checkReply(current.text, plan.question, s.interview.candidate, sources);
      if (check.meta && !check.insufficient) {
        // Комментарий вместо реплики: один повтор с напоминанием, как при обрезке. Второй комментарий остаётся с пометкой.
        renew();
        truncated = await complete(buildInterviewRequest({ ...input, metaRetry: true }));
        if (truncated === null) return;
        check = checkReply(current.text, plan.question, s.interview.candidate, sources);
      }
      if (check.text === '' && !check.insufficient) throw new LlmError('empty-response');
      Object.assign(current, { text: check.text, insufficient: check.insufficient, meta: check.meta, missingCompany: check.missingCompany, unsupportedNumbers: check.unsupportedNumbers, truncated, status: 'done' as const });
      current.timings.totalMs = deps.now() - startedAt;
      // Комментарий — не реплика кандидата: в следующие запросы как прежний ответ он не идёт.
      if (check.text !== '' && !check.meta) earlier.push({ question: plan.question, text: check.text });
    } catch (error) {
      if (signal.aborted) return;
      fail(current, error instanceof LlmError ? error.code : 'server');
      current.timings.totalMs = deps.now() - startedAt;
    }
    if (active?.controller === controller) active = null;
    emit();
  }

  const start = (plan: Plan, wantScreen: boolean): string => {
    abortActive();
    const startedAt = deps.now();
    const next: InterviewAnswer = {
      answerId: `a${nextId++}`,
      questionId: plan.questionId,
      question: plan.question,
      length: plan.length,
      origin: plan.origin,
      text: '',
      status: 'streaming',
      insufficient: false,
      meta: false,
      missingCompany: null,
      unsupportedNumbers: [],
      truncated: false,
      withScreen: false,
      timings: { ...plan.timings, firstTokenMs: null, totalMs: null },
    };
    answer = next;
    lastPlan = plan;
    const controller = new AbortController();
    active = { answerId: next.answerId, controller, origin: plan.origin };
    emit();
    void run(plan, next, wantScreen, controller, startedAt);
    return next.answerId;
  };

  /** История — без самого вопроса: он идёт отдельным тегом. `alsoIn` — реплики, уже вошедшие в вопрос (прерванный вопрос перед продолжением). */
  const planFor = (question: string, utterance: InterviewUtterance | null, length: AnswerLength, origin: InterviewOrigin, alsoIn: string[] = []): Plan => ({
    question,
    questionId: utterance?.id ?? null,
    parts: [...alsoIn, ...(utterance ? [utterance.id] : [])],
    timings: (utterance && timings.get(utterance.id)) ?? NO_DIALOGUE_TIMINGS,
    history: dialogue.history().filter((u) => u.id !== utterance?.id && !alsoIn.includes(u.id)),
    earlier: [...earlier],
    length,
    origin,
  });

  const onComplete = ({ utterance, timings: measured }: CompletedUtterance) => {
    timings.set(utterance.id, measured);
    if (timings.size > TIMINGS_KEPT) timings.delete(timings.keys().next().value as string);
    // Ответил кандидат — прерванный вопрос уже не продолжится.
    if (utterance.role !== 'interviewer') {
      interrupted = null;
      return;
    }
    const s = deps.settings();
    if (s.mode !== 'interview' || !s.interview.autoAnswer || !deps.listening() || !deps.warningSeen()) return;
    // Продолжение само законченный вопрос — отвечаем на него (несколько вопросов подряд — ответ на последний); иначе дописываем к прерванному.
    const resumed = interrupted && !utterance.question ? interrupted : null;
    interrupted = null;
    const question = resumed ? `${resumed.question} ${utterance.text}` : utterance.text;
    if (resumed && isIncompleteUtterance(question)) {
      interrupted = { question, ids: [...resumed.ids, utterance.id] };
      return;
    }
    if (!resumed && !utterance.question) return;
    if (words(question) < MIN_QUESTION_WORDS) return;
    // Возраст — от конца реплики: долгий вопрос HR не устаревает, пока он ещё звучит.
    if (deps.now() - (utterance.endedAt ?? utterance.startedAt) > AUTO_ANSWER_MAX_AGE_MS) return;
    const key = normalizeQuestion(question);
    if (seenIds.has(utterance.id) || seenTexts.has(key) || autoFired >= AUTO_ANSWER_SESSION_LIMIT) return;
    seenIds.add(utterance.id);
    seenTexts.add(key);
    const plan = planFor(question, utterance, s.interview.length, 'auto', resumed?.ids);
    // Без ключа запрос сразу кончается ошибкой «нет ключа» в панели и в предел не идёт; сам он не повторяется.
    if (deps.getApiKey()) autoFired++;
    start(plan, false);
  };

  const onChange = () => {
    // Интервьюер продолжил говорить: автоответ на прежнюю реплику устарел. Ручной запрос остаётся — его просили.
    // Отмена — только по распознанному тексту: шум и «угу» без финала менеджер выбросит, а ответ пропал бы.
    const pending = dialogue.pending();
    if (active?.origin === 'auto' && pending && pending.text.trim() !== '' && lastPlan) {
      interrupted = { question: lastPlan.question, ids: lastPlan.parts };
      abortActive();
    }
    emit();
  };

  /** Ручной ответ при пустом поле: новая реплика интервьюера (открытая с текстом или законченная после вопроса) важнее прошлого вопроса. */
  const manualTarget = (): { utterance: InterviewUtterance; question: string; alsoIn: string[] } | null => {
    const pending = dialogue.pending();
    const history = dialogue.history();
    let newest: InterviewUtterance | null = null;
    for (let i = history.length - 1; i >= 0 && !newest; i--) if (history[i]!.role === 'interviewer') newest = history[i]!;
    const asked = dialogue.lastQuestion();
    const fresh = pending && pending.text.trim() !== '' ? pending : newest && newest.id !== asked?.id ? newest : null;
    if (!fresh) return asked ? { utterance: asked, question: asked.text.trim(), alsoIn: [] } : null;
    // Новая реплика продолжает прерванный автоответ — вопрос целиком, как сделал бы автоответ.
    const resumed = interrupted && !fresh.question ? interrupted : null;
    return { utterance: fresh, question: resumed ? `${resumed.question} ${fresh.text.trim()}` : fresh.text.trim(), alsoIn: resumed?.ids ?? [] };
  };

  const offs = [dialogue.onComplete(onComplete), dialogue.onChange(onChange)];

  return {
    state,
    generate(req) {
      const s = deps.settings();
      if (s.mode !== 'interview') return { refused: 'mode' };
      if (!deps.warningSeen()) return { refused: 'welcome' };
      let plan: Plan;
      if (req.variant) {
        if (!lastPlan) return { refused: 'no-question' };
        const length = req.variant === 'retry' ? lastPlan.length : req.variant === 'shorter' ? shorterLength(lastPlan.length) : longerLength(lastPlan.length);
        if (length === null) return { refused: 'edge' };
        plan = { ...lastPlan, length, origin: req.variant };
      } else {
        const typed = req.question?.trim() ?? '';
        if (typed !== '') {
          // «Ответить на эту» присылает текст реплики: по нему находятся её id и замеры.
          plan = planFor(typed, dialogue.history().find((u) => u.text.trim() === typed) ?? null, s.interview.length, 'manual');
        } else {
          const target = manualTarget();
          if (!target || target.question === '') return { refused: 'no-question' };
          plan = planFor(target.question, target.utterance, s.interview.length, 'manual', target.alsoIn);
          if (deps.getApiKey()) {
            // Ответ на открытую реплику уже дан: когда она закончится, автоответ его не подменит.
            if (!target.utterance.complete) seenIds.add(target.utterance.id);
            if (target.alsoIn.length > 0) interrupted = null;
          }
        }
      }
      if (!deps.getApiKey()) return { refused: 'no-key' };
      return { answerId: start(plan, s.interview.withScreen) };
    },
    cancel() {
      if (!active) return;
      abortActive();
      emit();
    },
    copy() {
      // Комментарий модели — не реплика: в буфер его не кладём.
      if (!answer || answer.text.trim() === '' || answer.meta) return false;
      deps.writeClipboard(answer.text);
      return true;
    },
    setRole: (id, role) => dialogue.setRole(id, role),
    reset() {
      abortActive();
      answer = null;
      lastPlan = null;
      earlier = [];
      seenIds = new Set();
      seenTexts = new Set();
      interrupted = null;
      autoFired = 0;
      timings.clear();
      dialogue.reset();
      emit();
    },
    dispose() {
      abortActive();
      offs.forEach((off) => off());
    },
  };
}
