import { create } from 'zustand';
import { SCREEN_DEFAULT_QUESTION } from '../shared/llm';
import type { AudioLevel, AudioSource, AudioState } from '../shared/audio';
import type { SessionState } from '../shared/session';
import type { SttEvent, SttState } from '../shared/stt';
import type { AppTab, CheckResult, HintChunk, InterviewChunk, InterviewGenerateResult, InterviewState, HintDone, HintFailure, HintRecord, HintScreen, NotesState, PublicSettings, WindowState } from '../shared/ipc';
import { applyAppearance } from './appearance';
import { applyInterviewChunk, mergeInterviewState } from './interview-view';
import { strings } from './strings';
import { upsertLine, type FeedLine } from './transcript-feed';

export type Sheet = 'check' | 'recent' | null;

export interface NotesMessage {
  kind: 'error' | 'info';
  text: string;
}

interface AppStore {
  windowState: WindowState;
  check: CheckResult | null;
  toast: string | null;
  settings: PublicSettings | null;
  hints: HintRecord[];
  /** Какой ответ показан. null — самый новый. */
  viewing: number | null;
  draft: string;
  sheet: Sheet;
  tab: AppTab;
  /** Зеркало состояния main. Текст в main считается главным, кроме времени между правкой и ответом. */
  notes: NotesState | null;
  notesMessage: NotesMessage | null;
  audio: AudioState | null;
  audioLevels: Record<AudioSource, number>;
  stt: SttState | null;
  transcript: FeedLine[];
  session: SessionState;
  /** Мастер открыт руками (из настроек) поверх уже пройденного или пропущенного. */
  wizardOpen: boolean;
  /** Зеркало состояния режима собеседования; null — main ещё не ответил. */
  interview: InterviewState | null;
  /** Почему main не принял последний запрос ответа; сбрасывается новым запросом или состоянием. */
  interviewRefused: Extract<InterviewGenerateResult, { refused: string }>['refused'] | null;
  applyInterviewState(state: InterviewState): void;
  appendInterviewChunk(chunk: InterviewChunk): void;
  setInterviewRefused(refused: AppStore['interviewRefused']): void;
  setWizardOpen(open: boolean): void;
  setSession(session: SessionState): void;
  clearTranscript(): void;
  setStt(stt: SttState): void;
  addTranscript(event: SttEvent, final: boolean): void;
  setAudio(audio: AudioState): void;
  setAudioLevels(levels: Partial<Record<AudioSource, number>>): void;
  setTab(tab: AppTab): void;
  applyNotes(next: NotesState): void;
  editNotes(text: string): void;
  setNotesMessage(message: NotesMessage | null): void;
  setWindowState(state: WindowState): void;
  setCheck(check: CheckResult | null): void;
  setToast(toast: string | null): void;
  setSettings(settings: PublicSettings): void;
  setDraft(draft: string): void;
  setSheet(sheet: Sheet): void;
  startHint(hint: HintRecord): void;
  applyHintScreen(screen: HintScreen): void;
  appendChunk(chunk: HintChunk): void;
  finishHint(done: HintDone): void;
  failHint(failure: HintFailure): void;
  clearHints(): void;
  page(delta: number): void;
}

const patchHint = (hints: HintRecord[], hintId: string, patch: (hint: HintRecord) => HintRecord) => hints.map((h) => (h.hintId === hintId ? patch(h) : h));

