// Ответ сеанса: готовая фраза от первого лица и опоры. Только по нажатию — сама программа не отвечает (R04, ADR 0011).
// Один активный запрос; новый отменяет старый, куски отменённого отбрасываются по answerId.

import { longerLength, parseAnswer, shorterLength, type InterviewSettings } from '../../shared/interview';
import { checkReply } from '../../shared/interview-quality';
import type { HintErrorCode, InterviewAnswer, ScreenSkipReason, InterviewChunk, InterviewGenerateRequest, InterviewGenerateResult, InterviewOrigin, InterviewPhase, InterviewState, InterviewTimings, InterviewUtterance } from '../../shared/ipc';
import type { AnswerLength } from '../../shared/llm';
import { LlmError, type LlmRequest, type LlmUsage } from '../hints/llm-provider';
import type { AnswerRouter } from '../answer-router';
import { ScreenError } from '../screen-service';
import { journal } from '../journal';
import type { CompletedUtterance, DialogueManager } from './dialogue-manager';
import { buildInterviewRequest, ROLE_LABEL } from './interview-context';

export interface InterviewDeps {
  /** Источник ответа: провайдер, учётка и модель выбираются перед каждым запросом. */
  router: AnswerRouter;
  /** Часы в эпохе Date.now: замеры задержек и время ответа для экспорта. */
  now(): number;
  /** instructions — «Как отвечать» пользователя; пусто — только встроенный промпт. withScreen — снимок к ответу по нажатию. */
  settings(): { interview: InterviewSettings; withScreen: boolean; instructions: string };
  notesExcerpt(): string | null;
  /** Закрыто ли предупреждение о передаче данных: до этого наружу ничего не уходит. */
  warningSeen(): boolean;
  /** Снимок основного монитора; бросает при отказе или сбое. */
  capture?(): Promise<{ jpegBase64: string }>;
  dialogue: DialogueManager;
  onUsage?(model: string, usage: LlmUsage): void;
  writeClipboard(text: string): void;
  events: { state(s: InterviewState): void; chunk(c: InterviewChunk): void };
}

export interface InterviewService {
  state(): InterviewState;
  generate(req: InterviewGenerateRequest): InterviewGenerateResult;
  cancel(): void;
  /** Фраза без опор — то, что говорят вслух. false — копировать нечего. */
  copy(): boolean;
  reset(): void;
  dispose(): void;
}

const STATE_HISTORY = 50;
const TIMINGS_KEPT = 50;

type DialogueTimings = Pick<InterviewTimings, 'endDetectMs' | 'sttMs' | 'classifyMs'>;
const NO_DIALOGUE_TIMINGS: DialogueTimings = { endDetectMs: null, sttMs: null, classifyMs: null };

/** Всё, что нужно, чтобы перегенерировать тот же ответ: «Короче/Подробнее» берут тот же разговор, а не новый. */
interface Plan {
  question: string;
  questionId: string | null;
  timings: DialogueTimings;
  history: InterviewUtterance[];
  earlier: { question: string; text: string }[];
  length: AnswerLength;
  origin: InterviewOrigin;
}

