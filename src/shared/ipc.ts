import type { AudioDevice, AudioErrorCode, AudioLevel, AudioState } from './audio';
import type { Theme, UiLanguage, WizardStatus } from './appearance';
import type { HotkeyId, HotkeysChange, HotkeysResult } from './hotkeys';
import type { AnswerSource, AnswerSourceView, ChatgptAuthView } from './answer-source';
import type { InterviewSettings } from './interview';
import type { AnswerLength } from './llm';
import type { CostState, SessionState } from './session';
import type { SttEvent, SttKeyProvider, SttLanguage, SttProviderName, SttState } from './stt';
import type { GigaamInstallRequest, GigaamInstallResult, GigaamPlan, GigaamProgress } from './gigaam';
import type { WhisperInstallRequest, WhisperInstallResult, WhisperPlan, WhisperProgress } from './whisper';

export type InvisibilityStatus = 'checking' | 'protected' | 'visible' | 'unsupported' | 'unverified';

export type CheckReason = 'ok' | 'captured' | 'os-too-old' | 'no-permission' | 'control-missing' | 'capture-failed';

export interface CheckResult {
  status: InvisibilityStatus;
  reason: CheckReason;
  framePreview?: string; // data:image/jpeg;base64 — только в памяти
  windowRect?: { x: number; y: number; width: number; height: number }; // в долях кадра 0–1
  capturedShare?: number; // доля контрольных пикселей в области окна
  caveatSck: boolean; // true на macOS 15+: зелёный не гарантирует ScreenCaptureKit
}

export interface WindowState {
  opacity: number;
  clickThrough: boolean;
  hotkeyFailures: string[];
  checkFill: boolean;
}

/** Только код: текст строит интерфейс, поэтому ответ сервера и заголовки запроса в сообщение попасть не могут. */
export type HintErrorCode =
  | 'no-key'
  | 'bad-key'
  | 'bad-request'
  | 'rate-limited'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'interrupted'
  | 'refused'
  | 'empty-response'
  | 'context-failed'
  /** Исчерпан лимит подписки ChatGPT. */
  | 'usage-limit'
  /** Нужен вход через ChatGPT или он истёк. */
  | 'signed-out'
  /** OpenAI не пускает эту программу или эту подписку к ответам через ChatGPT (R12.10). */
  | 'not-eligible';

export interface HintError {
  code: HintErrorCode;
  retryAfterSec?: number;
}

/** Почему ответ ушёл без снимка. Ответ это не отменяет. image-rejected — модель не принимает картинку, ответ повторён без неё. */
export type ScreenSkipReason = 'no-screen-permission' | 'screen-failed' | 'image-rejected';

export type HotkeyAction =
  | 'focus-input'
  | 'ask-text'
  | 'scroll-up'
  | 'scroll-down'
  | 'tab-notes'
  | 'tab-hints'
  | 'heading-previous'
  | 'heading-next'
  | 'teleprompter'
  | 'mark-next';

export type AppTab = 'notes' | 'hints';

/** Сеанс. Фаза считается в main: generating, пока идёт запрос; listening, пока собеседник говорит; дальше по последнему ответу. */
export type InterviewPhase = 'waiting' | 'listening' | 'generating' | 'ready' | 'error' | 'insufficient';
/** Говорящий по источнику звука: interviewer — системный звук («Собеседник»), candidate — микрофон («Я»). Имена ролей прежние (ADR 0011). */
export type InterviewRole = 'interviewer' | 'candidate';

export interface InterviewUtterance {
  id: string;
  role: InterviewRole;
  text: string;
  startedAt: number;
  /** null — реплика ещё открыта. */
  endedAt: number | null;
  complete: boolean;
  /** Законченный вопрос собеседника: на него можно отвечать. */
  question: boolean;
}

/** Только замеренные задержки, мс; null — замерить было нечего. */
export interface InterviewTimings {
  endDetectMs: number | null;
  sttMs: number | null;
  classifyMs: number | null;
  firstTokenMs: number | null;
  totalMs: number | null;
}

/** Ответ всегда по нажатию: сама программа не отвечает (R04). */
export type InterviewOrigin = 'manual' | 'retry' | 'shorter' | 'longer';