export const useAppStore = create<AppStore>((set, get) => ({
  windowState: { opacity: 100, clickThrough: false, hotkeyFailures: [], checkFill: false },
  check: null,
  toast: null,
  settings: null,
  hints: [],
  viewing: null,
  draft: '',
  sheet: null,
  tab: 'hints',
  notes: null,
  notesMessage: null,
  audio: null,
  audioLevels: { teacher: 0, student: 0 },
  stt: null,
  transcript: [],
  session: { active: false, compact: false, answerOpen: false, autoHintLimitReached: false },
  wizardOpen: false,
  interview: null,
  interviewRefused: null,
  applyInterviewState: (state) => set({ interview: mergeInterviewState(get().interview, state), interviewRefused: null }),
  appendInterviewChunk: (chunk) => set({ interview: applyInterviewChunk(get().interview, chunk) }),
  setInterviewRefused: (interviewRefused) => set({ interviewRefused }),
  setWizardOpen: (wizardOpen) => set({ wizardOpen }),
  setSession: (session) => set({ session }),
  clearTranscript: () => set({ transcript: [] }),
  setStt: (stt) => set({ stt }),
  addTranscript: (event, final) => set({ transcript: upsertLine(get().transcript, event, final, Date.now()) }),
  setAudio: (audio) => set({ audio }),
  setAudioLevels: (levels) => set({ audioLevels: { ...get().audioLevels, ...levels } }),
  setTab: (tab) => {
    if (get().tab === tab) return;
    set({ tab });
    void window.api.setSettings({ activeTab: tab });
  },
  applyNotes: (next) => {
    const current = get().notes;
    if (current?.path === next.path && current.revision === next.revision) {
      // Тот же текст по версии main: в окне он может быть свежее, чем в этом сообщении.
      set({ notes: { ...next, text: current.text } });
    } else if (current && current.path === next.path && next.path !== null) {
      set({ notes: next, notesMessage: { kind: 'info', text: strings.notes.reloaded } });
    } else {
      set({ notes: next });
    }
  },
  editNotes: (text) => {
    const { notes } = get();
    if (!notes) return;
    set({ notes: { ...notes, text } });
    void window.api.notesEdit(text);
  },
  setNotesMessage: (notesMessage) => set({ notesMessage }),
  setWindowState: (windowState) => set({ windowState }),
  setCheck: (check) => set({ check }),
  setToast: (toast) => set({ toast }),
  setSettings: (settings) => {
    // Язык и тема применяются до перерисовки: тексты читаются из живого набора.
    applyAppearance(settings);
    set({ settings });
  },
  setDraft: (draft) => set({ draft }),
  setSheet: (sheet) => set({ sheet }),
  // Как и в main: неудачная попытка без текста заменяется новой, а не копится в листании.
  // Ответ нужно видеть, даже если вопрос задан с вкладки конспекта.
  // Автоподсказка преподавателя не прерывает: вкладка, телесуфлёр и читаемый ответ остаются как есть.
  startHint: (hint) => {
    const auto = hint.origin === 'auto';
    if (!auto) get().setTab('hints');
    const before = get().hints.filter((h) => !(h.status === 'error' && h.text === ''));
    const reading = auto && before.length > 0 ? (get().viewing ?? before.length - 1) : null;
    set({ hints: [...before, hint], viewing: reading });
  },
  applyHintScreen: ({ hintId, ...result }) => set({ hints: patchHint(get().hints, hintId, (h) => ({ ...h, ...result })) }),
  appendChunk: ({ hintId, text }) => set({ hints: patchHint(get().hints, hintId, (h) => ({ ...h, text: h.text + text, status: 'streaming' })) }),
  finishHint: ({ hintId, cancelled, truncated }) => set({ hints: patchHint(get().hints, hintId, (h) => ({ ...h, status: cancelled ? 'cancelled' : 'done', truncated })) }),
  failHint: ({ hintId, error }) => {
    const hint = get().hints.find((h) => h.hintId === hintId);
    // Вопрос не должен пропасть вместе с ответом: возвращаем его в поле, если там не начали новый.
    // Только свой вопрос: чужой, из расшифровки, в поле не подставляем.
    const restore = hint && !hint.origin && !get().draft.trim() && hint.text === '' && hint.question !== SCREEN_DEFAULT_QUESTION;
    set({ hints: patchHint(get().hints, hintId, (h) => ({ ...h, status: 'error', error })), ...(restore ? { draft: hint.question } : {}) });
  },
  clearHints: () => set({ hints: [], viewing: null }),
  page: (delta) => {
    const { hints, viewing } = get();
    if (hints.length === 0) return;
    const current = viewing ?? hints.length - 1;
    const next = Math.max(0, Math.min(hints.length - 1, current + delta));
    set({ viewing: next === hints.length - 1 ? null : next });
  },
}));

/** Уровни двух источников приходят вразнобой: без сборки окно перерисовывалось бы вдвое чаще, а глаз этого не видит. */
const LEVEL_PAINT_MS = 100;

export function connectStore(): () => void {
  const store = useAppStore.getState();
  let pendingLevels: Partial<Record<AudioSource, number>> = {};
  let levelTimer: ReturnType<typeof setTimeout> | null = null;
  const onLevel = ({ source, level }: AudioLevel) => {
    pendingLevels[source] = level;
    levelTimer ??= setTimeout(() => {
      levelTimer = null;
      store.setAudioLevels(pendingLevels);
      pendingLevels = {};
    }, LEVEL_PAINT_MS);
  };
  const offs = [
    window.api.onWindowState(store.setWindowState),
    window.api.onCheckResult(store.setCheck),
    window.api.onHintStarted(store.startHint),
    window.api.onHintScreen(store.applyHintScreen),
    window.api.onHintChunk(store.appendChunk),
    window.api.onHintDone(store.finishHint),
    window.api.onHintError(store.failHint),
    window.api.onNotesState(store.applyNotes),
    window.api.onAudioState(store.setAudio),
    window.api.onAudioLevel(onLevel),
    window.api.onSettings(store.setSettings),
    window.api.onInterviewState(store.applyInterviewState),
    window.api.onInterviewChunk(store.appendInterviewChunk),
    window.api.onSttState(store.setStt),
    window.api.onSttPartial((event) => store.addTranscript(event, false)),
    window.api.onSttFinal((event) => store.addTranscript(event, true)),
    window.api.onSessionState(store.setSession),
    window.api.onWizardOpen(() => useAppStore.getState().setWizardOpen(true)),
    window.api.onHistoryCleared(() => {
      store.clearHints();
      store.clearTranscript();
    }),
  ];
  void window.api.sessionState().then(store.setSession);
  void window.api.interviewGetState().then((state) => {
    if (useAppStore.getState().interview === null) store.applyInterviewState(state);
  });
  void window.api.sttState().then((stt) => {
    if (useAppStore.getState().stt === null) store.setStt(stt);
  });
  // После перезапуска интерфейса расшифровка живёт в main: возвращаем её на экран.
  void window.api.sttTranscript().then((events) => events.forEach((event) => store.addTranscript(event, true)));
  void window.api.audioState().then((audio) => {
    if (useAppStore.getState().audio === null) store.setAudio(audio);
  });
  void window.api.getWindowState().then(store.setWindowState);
  void window.api.getLastCheck().then((last) => {
    if (last && useAppStore.getState().check === null) store.setCheck(last);
  });
  void window.api.getSettings().then((settings) => {
    store.setSettings(settings);
    useAppStore.setState({ tab: settings.activeTab });
  });
  void window.api.notesState().then((notes) => {
    if (useAppStore.getState().notes === null) store.applyNotes(notes);
  });
  // После перезапуска интерфейса ответы живут в main: возвращаем их на экран.
  void window.api.hintHistory().then((hints) => {
    if (useAppStore.getState().hints.length === 0 && hints.length > 0) useAppStore.setState({ hints });
  });
  return () => {
    if (levelTimer) clearTimeout(levelTimer);
    offs.forEach((off) => off());
  };
}
