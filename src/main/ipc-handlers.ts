import { ipcMain } from 'electron';
import { THEMES, UI_LANGUAGES, WIZARD_STEPS } from '../shared/appearance';
import { activeHotkeys } from './window-geometry';
import { HOTKEY_IDS, hotkeyDuplicates, normalizeAccelerator, type HotkeyId, type HotkeysChange, type HotkeysResult } from '../shared/hotkeys';
import type { ExportService, LessonLog } from './export-service';
import { runAudioTest } from './audio-test';
import { setLanguage } from '../renderer/strings';
import { IpcChannel, type ErrorReportResult, type ExportOutcome, type SessionStartResult, type StartupNotice, type InterviewGenerateResult, type NotesOpenResult, type NotesPosition, type PermissionState, type PermissionsInfo, type PublicSettings, type SaveKeyResult, type SettingsPatch, type OpenAiModelsResult } from '../shared/ipc';
import { isKnownModel, isOpenAiModelId } from '../shared/llm';
import { isAnswerSource } from '../shared/answer-source';
import type { AnswerRouter, PlanModels } from './answer-router';
import type { ChatgptAuth } from './chatgpt/auth';
import { CHATGPT_USAGE_URL } from '../shared/answer-source';
import { LlmError } from './hints/llm-provider';
import { isSttKeyProvider, isSttLanguage, isSttProvider, type SttKeyProvider } from '../shared/stt';
import { parseVocabulary } from '../shared/vocabulary';
import { MAX_ANSWER_INSTRUCTIONS, MAX_CONTEXT_LENGTH, sanitizeInterviewSettings } from '../shared/interview';
import { whisperModel as findWhisperModel } from '../shared/whisper';
import type { GigaamInstaller } from './stt/gigaam-install';
import type { WhisperInstaller } from './stt/whisper-install';
import type { AudioService } from './audio/audio-service';
import type { SttService } from './stt/stt-service';
import type { TranscriptStore } from './stt/transcript-store';
import type { InterviewService } from './interview/interview-service';
import { clampFontSize, clampTeleprompterSpeed } from '../shared/notes';
import type { CheckService } from './invisibility/check-service';
import type { NotesService } from './notes/notes-service';
import { pastedNoteName } from './notes/profile-note';
import type { SecretsService } from './secrets';
import type { CostMeter } from './session/cost-meter';
import type { SessionController } from './session/session-controller';
import type { Settings, SettingsService } from './settings';
import { WELCOME_VERSION } from './window-geometry';
import type { WindowManager } from './window-manager';

export type SttKeys = { for(provider: SttKeyProvider): SecretsService };

export function publicSettings(settings: SettingsService, secrets: SecretsService, sttKeys: SttKeys, defaultExportDir: string, router: Pick<AnswerRouter, 'view' | 'chatgptView'>): PublicSettings {
  const s = settings.get();
  return {
    answer: router.view(),
    chatgpt: router.chatgptView(),
    hasOpenAiKey: sttKeys.for('openai').hasApiKey(),
    ...(s.openaiModel === undefined ? {} : { openaiModel: s.openaiModel }),
    ...(s.chatgptModel === undefined ? {} : { chatgptModel: s.chatgptModel }),
    chatgptNoticeShown: s.chatgptNoticeShown === true,
    hotkeys: activeHotkeys(s),
    hotkeyOverrides: s.hotkeys,
    arrowHotkeys: s.arrowHotkeys,
    theme: s.theme,
    language: s.language,
    exportDir: s.exportDir ?? defaultExportDir,
    exportDirIsDefault: s.exportDir === undefined,
    wizardStep: s.wizardStep,
    ...(s.wizardStatus ? { wizardStatus: s.wizardStatus } : {}),
    damagedKeys: { anthropic: secrets.isDamaged(), deepgram: sttKeys.for('deepgram').isDamaged(), openai: sttKeys.for('openai').isDamaged() },
    model: s.model,
    answerInstructions: s.answerInstructions,
    hasApiKey: secrets.hasApiKey(),
    encryptionAvailable: secrets.encryptionAvailable(),
    hintBarDismissed: s.hintBarDismissed,
    welcomeShown: s.welcomeShown,
    activeTab: s.activeTab,
    fontSize: s.fontSize,
    teleprompterSpeed: s.teleprompterSpeed,
    systemAudio: s.systemAudio,
    sttLanguage: s.sttLanguage,
    hasSttKeys: { deepgram: sttKeys.for('deepgram').hasApiKey(), openai: sttKeys.for('openai').hasApiKey() },
    sttProvider: s.sttProvider,
    whisperModel: s.whisperModel,
    vocabulary: s.vocabulary.join('\n'),
    withScreen: s.withScreen,
    interview: s.interview,
    ...(s.micId === undefined ? {} : { micId: s.micId }),
    ...(s.systemDeviceId === undefined ? {} : { systemDeviceId: s.systemDeviceId }),
  };
}

