import { SCREEN_DEFAULT_QUESTION } from '../../shared/llm';
import type { HintChunk, HintContext, HintDone, HintError, HintFailure, HintOrigin, HintRecord, HintRequest, HintScreen, ScreenSkipReason } from '../../shared/ipc';
import { buildRequest, SCREEN_ABSENT_NOTE, SCREEN_MISSING_NOTE, type Replica, type SessionTurn } from './context';
import { LlmError, type LlmProvider, type LlmUsage } from './llm-provider';

export interface CapturedScreen {
  jpegBase64: string;
  width: number;
  height: number;
}

export class ScreenError extends Error {
  constructor(readonly code: ScreenSkipReason) {
    super(code);
    this.name = 'ScreenError';
  }
}

export interface HintEvents {
  started(hint: HintRecord): void;
  screen(screen: HintScreen): void;
  chunk(chunk: HintChunk): void;
  done(done: HintDone): void;
  error(failure: HintFailure): void;
}

export interface HintDeps {
  provider: LlmProvider;
  /** Единственный потребитель ключа. */
  getApiKey(): string | null;
  capture(): Promise<CapturedScreen>;
  options(): { model: string; systemPrompt: string; maxTokens?: number };
  /** Снимок контекста в момент нажатия. Сбой здесь — видимая ошибка, а не тихий запрос без контекста. */
  context?(): LessonContext;
  /** Закрыто ли предупреждение о снимке: до этого ручной запрос не делает ни снимка, ни запроса. */
  warningSeen(): boolean;
  /** Последний вопрос ученика: на него отвечает кнопка при пустом поле. */
  studentQuestion?(): string | null;
  onUsage?(model: string, usage: LlmUsage): void;
  events: HintEvents;
}

export interface LessonContext {
  notesExcerpt: string;
  replicas: Replica[];
}

export interface HintService {
  /**
   * Ручной запрос: всегда со снимком. Вопрос — из поля, иначе последний ученика, иначе просьба разобрать экран.
   * Пустое поле при идущем ручном ходе (двойной клик) возвращает этот ход. null — предупреждение о снимке не закрыто.
   */
  request(request: HintRequest): string | null;
  /** Только вопрос ученика, без снимка: это не нажатие кнопки. null — занято или нет ключа: идущий запрос не отменяется, записи не появляется. */
  requestAuto(question: string): string | null;
  cancel(hintId: string): void;
  cancelActive(): void;
  endSession(): void;
  history(): HintRecord[];
}

type Turn = HintRecord;

const NO_CONTEXT: LessonContext = { notesExcerpt: '', replicas: [] };

function toHintError(error: unknown): HintError {
  if (error instanceof LlmError) return error.retryAfterSec === undefined ? { code: error.code } : { code: error.code, retryAfterSec: error.retryAfterSec };
  return { code: 'server' };
}