export interface InterviewAnswer {
  answerId: string;
  questionId: string | null;
  question: string;
  length: AnswerLength;
  origin: InterviewOrigin;
  /** Фраза и опоры одним текстом, как прислала модель; делит их parseAnswer. */
  text: string;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  insufficient: boolean;
  /** Ответ начался с комментария, а не с фразы: интерфейс просит повторить. */
  meta: boolean;
  /** Числа из ответа, которых нет ни в конспекте, ни в разговоре: интерфейс просит их проверить. */
  unsupportedNumbers: string[];
  truncated: boolean;
  /** Истина только после удачного снимка. */
  withScreen: boolean;
  /** Снимок был включён, но к ответу не попал: почему. */
  screenSkipped?: ScreenSkipReason;
  error?: HintErrorCode;
  timings: InterviewTimings;
  /** Когда нажали, мс эпохи: для времени в экспорте. */
  startedAt: number;
}

/** В событии во время потока текст ответа не растёт: куски идут interviewChunk, итог — следующим состоянием. */
export interface InterviewState {
  phase: InterviewPhase;
  /** Последний законченный вопрос собеседника. */
  question: InterviewUtterance | null;
  /** Открытая реплика собеседника: идёт речь или ждём конца. */
  pending: InterviewUtterance | null;
  answer: InterviewAnswer | null;
  /** Последние 50 законченных реплик. */
  history: InterviewUtterance[];
}

/** question — «Ответить на это» или свой текст; variant — перегенерация последнего ответа. */
export interface InterviewGenerateRequest {
  question?: string;
  variant?: 'retry' | 'shorter' | 'longer';
}

/** no-key — у выбранного источника нет ключа; signed-out — для подписки ChatGPT нужен вход. Запрос в обоих случаях не уходит. */
export type InterviewGenerateResult = { answerId: string } | { refused: 'no-question' | 'no-key' | 'signed-out' | 'welcome' | 'edge' };

export interface InterviewChunk {
  answerId: string;
  /** Дельта: интерфейс дописывает её к answer.text, если answerId совпал. */
  text: string;
}

export type NotesKind = 'markdown' | 'text';
export type NotesOpenError = 'cancelled' | 'bad-extension' | 'too-large' | 'not-text' | 'unreadable' | 'missing' | 'current-unsaved';
export type NotesSaveError = 'too-large' | 'write-failed';
/** Файл изменили или удалили снаружи, пока в окне были свои правки: решает преподаватель. */
/** deleted — только настоящий ENOENT. unreadable, too-large, not-text: файл есть, но сейчас не читается; запасная копия не удаляется. */
export type NotesConflict = 'changed' | 'deleted' | 'unreadable' | 'too-large' | 'not-text';
export type NotesConflictChoice = 'mine' | 'disk';

/** Положение в конспекте. line — строка исходного файла с 0: по ней же строится выдержка для подсказок. */
export interface NotesPosition {
  line: number;
  scrollTop: number;
  editorScrollTop: number;
  cursor: number;
}

export interface NotesState {
  path: string | null;
  name: string | null;
  kind: NotesKind;
  /** Текущий текст с несохранёнными правками: источник правды — main, падение интерфейса его не трогает. */
  text: string;
  /** Растёт, когда текст заменён в main (открыт файл, принята версия с диска). Иначе у интерфейса текст свежее. */
  revision: number;
  dirty: boolean;
  editing: boolean;
  conflict: NotesConflict | null;
  saveError: NotesSaveError | null;
  position: NotesPosition;
  marks: string[];
}

export type NotesOpenResult = { ok: true; state: NotesState } | { ok: false; error: NotesOpenError };

export interface RecentNote {
  path: string;
  name: string;
}