const MAX_DEVICE_ID_LENGTH = 512;

function deviceIdPatch(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= MAX_DEVICE_ID_LENGTH ? value : undefined;
}

/** Данные из renderer не считаем верными: в настройки попадает только то, что прошло проверку. */
export function applyPatch(settings: SettingsService, patch: SettingsPatch): void {
  if (isKnownModel(patch.model)) settings.update({ model: patch.model });
  if (isAnswerSource(patch.answerSource)) settings.update({ answerSource: patch.answerSource });
  if (patch.openaiModel === null) settings.update({ openaiModel: undefined });
  else if (isOpenAiModelId(patch.openaiModel)) settings.update({ openaiModel: patch.openaiModel });
  if (patch.chatgptModel === null) settings.update({ chatgptModel: undefined });
  else if (isOpenAiModelId(patch.chatgptModel)) settings.update({ chatgptModel: patch.chatgptModel });
  if (patch.chatgptNoticeShown === true) settings.update({ chatgptNoticeShown: true });
  applyInterviewPatch(settings, patch.interview);
  if (typeof patch.answerInstructions === 'string') {
    // Перенесённое из предметов длиннее предела не обрезается: такой текст можно только сократить.
    const limit = Math.max(MAX_ANSWER_INSTRUCTIONS, settings.get().answerInstructions.length);
    const text = patch.answerInstructions.slice(0, limit);
    settings.update({ answerInstructions: text.trim() === '' ? undefined : text });
  }
  if (typeof patch.withScreen === 'boolean') settings.update({ withScreen: patch.withScreen });
  if (THEMES.includes(patch.theme as never)) settings.update({ theme: patch.theme });
  if (UI_LANGUAGES.includes(patch.language as never)) settings.update({ language: patch.language });
  if (patch.exportDir === null) settings.update({ exportDir: undefined });
  else if (typeof patch.exportDir === 'string' && patch.exportDir.trim() !== '' && patch.exportDir.length <= MAX_DEVICE_ID_LENGTH) settings.update({ exportDir: patch.exportDir });
  if (patch.wizardStatus === null) settings.update({ wizardStatus: undefined, wizardStep: 0 });
  else if (patch.wizardStatus === 'skipped' || patch.wizardStatus === 'done') settings.update({ wizardStatus: patch.wizardStatus });
  if (typeof patch.wizardStep === 'number' && Number.isInteger(patch.wizardStep)) settings.update({ wizardStep: Math.min(WIZARD_STEPS - 1, Math.max(0, patch.wizardStep)) });
  if (typeof patch.hintBarDismissed === 'boolean') settings.update({ hintBarDismissed: patch.hintBarDismissed });
  if (patch.welcomeShown === true) settings.update({ welcomeVersion: WELCOME_VERSION });
  if (patch.welcomeShown === false) settings.update({ welcomeVersion: undefined });
  if (patch.activeTab === 'notes' || patch.activeTab === 'hints') settings.update({ activeTab: patch.activeTab });
  if (typeof patch.fontSize === 'number') settings.update({ fontSize: clampFontSize(patch.fontSize) });
  if (typeof patch.teleprompterSpeed === 'number') settings.update({ teleprompterSpeed: clampTeleprompterSpeed(patch.teleprompterSpeed) });
  if (patch.micId !== undefined) settings.update({ micId: deviceIdPatch(patch.micId) });
  if (typeof patch.systemAudio === 'boolean') settings.update({ systemAudio: patch.systemAudio });
  if (patch.systemDeviceId !== undefined) settings.update({ systemDeviceId: deviceIdPatch(patch.systemDeviceId) });
  if (isSttLanguage(patch.sttLanguage)) settings.update({ sttLanguage: patch.sttLanguage });
  if (isSttProvider(patch.sttProvider)) settings.update({ sttProvider: patch.sttProvider });
  if (typeof patch.whisperModel === 'string') settings.update({ whisperModel: findWhisperModel(patch.whisperModel).id });
  if (typeof patch.vocabulary === 'string') {
    const terms = parseVocabulary(patch.vocabulary);
    settings.update({ vocabulary: terms.length > 0 ? terms : undefined });
  }
}