/** Сессия живёт только в памяти: при выходе из приложения и по «Завершить сессию» она исчезает. */
export function createHintService(deps: HintDeps): HintService {
  let turns: Turn[] = [];
  let active: { hintId: string; controller: AbortController } | null = null;
  let nextId = 1;

  const finishCancelled = (turn: Turn) => {
    if (turn.status === 'pending' || turn.status === 'streaming') {
      turn.status = 'cancelled';
      deps.events.done({ hintId: turn.hintId, cancelled: true, truncated: false });
    }
  };

  const cancel = (hintId: string) => {
    if (active?.hintId !== hintId) return;
    active.controller.abort();
    active = null;
    const turn = turns.find((t) => t.hintId === hintId);
    if (turn) finishCancelled(turn);
  };

  /** Снимок не мешает ответу: при любом сбое ход идёт дальше без него, а причина видна под ответом. */
  async function attachScreen(turn: Turn, signal: AbortSignal): Promise<string | undefined> {
    try {
      const shot = await deps.capture();
      if (signal.aborted) return undefined;
      turn.withScreen = true;
      deps.events.screen({ hintId: turn.hintId, withScreen: true });
      return shot.jpegBase64;
    } catch (error) {
      if (signal.aborted) return undefined;
      const reason = error instanceof ScreenError ? error.code : 'screen-failed';
      turn.screenSkipped = reason;
      deps.events.screen({ hintId: turn.hintId, withScreen: false, screenSkipped: reason });
      return undefined;
    }
  }

  async function run(turn: Turn, wantScreen: boolean, signal: AbortSignal, earlier: SessionTurn[], lesson: LessonContext | null): Promise<void> {
    try {
      const apiKey = deps.getApiKey();
      if (!apiKey) throw new LlmError('no-key');
      if (!lesson) throw new LlmError('context-failed');
      // Снимок живёт только в этой функции: в памяти сессии его нет, поэтому в чужой запрос ему попасть неоткуда.
      let imageJpegBase64: string | undefined;
      if (wantScreen) {
        imageJpegBase64 = await attachScreen(turn, signal);
        if (signal.aborted) return;
      }
      const { model, systemPrompt, maxTokens } = deps.options();
      const request = buildRequest({
        apiKey,
        model,
        system: systemPrompt,
        session: earlier,
        question: wantScreen && !imageJpegBase64 ? `${turn.question}\n${turn.question === SCREEN_DEFAULT_QUESTION ? SCREEN_MISSING_NOTE : SCREEN_ABSENT_NOTE}` : turn.question,
        notesExcerpt: lesson.notesExcerpt,
        replicas: lesson.replicas,
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(imageJpegBase64 ? { imageJpegBase64 } : {}),
      });
      const onUsage = (usage: LlmUsage) => deps.onUsage?.(model, usage);
      const { truncated } = await deps.provider.stream(
        request,
        signal,
        (text) => {
          if (signal.aborted) return;
          turn.text += text;
          turn.status = 'streaming';
          deps.events.chunk({ hintId: turn.hintId, text });
        },
        onUsage,
      );
      if (signal.aborted) return;
      // Поток завершился штатно, но текста нет: думание съело лимит или модель промолчала. Это не готовый ответ.
      if (turn.text === '') throw new LlmError('empty-response');
      turn.status = 'done';
      turn.truncated = truncated;
      if (active?.hintId === turn.hintId) active = null;
      deps.events.done({ hintId: turn.hintId, cancelled: false, truncated });
    } catch (error) {
      if (signal.aborted) return;
      const hintError = toHintError(error);
      turn.status = 'error';
      turn.error = hintError;
      if (active?.hintId === turn.hintId) active = null;
      deps.events.error({ hintId: turn.hintId, error: hintError });
    }
  }

  const start = (wantScreen: boolean, question: string, origin?: HintOrigin): string => {
    if (active) cancel(active.hintId);
    // Неудачная попытка без текста заменяется новой, а не копится в листании.
    turns = turns.filter((t) => !(t.status === 'error' && t.text === ''));
    const earlier: SessionTurn[] = turns.map((t) => ({ question: t.question, answer: t.text, ...(t.withScreen ? { withScreen: true } : {}) }));
    let lesson: LessonContext | null;
    try {
      lesson = deps.context?.() ?? NO_CONTEXT;
    } catch {
      lesson = null;
    }
    const context: HintContext = {
      notesChars: lesson?.notesExcerpt.trim().length ?? 0,
      replicas: lesson?.replicas.length ?? 0,
      earlierAnswers: earlier.filter((t) => t.answer.trim() !== '').length,
    };
    const turn: Turn = {
      hintId: `h${nextId++}`,
      question,
      withScreen: false,
      text: '',
      status: 'pending',
      truncated: false,
      context,
      startedAt: Date.now(),
      ...(origin ? { origin } : {}),
    };
    turns.push(turn);
    const controller = new AbortController();
    active = { hintId: turn.hintId, controller };
    deps.events.started({ ...turn });
    void run(turn, wantScreen, controller.signal, earlier, lesson);
    return turn.hintId;
  };

  return {
    request({ question }) {
      if (!deps.warningSeen()) return null;
      const text = question?.trim() ?? '';
      if (text) return start(true, text);
      // Автоподсказка не держит нажатие: она идёт без снимка и в полоске сама не раскрывается.
      if (active && turns.find((t) => t.hintId === active?.hintId)?.origin !== 'auto') return active.hintId;
      const student = deps.studentQuestion?.()?.trim();
      return student ? start(true, student, 'student') : start(true, SCREEN_DEFAULT_QUESTION);
    },
    requestAuto(question) {
      if (active || !deps.getApiKey()) return null;
      return start(false, question, 'auto');
    },
    cancel,
    cancelActive() {
      if (active) cancel(active.hintId);
    },
    endSession() {
      if (active) cancel(active.hintId);
      turns = [];
    },
    history: () => turns.map((turn) => ({ ...turn })),
  };
}