/** Настройки для интерфейса. Ключа здесь нет и быть не должно: только факт, что он сохранён. */
export interface PublicSettings {
  /** Модель Claude для ключа Anthropic. */
  model: string;
  /** Источник ответов, его готовность и модель. */
  answer: AnswerSourceView;
  /** Вход через подписку ChatGPT: только состояние и почта. */
  chatgpt: ChatgptAuthView;
  /** Ключ OpenAI сохранён (тот же файл, что для распознавания речи OpenAI). */
  hasOpenAiKey: boolean;
  /** Выбранная модель OpenAI; нет — по умолчанию из списка аккаунта. */
  openaiModel?: string;
  /** Выбранная модель подписки ChatGPT (slug); нет — первая из списка аккаунта. */
  chatgptModel?: string;
  /** Предупреждение о лимите подписки уже показано (R12.1). */
  chatgptNoticeShown: boolean;
  /** «Как отвечать»: пожелания к ответам поверх встроенного промпта. */
  answerInstructions: string;
  hasApiKey: boolean;
  encryptionAvailable: boolean;
  hintBarDismissed: boolean;
  welcomeShown: boolean;
  activeTab: AppTab;
  fontSize: number;
  teleprompterSpeed: number;
  micId?: string;
  systemAudio: boolean;
  systemDeviceId?: string;
  sttLanguage: SttLanguage;
  /** Только факт, что ключ сохранён: у какого из провайдеров. */
  hasSttKeys: Record<SttKeyProvider, boolean>;
  sttProvider: SttProviderName;
  whisperModel: string;
  /** Словарь терминов, по одному в строке. */
  vocabulary: string;
  /** Снимок экрана к ответу по нажатию. */
  withScreen: boolean;
  /** Действующие комбинации; '' — действие отключено. */
  hotkeys: Record<HotkeyId, string>;
  /** Только то, что пользователь изменил: '' — отключено. Отличается от hotkeys, где стрелки выключены переключателем. */
  hotkeyOverrides: Record<string, string>;
  arrowHotkeys: boolean;
  theme: Theme;
  language: UiLanguage;
  /** Куда пишется экспорт: выбранная папка или папка по умолчанию. */
  exportDir: string;
  exportDirIsDefault: boolean;
  wizardStatus?: WizardStatus;
  wizardStep: number;
  /** Ключ есть в файле, но не читается: его нужно вписать заново. */
  damagedKeys: { anthropic: boolean } & Record<SttKeyProvider, boolean>;
  interview: InterviewSettings;
}

export type InterviewSettingsPatch = Partial<InterviewSettings>;

export interface SettingsPatch {
  model?: string;
  answerSource?: AnswerSource;
  /** Идентификатор модели OpenAI; null — снова по умолчанию. */
  openaiModel?: string | null;
  chatgptModel?: string | null;
  /** Предупреждение о лимите подписки закрыто: больше не показывать. */
  chatgptNoticeShown?: true;
  /** До 4000 знаков; перенесённый из предметов текст длиннее можно только сокращать. Пусто — только встроенный промпт. */
  answerInstructions?: string;
  withScreen?: boolean;
  hintBarDismissed?: boolean;
  welcomeShown?: boolean;
  activeTab?: AppTab;
  fontSize?: number;
  teleprompterSpeed?: number;
  /** null — микрофон по умолчанию. */
  micId?: string | null;
  systemAudio?: boolean;
  /** null — системный захват; иначе устройство вроде BlackHole. */
  systemDeviceId?: string | null;
  sttLanguage?: SttLanguage;
  sttProvider?: SttProviderName;
  whisperModel?: string;
  /** Словарь терминов: строки, запятые и точки с запятой делят их. */
  vocabulary?: string;
  theme?: Theme;
  language?: UiLanguage;
  /** null — папка по умолчанию. */
  exportDir?: string | null;
  /** null — мастер снова ждёт своей очереди. */
  wizardStatus?: WizardStatus | null;
  wizardStep?: number;
  interview?: InterviewSettingsPatch;
}

export type PermissionState = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';

export interface PermissionsInfo {
  platform: string;
  microphone: PermissionState;
  /** Только macOS; на других системах отдельного разрешения нет. */
  screen: PermissionState;
}

/** Проверка звука: был ли сигнал за короткое окно. Распознавание не проверяется. */
export interface AudioTestSource {
  /** Источник не запускался: выключен в настройках. */
  off: boolean;
  heard: boolean;
  /** Наибольший уровень за проверку, 0–1. */
  level: number;
  error?: AudioErrorCode;
}

export interface AudioTestResult {
  teacher: AudioTestSource;
  student: AudioTestSource;
  /** Запись уже шла: её не останавливали. */
  wasRunning: boolean;
}

export type ExportOutcome = { ok: true; name: string; path: string; replicas: number; answers: number } | { ok: false; error: 'empty' | 'write-failed' };

/** refused — main не начал сеанс: урок стал несохранённым после проверки окна. Окно снова спрашивает. */
export type SessionStartResult = SessionState & { refused?: 'unsaved' };