/** Слияние с текущими, затем та же очистка, что у файла: зажим паузы, лишние поля уходят. undefined в патче поле не стирает. */
function applyInterviewPatch(settings: SettingsService, patch: unknown): void {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return;
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  settings.update({ interview: sanitizeInterviewSettings({ ...settings.get().interview, ...defined }) });
}

/** Что из настроек меняет соединение с провайдером: тогда источники переоткрываются. */
function speechFingerprint(s: Settings): string {
  // Язык важен только GigaAM: смена на русский снимает ошибку сразу. У остальных он действует со следующего «Слушать».
  return JSON.stringify([s.sttProvider, s.whisperModel, s.vocabulary, s.sttProvider === 'gigaam' ? s.sttLanguage : '']);
}

/** «Слушать»: кнопка и хоткей идут сюда же. Источники берутся из настроек. */
export async function toggleListening(audio: AudioService, settings: SettingsService, on?: boolean): Promise<void> {
  const phase = audio.state().phase;
  // Источник с ошибкой при «вкл» запускается заново; переключатель из ошибки включает, а не выключает.
  const running = phase === 'listening' || phase === 'reconnecting' || phase === 'starting';
  if (on ?? !running) {
    const { micId, systemAudio, systemDeviceId } = settings.get();
    await audio.start({ system: systemAudio, ...(micId === undefined ? {} : { micId }), ...(systemDeviceId === undefined ? {} : { systemDeviceId }) });
  } else {
    await audio.stop();
  }
}

function permissionState(value: string): PermissionState {
  return value === 'granted' || value === 'denied' || value === 'not-determined' || value === 'restricted' ? value : 'unknown';
}

/** Рассматривает присланное как набор «действие → комбинация». Всё, что не комбинация, отвергает целиком. */
export function planHotkeys(change: unknown): { ok: true; overrides: Record<string, string>; arrows: boolean } | { ok: false; error: 'invalid'; ids: HotkeyId[] } {
  const source = typeof change === 'object' && change !== null ? (change as Partial<HotkeysChange>) : {};
  const bindings = typeof source.bindings === 'object' && source.bindings !== null ? source.bindings : {};
  const overrides: Record<string, string> = {};
  const invalid: HotkeyId[] = [];
  for (const id of HOTKEY_IDS) {
    const value = (bindings as Record<string, unknown>)[id];
    if (value === undefined) continue;
    if (value === '') overrides[id] = '';
    else if (typeof value === 'string' && normalizeAccelerator(value)) overrides[id] = normalizeAccelerator(value) as string;
    else invalid.push(id);
  }
  if (invalid.length > 0) return { ok: false, error: 'invalid', ids: invalid };
  return { ok: true, overrides, arrows: source.arrows !== false };
}

