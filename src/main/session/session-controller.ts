import type { CompactPanel, SessionState } from '../../shared/session';

export interface SessionDeps {
  windows: {
    setCompact(on: boolean): void;
    setCompactPanel(panel: CompactPanel): void;
    isVisible(): boolean;
  };
  startListening(): Promise<void>;
  stopListening(): Promise<void>;
  /** Новый сеанс: чат, расшифровка и счётчик расходов с нуля. */
  clearLesson(): void;
  /** Глобальный Esc: занят, только пока раскрытый ответ на экране и окно может быть без фокуса. */
  setEscape(on: boolean): void;
  onChange(state: SessionState): void;
  autoHintLimitReached?(): boolean;
}

export interface SessionController {
  start(): Promise<void>;
  stop(): Promise<void>;
  expand(): void;
  collapse(): void;
  setAnswerOpen(open: boolean): void;
  setPreview(has: boolean): void;
  /** Запрошен ответ: раскрывается под полоской. */
  answerStarted(): void;
  syncEscape(): void;
  notify(): void;
  state(): SessionState;
}

export function createSessionController(deps: SessionDeps): SessionController {
  let active = false;
  let compact = false;
  let answerOpen = false;
  let preview = false;
  let escape = false;

  const state = (): SessionState => ({ active, compact, answerOpen, autoHintLimitReached: deps.autoHintLimitReached?.() ?? false });
  const notify = () => deps.onChange(state());

  const syncEscape = () => {
    const next = active && compact && answerOpen && deps.windows.isVisible();
    if (next === escape) return;
    escape = next;
    deps.setEscape(next);
  };

  const applyPanel = () => {
    if (compact) deps.windows.setCompactPanel(answerOpen ? 'answer' : preview ? 'preview' : 'bar');
    syncEscape();
  };

  const setCompact = (on: boolean) => {
    compact = on;
    deps.windows.setCompact(on);
    applyPanel();
    notify();
  };

  return {
    async start() {
      if (active) {
        if (!compact) {
          answerOpen = false;
          preview = false;
          setCompact(true);
        }
        return;
      }
      active = true;
      answerOpen = false;
      preview = false;
      deps.clearLesson();
      setCompact(true);
      // Нет разрешения, ключа или устройства — сеанс всё равно открыт: ответы работают по конспекту и вводу.
      try {
        await deps.startListening();
      } catch (error) {
        console.error('Прослушивание не запустилось', error instanceof Error ? error.name : 'unknown');
      }
    },
    async stop() {
      if (!active) return;
      active = false;
      answerOpen = false;
      preview = false;
      if (compact) setCompact(false);
      else {
        syncEscape();
        notify();
      }
      try {
        await deps.stopListening();
      } catch (error) {
        console.error('Прослушивание не остановилось', error instanceof Error ? error.name : 'unknown');
      }
    },
    expand() {
      if (compact) setCompact(false);
    },
    collapse() {
      if (active && !compact) setCompact(true);
    },
    setAnswerOpen(open) {
      if (answerOpen === open) return;
      answerOpen = open;
      applyPanel();
      notify();
    },
    setPreview(has) {
      if (preview === has) return;
      preview = has;
      applyPanel();
    },
    answerStarted() {
      if (!compact || answerOpen) return;
      answerOpen = true;
      applyPanel();
      notify();
    },
    syncEscape,
    notify,
    state,
  };
}