export function createInterviewService(deps: InterviewDeps): InterviewService {
  const { dialogue } = deps;
  let answer: InterviewAnswer | null = null;
  let active: { answerId: string; controller: AbortController } | null = null;
  let lastPlan: Plan | null = null;
  let earlier: { question: string; text: string }[] = [];
  let nextId = 1;
  const timings = new Map<string, DialogueTimings>();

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
    // Только код: вопрос, ответ и конспект в журнал не идут.
    journal.warn('interview', code);
  };

  /** Всё, что видела модель: числа в ответе сверяются с этим. */
  const sourcesOf = (plan: Plan, notes: string | null): string =>
    [notes ?? '', ...plan.history.map((u) => `${ROLE_LABEL[u.role]}: ${u.text}`), ...plan.earlier.flatMap((a) => [a.question, a.text])].join('\n');

  async function run(plan: Plan, first: InterviewAnswer, wantScreen: boolean, controller: AbortController, startedAt: number): Promise<void> {
    const { signal } = controller;
    let current = first;
    try {
      // Источник выбирается до снимка: без учётки экран не снимается и запрос не уходит.
      const { provider, cred, model, source } = await deps.router.resolve(signal);
      if (signal.aborted) return;
      // Снимок живёт только в этой функции: в истории его нет, в чужой запрос ему не попасть.
      let imageJpegBase64: string | undefined;
      const skipScreen = (reason: ScreenSkipReason) => {
        current.withScreen = false;
        current.screenSkipped = reason;
        journal.warn('screen', reason);
      };
      if (wantScreen && deps.capture) {
        try {
          imageJpegBase64 = (await deps.capture()).jpegBase64;
          current.withScreen = true;
        } catch (error) {
          // Сбой снимка не мешает ответу: он идёт без картинки, а под ответом пометка (R12.8).
          skipScreen(error instanceof ScreenError ? error.code : 'screen-failed');
        }
        if (signal.aborted) return;
      }
      const s = deps.settings();
      let notes: string | null;
      try {
        notes = deps.notesExcerpt();
      } catch {
        throw new LlmError('context-failed');
      }
      const input = { model, instructions: s.instructions, notesExcerpt: notes, history: plan.history, earlierAnswers: plan.earlier, question: plan.question, length: plan.length, ...(imageJpegBase64 ? { imageJpegBase64 } : {}) };
      // Подписка платится лимитом, а не деньгами: стоимость по ней не считается.
      const onUsage = source === 'chatgpt' ? undefined : (usage: LlmUsage) => deps.onUsage?.(model, usage);
      const stream = (target: InterviewAnswer, request: LlmRequest, maxTokens: number) =>
        provider.stream(
          { ...request, maxTokens },
          cred,
          signal,
          (text) => {
            if (signal.aborted || active?.answerId !== target.answerId) return;
            if (target.timings.firstTokenMs === null) target.timings.firstTokenMs = deps.now() - startedAt;
            target.text += text;
            deps.events.chunk({ answerId: target.answerId, text });
          },
          onUsage,
        );
      /** Модель не приняла картинку: тот же запрос без неё, ответ помечен «без снимка». */
      const attempt = async (target: InterviewAnswer, request: LlmRequest, maxTokens: number) => {
        const result = await stream(target, request, maxTokens);
        if (!result.imageRejected) return result;
        if (!request.messages.some((m) => m.imageJpegBase64 !== undefined)) throw new LlmError('bad-request');
        imageJpegBase64 = undefined;
        input.imageJpegBase64 = undefined;
        skipScreen('image-rejected');
        const plain = { ...request, messages: request.messages.map(({ imageJpegBase64: _drop, ...m }) => m) };
        const retry = await stream(target, plain, maxTokens);
        if (retry.imageRejected) throw new LlmError('bad-request');
        return retry;
      };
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
      const sources = sourcesOf(plan, notes);
      let check = checkReply(current.text, plan.question, sources);
      if (check.meta && !check.insufficient) {
        // Комментарий вместо фразы: один повтор с напоминанием, как при обрезке. Второй комментарий остаётся с пометкой.
        renew();
        truncated = await complete(buildInterviewRequest({ ...input, metaRetry: true }));
        if (truncated === null) return;
        check = checkReply(current.text, plan.question, sources);
      }
      if (check.text === '' && !check.insufficient) throw new LlmError('empty-response');
      Object.assign(current, { text: check.text, insufficient: check.insufficient, meta: check.meta, unsupportedNumbers: check.unsupportedNumbers, truncated, status: 'done' as const });
      current.timings.totalMs = deps.now() - startedAt;
      // Комментарий — не фраза человека: в следующие запросы как прежний ответ он не идёт. Опоры не говорились вслух.
      const { phrase } = parseAnswer(check.text);
      if (phrase !== '' && !check.meta) earlier.push({ question: plan.question, text: phrase });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof LlmError ? error.code : 'server';
      // 401 по подписке: токен сбрасывается, следующий запрос его обновит.
      if (code === 'signed-out') deps.router.onAuthFailure('chatgpt');
      fail(current, code);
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
      unsupportedNumbers: [],
      truncated: false,
      withScreen: false,
      timings: { ...plan.timings, firstTokenMs: null, totalMs: null },
      startedAt,
    };
    answer = next;
    lastPlan = plan;
    const controller = new AbortController();
    active = { answerId: next.answerId, controller };
    emit();
    void run(plan, next, wantScreen, controller, startedAt);
    return next.answerId;
  };

  /** Разговор — без самого вопроса: он идёт отдельным тегом. */
  const planFor = (question: string, utterance: InterviewUtterance | null, length: AnswerLength): Plan => ({
    question,
    questionId: utterance?.id ?? null,
    timings: (utterance && timings.get(utterance.id)) ?? NO_DIALOGUE_TIMINGS,
    history: dialogue.history().filter((u) => u.id !== utterance?.id),
    earlier: [...earlier],
    length,
    origin: 'manual',
  });

  // Законченная реплика только запоминает замеры: ответ на неё будет, когда нажмут.
  const onComplete = ({ utterance, timings: measured }: CompletedUtterance) => {
    timings.set(utterance.id, measured);
    if (timings.size > TIMINGS_KEPT) timings.delete(timings.keys().next().value as string);
  };

  /**
   * Цель ответа при пустом поле (R04.1): последняя реплика собеседника. Новая — открытая с текстом или законченная
   * после последнего вопроса — важнее прошлого вопроса; иначе последний вопрос; вопросов не было — его последняя реплика.
   */
  const manualTarget = (): InterviewUtterance | null => {
    const pending = dialogue.pending();
    const history = dialogue.history();
    let newest: InterviewUtterance | null = null;
    for (let i = history.length - 1; i >= 0 && !newest; i--) if (history[i]!.role === 'interviewer' && history[i]!.text.trim() !== '') newest = history[i]!;
    const asked = dialogue.lastQuestion();
    if (pending && pending.text.trim() !== '') return pending;
    return newest && newest.id !== asked?.id ? newest : asked;
  };

  const offs = [dialogue.onComplete(onComplete), dialogue.onChange(emit)];

  return {
    state,
    generate(req) {
      const s = deps.settings();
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
          // «Ответить на это» присылает текст реплики: по нему находятся её id и замеры.
          plan = planFor(typed, dialogue.history().find((u) => u.text.trim() === typed) ?? null, s.interview.length);
        } else {
          const target = manualTarget();
          if (!target) return { refused: 'no-question' };
          plan = planFor(target.text.trim(), target, s.interview.length);
        }
      }
      // Источник не подключён: запрос не уходит, окно ведёт в настройки (R02.1).
      const view = deps.router.view();
      if (!view.ready) return { refused: view.source === 'chatgpt' ? 'signed-out' : 'no-key' };
      return { answerId: start(plan, s.withScreen) };
    },
    cancel() {
      if (!active) return;
      abortActive();
      emit();
    },
    copy() {
      // Комментарий модели — не фраза: в буфер его не кладём.
      if (!answer || answer.meta) return false;
      const { phrase } = parseAnswer(answer.text);
      if (phrase === '') return false;
      deps.writeClipboard(phrase);
      return true;
    },
    reset() {
      abortActive();
      answer = null;
      lastPlan = null;
      earlier = [];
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