/** Сообщение после запуска, один раз: файл настроек был повреждён; профиль кандидата перенесён в конспект «Обо мне», но не открыт. */
export type StartupNotice = 'settings-restored' | 'settings-reset' | 'profile-note';

export type ErrorReportResult = { ok: true; name: string } | { ok: false; error: 'cancelled' | 'write-failed' };

export type SaveKeyError = 'encryption-unavailable' | 'invalid-key' | 'write-failed';

/** Модели OpenAI для ответов, по ключу. Ошибка — только код. */
export type OpenAiModelsResult = { ok: true; models: { id: string; label: string }[]; defaultModel: string } | { ok: false; error: HintErrorCode };

export interface SaveKeyResult {
  ok: boolean;
  error?: SaveKeyError;
}

export interface Api {
  getWindowState(): Promise<WindowState>;
  setOpacity(percent: number): Promise<number>; // возвращает применённое значение
  hideWindow(): Promise<void>;
  runCheck(): Promise<CheckResult>;
  getLastCheck(): Promise<CheckResult | null>;
  onWindowState(cb: (s: WindowState) => void): () => void;
  onCheckResult(cb: (r: CheckResult) => void): () => void;

  onHotkey(cb: (action: HotkeyAction) => void): () => void;

  focusInput(): Promise<void>;
  releaseFocus(): Promise<void>;
  openSettings(): Promise<void>;
  closeSettings(): Promise<void>;
  getSettings(): Promise<PublicSettings>;
  setSettings(patch: SettingsPatch): Promise<PublicSettings>;
  /** Настройки поменялись в другом окне: переключатель источника и ключ должны это видеть. */
  onSettings(cb: (settings: PublicSettings) => void): () => void;
  saveApiKey(key: string): Promise<SaveKeyResult>;
  deleteApiKey(): Promise<void>;
  /** Ключ OpenAI для ответов — тот же файл, что ключ распознавания OpenAI. */
  saveOpenAiKey(key: string): Promise<SaveKeyResult>;
  deleteOpenAiKey(): Promise<void>;
  /** Список с GET /v1/models по ключу, кэш на сеанс программы. */
  openaiModels(): Promise<OpenAiModelsResult>;
  /** Вход через ChatGPT в системном браузере. Повторный вызов во время входа ждёт тот же вход. Наружу — только состояние. */
  chatgptSignIn(): Promise<ChatgptAuthView>;
  chatgptCancelSignIn(): Promise<void>;
  /** Отзыв доступа у OpenAI и удаление сохранённого входа; без сети вход всё равно стирается. */
  chatgptSignOut(): Promise<void>;
  /** Модели подписки: GET /v1/models, visibility == "list"; кэш на сеанс программы. */
  chatgptModels(): Promise<OpenAiModelsResult>;
  /** Открыть chatgpt.com/settings/usage в браузере: адрес зашит в main, из окна его не подменить. */
  chatgptOpenUsage(): Promise<void>;
  onChatgptAuth(cb: (view: ChatgptAuthView) => void): () => void;

  notesState(): Promise<NotesState>;
  /** Системный диалог выбора файла. Путь выбирает main: из интерфейса открыть произвольный файл нельзя. */
  notesPickFile(): Promise<NotesOpenResult>;
  notesOpenRecent(path: string): Promise<NotesOpenResult>;
  /** «Вставить текст»: новый пустой конспект в папке данных программы, сразу в режиме правки. */
  notesNewText(): Promise<NotesOpenResult>;
  notesRecent(): Promise<RecentNote[]>;
  notesEdit(text: string): Promise<void>;
  notesSetEditing(editing: boolean): Promise<void>;
  notesSetPosition(position: NotesPosition): Promise<void>;
  notesToggleMark(key: string): Promise<void>;
  notesResolveConflict(choice: NotesConflictChoice): Promise<void>;
  onNotesState(cb: (state: NotesState) => void): () => void;

  audioDevices(): Promise<AudioDevice[]>;
  audioState(): Promise<AudioState>;
  /** Без аргумента — переключить. Источники берутся из настроек. */
  audioToggle(on?: boolean): Promise<AudioState>;
  onAudioState(cb: (state: AudioState) => void): () => void;
  onAudioLevel(cb: (level: AudioLevel) => void): () => void;