export function registerIpcHandlers(deps: {
  windows: WindowManager;
  check: CheckService;
  interview: InterviewService;
  answerRouter: AnswerRouter & PlanModels;
  /** Вход через подписку ChatGPT: токены не покидают его, окну — только состояние. */
  chatgpt: ChatgptAuth;
  /** Системный браузер через проверку адреса (chatgpt/external.ts). */
  openExternal(url: string): Promise<void>;
  settings: SettingsService;
  secrets: SecretsService;
  notes: NotesService;
  /** Выбор файла: системный диалог, в тестах подменяется. null — отказ. */
  notesPicker: { pick(): Promise<string | null> };
  /** Папка конспектов, которые создаёт программа («Вставить текст»). */
  notesDir: string;
  audio: AudioService;
  stt: SttService;
  sttKeys: SttKeys;
  whisper: WhisperInstaller;
  gigaam: GigaamInstaller;
  transcript: TranscriptStore;
  session: SessionController;
  meter: CostMeter;
  defaultExportDir: string;
  /** Снять свои хоткеи и занять заново по настройкам. Возвращает комбинации, которые не отдала система. */
  applyHotkeys(): string[];
  exporter: ExportService;
  lessonLog: LessonLog;
  /** Диалог выбора папки: системный, в тестах подменяется. */
  exportPicker: { pick(): Promise<string | null> };
  permission(kind: 'microphone' | 'screen'): string;
  askMicrophone(): Promise<boolean>;
  clearLesson(): void;
  /** После смены языка или темы: значок, окна. */
  onViewChanged(): void;
  /** Сообщение после запуска: отдаётся один раз. */
  takeStartupNotice(): StartupNotice | null;
  /** Собрать отчёт и сохранить через диалог; в сеть ничего не уходит. */
  saveErrorReport(): Promise<ErrorReportResult>;
  /** Ответ окну «есть ли несохранённый урок». Отдельным объектом: тест подменяет его, чтобы воспроизвести гонку. */
  lessonCheck: { unsaved(): boolean };
}): void {
  const { windows, check, interview, answerRouter, chatgpt, settings, secrets, notes, notesPicker, audio, stt, sttKeys, whisper, gigaam, transcript, session, meter, defaultExportDir, applyHotkeys, exporter, lessonLog, exportPicker, clearLesson, onViewChanged } = deps;
  const publish = (): PublicSettings => {
    const next = publicSettings(settings, secrets, sttKeys, defaultExportDir, answerRouter);
    windows.send(IpcChannel.settingsChanged, next);
    return next;
  };
  ipcMain.handle(IpcChannel.getWindowState, () => windows.getState());
  ipcMain.handle(IpcChannel.setOpacity, (_event, percent: unknown) => windows.setOpacity(percent));
  ipcMain.handle(IpcChannel.hideWindow, () => windows.hide());
  ipcMain.handle(IpcChannel.runCheck, () => check.run());
  ipcMain.handle(IpcChannel.getLastCheck, () => check.last());

  ipcMain.handle(IpcChannel.interviewGetState, () => interview.state());
  ipcMain.handle(IpcChannel.interviewGenerate, (_event, request: unknown): InterviewGenerateResult => {
    const body = typeof request === 'object' && request !== null ? (request as Record<string, unknown>) : {};
    const variant = body.variant === 'retry' || body.variant === 'shorter' || body.variant === 'longer' ? body.variant : undefined;
    // Вопрос из поля длиннее 4000 знаков — не вопрос, а вставленный текст: обрезаем, как любое поле.
    const question = typeof body.question === 'string' ? body.question.slice(0, MAX_CONTEXT_LENGTH) : undefined;
    const result = interview.generate(variant ? { variant } : question !== undefined ? { question } : {});
    if ('answerId' in result) {
      // Окно видно, полоска раскрывает ответ, фокус остаётся у созвона.
      windows.ensureVisible();
      session.answerStarted();
      if (windows.isCompact()) windows.releaseFocusIfHeld();
    } else if (result.refused === 'welcome') windows.ensureVisible();
    return result;
  });
  ipcMain.handle(IpcChannel.interviewCancel, () => interview.cancel());
  ipcMain.handle(IpcChannel.interviewCopy, () => interview.copy());

  ipcMain.handle(IpcChannel.focusInput, () => windows.focusInput());
  ipcMain.handle(IpcChannel.releaseFocus, () => windows.releaseFocus());
  ipcMain.handle(IpcChannel.openSettings, () => windows.openSettings());
  ipcMain.handle(IpcChannel.closeSettings, () => windows.closeSettings());

  ipcMain.handle(IpcChannel.getSettings, () => publicSettings(settings, secrets, sttKeys, defaultExportDir, answerRouter));
  ipcMain.handle(IpcChannel.setSettings, (_event, patch: SettingsPatch) => {
    const before = speechFingerprint(settings.get());
    const viewBefore = settings.get().language;
    const sourceBefore = settings.get().answerSource;
    if (patch && typeof patch === 'object') applyPatch(settings, patch);
    // Источник сменили во время ответа: идущий ответ отменяется, следующий пойдёт через новый (R11.1).
    if (settings.get().answerSource !== sourceBefore) interview.cancel();
    // Провайдер, модель или словарь поменялись: следующее соединение уже с ними, перезапуск не нужен.
    if (speechFingerprint(settings.get()) !== before) stt.keysChanged();
    if (settings.get().language !== viewBefore) {
      setLanguage(settings.get().language);
      onViewChanged();
    }
    return publish();
  });
  ipcMain.handle(IpcChannel.saveApiKey, (_event, key: unknown): SaveKeyResult => {
    if (typeof key !== 'string') return { ok: false, error: 'invalid-key' };
    const error = secrets.setApiKey(key);
    publish();
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle(IpcChannel.deleteApiKey, () => {
    secrets.deleteApiKey();
    publish();
  });
  // Ключ OpenAI для ответов — тот же файл, что для распознавания: распознавание тоже узнаёт о новом ключе.
  ipcMain.handle(IpcChannel.saveOpenAiKey, (_event, key: unknown): SaveKeyResult => {
    if (typeof key !== 'string') return { ok: false, error: 'invalid-key' };
    const error = sttKeys.for('openai').setApiKey(key);
    if (error) return { ok: false, error };
    stt.keysChanged();
    publish();
    return { ok: true };
  });
  ipcMain.handle(IpcChannel.deleteOpenAiKey, () => {
    sttKeys.for('openai').deleteApiKey();
    stt.keysChanged();
    publish();
  });
  // Состояние входа меняется и без окна (обновление токена истекло): оба окна узнают сразу.
  chatgpt.onChange((view) => {
    // Выход или другой аккаунт: модель прежнего у нового может не быть — снова «по умолчанию» из его списка.
    if (answerRouter.syncChatgptAccount()) settings.update({ chatgptModel: undefined });
    windows.send(IpcChannel.chatgptAuth, view);
    windows.sendToSettings(IpcChannel.chatgptAuth, view);
    publish();
  });
  ipcMain.handle(IpcChannel.chatgptSignIn, () => chatgpt.signIn());
  ipcMain.handle(IpcChannel.chatgptCancelSignIn, () => chatgpt.cancelSignIn());
  ipcMain.handle(IpcChannel.chatgptSignOut, async () => {
    // Ответ по подписке без входа не доживёт: отменяем сразу, как при смене источника.
    if (settings.get().answerSource === 'chatgpt') interview.cancel();
    await chatgpt.signOut();
  });
  ipcMain.handle(IpcChannel.chatgptModels, async (): Promise<OpenAiModelsResult> => {
    try {
      const { models, defaultModel } = await answerRouter.chatgptModels(new AbortController().signal);
      publish();
      return { ok: true, models, defaultModel };
    } catch (error) {
      return { ok: false, error: error instanceof LlmError ? error.code : 'network' };
    }
  });
  // Адрес зашит здесь: из окна в браузер уходит только эта страница.
  ipcMain.handle(IpcChannel.chatgptOpenUsage, () => deps.openExternal(CHATGPT_USAGE_URL).catch(() => undefined));
  ipcMain.handle(IpcChannel.openaiModels, async (): Promise<OpenAiModelsResult> => {
    try {
      const { models, defaultModel } = await answerRouter.openaiModels(new AbortController().signal);
      return { ok: true, models, defaultModel };
    } catch (error) {
      return { ok: false, error: error instanceof LlmError ? error.code : 'network' };
    }
  });

  ipcMain.handle(IpcChannel.saveHotkeys, (_event, change: unknown): HotkeysResult => {
    const plan = planHotkeys(change);
    if (!plan.ok) return plan;
    const candidate = activeHotkeys({ hotkeys: plan.overrides, arrowHotkeys: plan.arrows });
    const duplicates = hotkeyDuplicates(candidate);
    if (duplicates.length > 0) return { ok: false, error: 'duplicate', ids: duplicates.flat() };
    settings.update({ hotkeys: plan.overrides, arrowHotkeys: plan.arrows });
    const failed = new Set(applyHotkeys());
    const busy = HOTKEY_IDS.filter((id) => candidate[id] !== '' && failed.has(candidate[id]));
    publish();
    return { ok: true, busy };
  });

  ipcMain.handle(IpcChannel.permissions, (): PermissionsInfo => ({
    platform: process.platform,
    microphone: permissionState(deps.permission('microphone')),
    screen: process.platform === 'darwin' ? permissionState(deps.permission('screen')) : 'granted',
  }));
  ipcMain.handle(IpcChannel.requestMicrophone, async (): Promise<PermissionsInfo> => {
    // Система покажет свой запрос сама и только если ещё не спрашивала; решение остаётся за пользователем.
    if (deps.permission('microphone') === 'not-determined') await deps.askMicrophone();
    return {
      platform: process.platform,
      microphone: permissionState(deps.permission('microphone')),
      screen: process.platform === 'darwin' ? permissionState(deps.permission('screen')) : 'granted',
    };
  });
  ipcMain.handle(IpcChannel.audioTest, () => runAudioTest({ audio, start: () => toggleListening(audio, settings, true) }));

  ipcMain.handle(IpcChannel.exportLesson, (): ExportOutcome => {
    const current = settings.get();
    const result = exporter.exportLesson(current.exportDir ?? defaultExportDir);
    return result;
  });
  ipcMain.handle(IpcChannel.exportPickDir, async () => {
    const dir = await exportPicker.pick();
    if (dir === null) return null;
    settings.update({ exportDir: dir });
    publish();
    return dir;
  });
  ipcMain.handle(IpcChannel.clearHistory, () => {
    clearLesson();
    lessonLog.clear();
    windows.send(IpcChannel.historyCleared, undefined);
  });
  ipcMain.handle(IpcChannel.openWizard, () => {
    // Мастер живёт в основном окне: настройки закрываются, окно показывается без кражи фокуса.
    windows.closeSettings();
    windows.ensureVisible();
    windows.send(IpcChannel.wizardOpened, undefined);
  });

  ipcMain.handle(IpcChannel.notesState, () => notes.state());
  ipcMain.handle(IpcChannel.notesPickFile, async (): Promise<NotesOpenResult> => {
    const path = await notesPicker.pick();
    return path === null ? { ok: false, error: 'cancelled' } : notes.open(path);
  });
  ipcMain.handle(IpcChannel.notesOpenRecent, (_event, path: unknown): NotesOpenResult => (typeof path === 'string' ? notes.openRecent(path) : { ok: false, error: 'missing' }));
  ipcMain.handle(IpcChannel.notesNewText, (): NotesOpenResult => notes.create(deps.notesDir, pastedNoteName(new Date())));
  ipcMain.handle(IpcChannel.notesRecent, () => notes.recent());
  ipcMain.handle(IpcChannel.notesEdit, (_event, text: unknown) => {
    if (typeof text === 'string') notes.edit(text);
  });
  ipcMain.handle(IpcChannel.notesSetEditing, (_event, editing: unknown) => {
    if (typeof editing === 'boolean') notes.setEditing(editing);
  });
  ipcMain.handle(IpcChannel.notesSetPosition, (_event, position: NotesPosition) => notes.setPosition(position));
  ipcMain.handle(IpcChannel.notesToggleMark, (_event, key: unknown) => {
    if (typeof key === 'string') notes.toggleMark(key);
  });
  ipcMain.handle(IpcChannel.notesResolveConflict, (_event, choice: unknown) => {
    if (choice === 'mine' || choice === 'disk') notes.resolveConflict(choice);
  });

  ipcMain.handle(IpcChannel.audioDevices, () => audio.listDevices());
  ipcMain.handle(IpcChannel.audioGetState, () => audio.state());
  ipcMain.handle(IpcChannel.audioToggle, async (_event, on: unknown) => {
    await toggleListening(audio, settings, typeof on === 'boolean' ? on : undefined);
    return audio.state();
  });

  ipcMain.handle(IpcChannel.saveSttKey, (_event, provider: unknown, key: unknown): SaveKeyResult => {
    if (!isSttKeyProvider(provider) || typeof key !== 'string') return { ok: false, error: 'invalid-key' };
    const error = sttKeys.for(provider).setApiKey(key);
    if (error) return { ok: false, error };
    stt.keysChanged();
    publish();
    return { ok: true };
  });
  ipcMain.handle(IpcChannel.deleteSttKey, (_event, provider: unknown) => {
    if (!isSttKeyProvider(provider)) return;
    sttKeys.for(provider).deleteApiKey();
    stt.keysChanged();
    publish();
  });
  ipcMain.handle(IpcChannel.whisperPlan, () => whisper.plan());
  ipcMain.handle(IpcChannel.whisperInstall, async (_event, request: unknown) => {
    const body = typeof request === 'object' && request !== null ? (request as Record<string, unknown>) : {};
    const result = await whisper.install({
      ...(typeof body.engineUrl === 'string' ? { engineUrl: body.engineUrl } : {}),
      ...(typeof body.modelUrl === 'string' ? { modelUrl: body.modelUrl } : {}),
    });
    // Движок или модель появились: источник, остановившийся на «нет движка», пробуем снова.
    if (result.ok) stt.keysChanged();
    return result;
  });
  ipcMain.handle(IpcChannel.gigaamPlan, () => gigaam.plan());
  ipcMain.handle(IpcChannel.gigaamInstall, async (_event, request: unknown) => {
    const body = typeof request === 'object' && request !== null ? (request as Record<string, unknown>) : {};
    const result = await gigaam.install(typeof body.url === 'string' ? { url: body.url } : {});
    // Модель появилась: источник, остановившийся на «нет модели», пробуем снова.
    if (result.ok) stt.keysChanged();
    return result;
  });
  ipcMain.handle(IpcChannel.gigaamCancel, () => gigaam.cancel());
  ipcMain.handle(IpcChannel.sttGetState, () => stt.state());
  ipcMain.handle(IpcChannel.sttTranscript, () => transcript.all());

  ipcMain.handle(IpcChannel.sessionGetState, () => session.state());
  ipcMain.handle(IpcChannel.sessionStart, async (_event, discard: unknown) => {
    // Новый сеанс стирает урок. Неэкспортированный — только по явному «Не сохранять» из окна, никогда молча.
    if (!session.state().active && exporter.unsaved() && discard !== true) return { ...session.state(), refused: 'unsaved' } satisfies SessionStartResult;
    await session.start();
    return session.state();
  });
  ipcMain.handle(IpcChannel.lessonUnsaved, () => deps.lessonCheck.unsaved());
  ipcMain.handle(IpcChannel.takeStartupNotice, () => deps.takeStartupNotice());
  ipcMain.handle(IpcChannel.saveErrorReport, () => deps.saveErrorReport());
  ipcMain.handle(IpcChannel.sessionStop, async () => {
    await session.stop();
    return session.state();
  });
  ipcMain.handle(IpcChannel.sessionExpand, () => {
    session.expand();
    return session.state();
  });
  ipcMain.handle(IpcChannel.sessionCollapse, () => {
    session.collapse();
    return session.state();
  });
  ipcMain.handle(IpcChannel.sessionSetAnswerOpen, (_event, open: unknown) => {
    if (typeof open === 'boolean') session.setAnswerOpen(open);
  });
  ipcMain.handle(IpcChannel.sessionSetPreview, (_event, has: unknown) => {
    if (typeof has === 'boolean') session.setPreview(has);
  });
  ipcMain.handle(IpcChannel.sessionCost, () => meter.state());
}