  /** Ключ уходит только в main. Обратно — только код ошибки. */
  saveSttKey(provider: SttKeyProvider, key: string): Promise<SaveKeyResult>;
  deleteSttKey(provider: SttKeyProvider): Promise<void>;
  /** Что будет скачано и откуда: пользователь видит это до согласия. */
  whisperPlan(): Promise<WhisperPlan>;
  /** Скачивает только то, чей адрес пришёл в запросе и совпал с планом. Долго: движок собирается минуту-две. */
  whisperInstall(request: WhisperInstallRequest): Promise<WhisperInstallResult>;
  onWhisperProgress(cb: (progress: WhisperProgress) => void): () => void;
  /** Что будет скачано для локального движка GigaAM: адрес, размер, лицензия. Сеть не трогает. */
  gigaamPlan(): Promise<GigaamPlan>;
  /** Только с адресом, который показан в согласии. */
  gigaamInstall(request: GigaamInstallRequest): Promise<GigaamInstallResult>;
  gigaamCancel(): Promise<void>;
  onGigaamProgress(cb: (progress: GigaamProgress) => void): () => void;
  /** Итог загрузки: приходит всем окнам, а не только начавшему её. */
  onGigaamResult(cb: (result: GigaamInstallResult) => void): () => void;
  sttState(): Promise<SttState>;
  /** Что уже расшифровано: после перезапуска интерфейса лента не пустеет. */
  sttTranscript(): Promise<SttEvent[]>;
  onSttState(cb: (state: SttState) => void): () => void;
  onSttPartial(cb: (event: SttEvent) => void): () => void;
  onSttFinal(cb: (event: SttEvent) => void): () => void;

  sessionState(): Promise<SessionState>;
  /**
   * Новый сеанс: очищает чат и расшифровку, сворачивает окно в полоску, включает прослушивание.
   * Неэкспортированный урок main молча не стирает: без discard сеанс не начнётся, пока урок не сохранён (lessonUnsaved).
   */
  sessionStart(discard?: boolean): Promise<SessionStartResult>;
  /** В уроке есть реплики или подсказки, которых нет в последнем экспорте. */
  lessonUnsaved(): Promise<boolean>;
  /** Отдаёт сообщение после запуска один раз; дальше null. */
  takeStartupNotice(): Promise<StartupNotice | null>;
  /** Отчёт об ошибке в файл через системный диалог сохранения. В сеть ничего не уходит. */
  saveErrorReport(): Promise<ErrorReportResult>;
  /** Завершить: прослушивание стоп, окно на прежнем месте; чат и расшифровка остаются до нового сеанса. */
  sessionStop(): Promise<SessionState>;
  sessionExpand(): Promise<SessionState>;
  sessionCollapse(): Promise<SessionState>;
  sessionSetAnswerOpen(open: boolean): Promise<void>;
  /** Есть что показать под полоской в свёрнутом виде: окно выделяет под это место. */
  sessionSetPreview(has: boolean): Promise<void>;
  sessionCost(): Promise<CostState>;
  onSessionState(cb: (state: SessionState) => void): () => void;

  /** Занятые другой программой комбинации сохраняются, но возвращаются в busy: интерфейс предупреждает. */
  saveHotkeys(change: HotkeysChange): Promise<HotkeysResult>;
  permissions(): Promise<PermissionsInfo>;
  /** Показывает системный запрос микрофона (если ещё не спрашивали) и возвращает новое состояние. */
  requestMicrophone(): Promise<PermissionsInfo>;
  audioTest(): Promise<AudioTestResult>;
  exportLesson(): Promise<ExportOutcome>;
  /** Системный диалог выбора папки; выбранная запоминается. null — отмена. */
  exportPickDir(): Promise<string | null>;
  /** Расшифровка, ответы, счётчик расходов и накопленное для экспорта. Конспекты и файлы не трогает. */
  clearHistory(): Promise<void>;
  openWizard(): Promise<void>;
  onWizardOpen(cb: () => void): () => void;
  /** История очищена из настроек: лента и ответы в оверлее больше не показываются. */
  onHistoryCleared(cb: () => void): () => void;

  interviewGetState(): Promise<InterviewState>;
  /** Новая генерация отменяет идущую. С question — ответ на этот текст («Ответить на это»). */
  interviewGenerate(request: InterviewGenerateRequest): Promise<InterviewGenerateResult>;
  interviewCancel(): Promise<void>;
  /** Буфер обмена — через main. false — копировать нечего. */
  interviewCopy(): Promise<boolean>;
  onInterviewState(cb: (state: InterviewState) => void): () => void;
  onInterviewChunk(cb: (chunk: InterviewChunk) => void): () => void;
}

export const IpcChannel = {
  getWindowState: 'window:get-state',
  setOpacity: 'window:set-opacity',
  hideWindow: 'window:hide',
  runCheck: 'check:run',
  getLastCheck: 'check:last',
  windowState: 'window:state',
  checkResult: 'check:result',
  hotkey: 'hotkey:action',
  focusInput: 'window:focus-input',
  releaseFocus: 'window:release-focus',
  openSettings: 'settings:open',
  closeSettings: 'settings:close',
  getSettings: 'settings:get',
  setSettings: 'settings:set',
  settingsChanged: 'settings:changed',
  saveApiKey: 'secrets:save-key',
  deleteApiKey: 'secrets:delete-key',
  saveOpenAiKey: 'secrets:save-openai-key',
  deleteOpenAiKey: 'secrets:delete-openai-key',
  openaiModels: 'answer:openai-models',
  chatgptSignIn: 'chatgpt:sign-in',
  chatgptCancelSignIn: 'chatgpt:cancel-sign-in',
  chatgptSignOut: 'chatgpt:sign-out',
  chatgptModels: 'chatgpt:models',
  chatgptOpenUsage: 'chatgpt:open-usage',
  chatgptAuth: 'chatgpt:auth',
  notesState: 'notes:get-state',
  notesPickFile: 'notes:pick-file',
  notesOpenRecent: 'notes:open-recent',
  notesNewText: 'notes:new-text',
  notesRecent: 'notes:recent',
  notesEdit: 'notes:edit',
  notesSetEditing: 'notes:set-editing',
  notesSetPosition: 'notes:set-position',
  notesToggleMark: 'notes:toggle-mark',
  notesResolveConflict: 'notes:resolve-conflict',
  notesChanged: 'notes:state',
  audioDevices: 'audio:devices',
  audioGetState: 'audio:get-state',
  audioToggle: 'audio:toggle',
  audioState: 'audio:state',
  audioLevel: 'audio:level',
  whisperPlan: 'whisper:plan',
  whisperInstall: 'whisper:install',
  whisperProgress: 'whisper:progress',
  gigaamPlan: 'gigaam:plan',
  gigaamInstall: 'gigaam:install',
  gigaamCancel: 'gigaam:cancel',
  gigaamProgress: 'gigaam:progress',
  gigaamResult: 'gigaam:result',
  saveSttKey: 'secrets:save-stt-key',
  deleteSttKey: 'secrets:delete-stt-key',
  sttGetState: 'stt:get-state',
  sttTranscript: 'stt:transcript',
  sttState: 'stt:state',
  sttPartial: 'stt:partial',
  sttFinal: 'stt:final',
  sessionGetState: 'session:get-state',
  sessionStart: 'session:start',
  lessonUnsaved: 'lesson:unsaved',
  takeStartupNotice: 'app:take-startup-notice',
  saveErrorReport: 'report:save',
  sessionStop: 'session:stop',
  sessionExpand: 'session:expand',
  sessionCollapse: 'session:collapse',
  sessionSetAnswerOpen: 'session:set-answer-open',
  sessionSetPreview: 'session:set-preview',
  sessionCost: 'session:cost',
  sessionState: 'session:state',
  saveHotkeys: 'hotkeys:save',
  permissions: 'permissions:get',
  requestMicrophone: 'permissions:request-microphone',
  audioTest: 'audio:test',
  exportLesson: 'export:lesson',
  exportPickDir: 'export:pick-dir',
  clearHistory: 'data:clear-history',
  openWizard: 'wizard:open',
  wizardOpened: 'wizard:opened',
  historyCleared: 'data:history-cleared',
  interviewGetState: 'interview:get-state',
  interviewGenerate: 'interview:generate',
  interviewCancel: 'interview:cancel',
  interviewCopy: 'interview:copy',
  interviewState: 'interview:state',
  interviewChunk: 'interview:chunk',
} as const;
