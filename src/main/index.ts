import { writeFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, Menu, safeStorage, screen, systemPreferences, utilityProcess } from 'electron';
import { HOTKEY_IDS, type HotkeyId } from '../shared/hotkeys';
import { createExportService, createLessonLog } from './export-service';
import { setLanguage, strings } from '../renderer/strings';
import { IpcChannel, type CheckResult, type ErrorReportResult, type StartupNotice } from '../shared/ipc';
import { buildErrorReport, reportFileName } from './error-report';
import { createJournal, describeError, formatConsoleArgs, installJournal, journal, type Journal } from './journal';
import { sttDegraded } from '../shared/stt';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../shared/audio';
import { composeSystemPrompt, maxTokensFor } from '../shared/llm';
import type { SttEvent } from '../shared/stt';
import { NOTES_EXTENSIONS } from '../shared/notes';
import { createAudioService, type AudioDeps, type VoiceEvent } from './audio/audio-service';
import { createCaptureWindow } from './audio/capture-window';
import { loadNativeSystemAudio } from './audio/native-system-audio';
import { createLevelGate } from './audio/pcm';
import { createVad } from './audio/vad';
import { createAnthropicProvider, resolveApiBase } from './hints/anthropic-provider';
import { createHintService, type HintDeps } from './hints/hint-service';
import { createDialogueManager, sourceSpeakerResolver } from './interview/dialogue-manager';
import { createInterviewService } from './interview/interview-service';
import { HotkeyService, INERT_SHORTCUTS } from './hotkey-service';
import { captureDisplay, requestScreenPermissionOnce, screenPermission } from './invisibility/capture';
import { createCheckService, type CheckDeps } from './invisibility/check-service';
import { activeProfile, registerIpcHandlers, toggleListening } from './ipc-handlers';
import { createNotesService } from './notes/notes-service';
import { createScreenService, type ScreenDeps } from './screen-service';
import { createProviderSecrets, createSecrets } from './secrets';
import { lockDownSession } from './security';
import { createAutoHint } from './session/auto-hint';
import { createCostMeter } from './session/cost-meter';
import { createSessionController, type SessionController } from './session/session-controller';
import { createSettings } from './settings';
import { activeHotkeys } from './window-geometry';
import { createDeepgramProvider, resolveSttBase } from './stt/deepgram';
import { createOpenAiProvider, resolveOpenAiBase } from './stt/openai';
import { createGigaamProvider } from './stt/gigaam';
import { createGigaamEngine, type GigaamChild } from './stt/gigaam-engine';
import { createGigaamInstaller, gigaamModelDir } from './stt/gigaam-install';
import { createWhisperProvider, spawnRun } from './stt/whisper';
import { createWhisperInstaller } from './stt/whisper-install';
import { isSttKeyProvider, type SttProviderName } from '../shared/stt';
import { GIGAAM_MODEL, type GigaamSource } from '../shared/gigaam';
import { createSttService } from './stt/stt-service';
import { createTranscriptStore } from './stt/transcript-store';
import { loadRunEnabled, seamEnabled } from './seam-flag';
import { AppTray, trayMenuItems, type TrayActions } from './tray';
import { WindowManager } from './window-manager';

/** Что выбрал пользователь, когда неэкспортированный урок мог пропасть. */
export type LessonChoice = 'save' | 'discard' | 'cancel';

/** Ошибки и падения — в локальный журнал. Только коды и короткие сообщения: текст урока сюда не передаётся. */
function hookDiagnostics(sink: Journal): void {
  const originalError = console.error.bind(console);
  for (const level of ['error', 'warn'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      sink.log(level, 'main', 'console', formatConsoleArgs(args));
    };
  }
  // Monitor только наблюдает: поведение Electron при необработанном исключении не меняется.
  process.on('uncaughtExceptionMonitor', (error) => {
    const { code, message } = describeError(error);
    sink.log('error', 'process', 'uncaught-exception', `${code} ${message}`);
    sink.flushSync();
  });
  process.on('unhandledRejection', (reason) => {
    const { code, message } = describeError(reason);
    originalError('Необработанное отклонение промиса', code);
    sink.log('error', 'process', 'unhandled-rejection', `${code} ${message}`);
  });
  app.on('render-process-gone', (_event, _contents, details) => sink.log('error', 'window', 'render-process-gone', `${details.reason} exit=${details.exitCode}`));
  app.on('child-process-gone', (_event, details) => {
    // Плановая выгрузка движка речи после «Стоп» — не ошибка.
    const planned = details.reason === 'killed' || details.reason === 'clean-exit';
    sink.log(planned ? 'info' : 'error', 'process', 'child-process-gone', `${details.type} ${details.serviceName ?? ''} ${details.reason} exit=${details.exitCode}`);
  });
}

async function main(): Promise<void> {
  const platform = process.platform;
  app.dock?.hide();
  await app.whenReady();
  Menu.setApplicationMenu(null);
  lockDownSession();
  const journalSink = createJournal({ dir: join(app.getPath('userData'), 'logs'), home: homedir() });
  installJournal(journalSink);
  hookDiagnostics(journalSink);
  journal.info('app', 'start', `${app.getVersion()} ${platform} ${process.arch}`);

  let tray: AppTray | null = null;
  let session: SessionController | null = null;
  // Нагрузочный прогон идёт, пока пользователь работает: без хоткеев, значка, самопроверки и видимого окна.
  const loadRun = __LP_SEAM__ && loadRunEnabled(process.env, app.isPackaged);
  const shortcuts = loadRun ? INERT_SHORTCUTS : globalShortcut;
  const settings = createSettings();
  setLanguage(settings.get().language);
  const recovery = settings.recovery();
  let startupNotice: StartupNotice | null = recovery === 'restored' ? 'settings-restored' : recovery === 'reset' ? 'settings-reset' : null;
  const secrets = createSecrets(safeStorage, join(app.getPath('userData'), 'api-key.enc'));
  const windows = new WindowManager({
    settings,
    platform,
    preloadPath: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
    rendererDir: fileURLToPath(new URL('../renderer', import.meta.url)),
    onChange: () => {
      tray?.refresh();
      session?.syncEscape();
    },
    inert: loadRun,
  });

  // Тестовый запуск: самопроверка по умолчанию не снимает настоящий экран (пользователь работает за этим же компьютером).
  // Настоящий захват включает только тест, который проверяет сам захват: seam.setRealCapture(true).
  // В сборке для упаковки __LP_SEAM__ равно false: ветка и сам модуль шва в пакет не попадают.
  const seamModule = __LP_SEAM__ && seamEnabled(process.env, app.isPackaged) ? await import('./test-seam') : null;
  const e2e = seamModule !== null;
  const checkDeps: CheckDeps = {
    window: windows,
    platform,
    release: release(),
    permission: e2e ? () => 'granted' : screenPermission,
    requestPermission: e2e ? undefined : requestScreenPermissionOnce,
    capture: seamModule ? seamModule.blackFrame : captureDisplay,
    onResult: (result) => {
      if (result.status !== 'protected' && result.status !== 'checking') journal.warn('check', result.reason, result.status);
      windows.sendCheckResult(result);
    },
  };
  const check = createCheckService(checkDeps);

  const screenDeps: ScreenDeps = {
    permission: screenPermission,
    getSources: (thumbnailSize) => desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false }),
    primaryDisplay: () => screen.getPrimaryDisplay(),
  };
  const meter = createCostMeter();
  // Весь урок целиком для экспорта: расшифровка в TranscriptStore держит только последние 30 минут.
  const lessonLog = createLessonLog();
  // Один провайдер и один захват на оба режима: урок и собеседование различаются запросом, а не каналом к Claude.
  const llmProvider = createAnthropicProvider({ baseUrl: resolveApiBase(process.env, app.isPackaged) });
  const captureScreen = () => windows.keepingBounds(() => createScreenService(screenDeps).capturePrimary());
  const hintDeps: HintDeps = {
    provider: llmProvider,
    getApiKey: () => secrets.getApiKey(),
    capture: captureScreen,
    warningSeen: () => settings.get().welcomeShown,
    options: () => {
      const s = settings.get();
      const profile = activeProfile(s);
      return { model: s.model, systemPrompt: composeSystemPrompt(profile), maxTokens: maxTokensFor(profile.length) };
    },
    context: () => ({
      notesExcerpt: notes.excerpt(),
      replicas: transcript.recent(settings.get().replicaCount).map(({ speaker, text }) => ({ speaker, text })),
    }),
    studentQuestion: () => transcript.lastStudentQuestion()?.text ?? null,
    onUsage: (model, usage) => meter.addUsage(model, usage),
    events: {
      started: (hint) => {
        // Автоподсказка ничего не показывает сама: скрытое окно остаётся скрытым, полоска не раскрывается.
        if (hint.origin !== 'auto') {
          windows.ensureVisible();
          session?.answerStarted();
          if (windows.isCompact()) windows.releaseFocusIfHeld();
        }
        lessonLog.syncHints(hints.history());
        windows.send(IpcChannel.hintStarted, hint);
      },
      screen: (screen) => {
        if (!screen.withScreen) journal.warn('screen', screen.screenSkipped);
        lessonLog.syncHints(hints.history());
        windows.send(IpcChannel.hintScreen, screen);
      },
      chunk: (chunk) => windows.send(IpcChannel.hintChunk, chunk),
      done: (done) => {
        lessonLog.syncHints(hints.history());
        windows.send(IpcChannel.hintDone, done);
      },
      error: (failure) => {
        // Только код: текст вопроса и ответа в журнал не идёт.
        journal.warn('hints', failure.error.code);
        lessonLog.syncHints(hints.history());
        windows.send(IpcChannel.hintError, failure);
      },
    },
  };
  const hints = createHintService(hintDeps);

  const notes = createNotesService({
    settings,
    recoveryPath: join(app.getPath('userData'), 'notes-recovery.json'),
    onState: (state) => windows.send(IpcChannel.notesChanged, state),
  });
  notes.restore();
  const notesPicker = {
    pick: () =>
      windows.aroundDialog(async () => {
        const result = await dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [{ name: strings.notes.fileFilter, extensions: [...NOTES_EXTENSIONS] }],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      }),
  };

  // В упаковке модель и нативный модуль лежат в ресурсах приложения, рядом с app.asar.
  const nativePath = app.isPackaged ? join(process.resourcesPath, 'native', 'system-audio.node') : join(app.getAppPath(), 'native', 'build', 'system-audio.node');
  const modelPath = app.isPackaged ? join(process.resourcesPath, 'vad', 'silero_vad.onnx') : join(app.getAppPath(), 'resources', 'vad', 'silero_vad.onnx');
  let nativeSystem: ReturnType<typeof loadNativeSystemAudio> | undefined;
  const audioDeps: AudioDeps = {
    platform,
    capture: createCaptureWindow({
      platform,
      preloadPath: fileURLToPath(new URL('../preload/capture.cjs', import.meta.url)),
      rendererDir: fileURLToPath(new URL('../renderer', import.meta.url)),
    }),
    systemAudio: () => (nativeSystem ??= platform === 'darwin' ? loadNativeSystemAudio(nativePath) : null),
    permission: (kind) => systemPreferences.getMediaAccessStatus(kind),
    askMicrophone: () => systemPreferences.askForMediaAccess('microphone'),
    createVad: () => createVad({ modelPath }),
  };
  const audio = createAudioService(audioDeps);
  const sttBase = resolveSttBase(process.env, app.isPackaged);
  const openAiBase = resolveOpenAiBase(process.env, app.isPackaged);
  const sttKeys = createProviderSecrets(safeStorage, app.getPath('userData'));
  // Движок и модели whisper.cpp лежат в папке данных; ставятся только с согласия пользователя.
  const whisperDir = join(app.getPath('userData'), 'whisper');
  const whisper = createWhisperInstaller({
    dir: whisperDir,
    platform,
    arch: process.arch,
    modelId: () => settings.get().whisperModel,
    fetch: (input, init) => fetch(input, init),
    run: spawnRun,
    progress: (progress) => windows.sendToSettings(IpcChannel.whisperProgress, progress),
  });
  // Модель GigaAM тоже лежит в папке данных и скачивается только с согласия; источник подменяет только тестовый шов.
  const gigaamDir = join(app.getPath('userData'), 'gigaam');
  let gigaamSource: GigaamSource = GIGAAM_MODEL;
  const gigaamEngine = createGigaamEngine({
    // Отдельный процесс: распознавание не задерживает хоткеи, а падение модели не роняет приложение.
    spawn: () => utilityProcess.fork(fileURLToPath(new URL('./gigaam-worker.js', import.meta.url)), [], { serviceName: 'Lesson Prompter Speech', stdio: 'ignore' }) as unknown as GigaamChild,
    modelDir: () => gigaamModelDir(gigaamDir, gigaamSource),
  });
  // Загрузку начинают и из настроек, и из мастера в основном окне: ход и итог видят оба.
  const toSpeechWindows = (channel: string, payload: unknown) => {
    windows.send(channel, payload);
    windows.sendToSettings(channel, payload);
  };
  const gigaamInstaller = createGigaamInstaller({
    dir: gigaamDir,
    source: () => gigaamSource,
    fetch: (input, init) => fetch(input, init),
    run: spawnRun,
    progress: (progress) => toSpeechWindows(IpcChannel.gigaamProgress, progress),
    finished: (result) => toSpeechWindows(IpcChannel.gigaamResult, result),
    engineFailing: () => gigaamEngine.failing(),
    onInstalled: () => gigaamEngine.resetFailures(),
  });
  const sttProvider = (): SttProviderName => settings.get().sttProvider;
  const transcript = createTranscriptStore();
  const stt = createSttService({
    // Читается при каждом соединении: смена провайдера в настройках действует без перезапуска.
    createProvider: () => {
      const name = sttProvider();
      if (name === 'openai') return createOpenAiProvider({ baseUrl: openAiBase });
      if (name === 'whisper') return createWhisperProvider({ dir: whisperDir, modelId: () => settings.get().whisperModel });
      if (name === 'gigaam') return createGigaamProvider({ engine: gigaamEngine, modelReady: () => gigaamInstaller.ready() });
      return createDeepgramProvider({ baseUrl: sttBase });
    },
    // У локального движка ключа нет: пустая строка отличается от «ключа нет» (null).
    getKey: () => {
      const name = sttProvider();
      return isSttKeyProvider(name) ? sttKeys.for(name).getApiKey() : '';
    },
    hasKey: () => {
      const name = sttProvider();
      return !isSttKeyProvider(name) || sttKeys.for(name).hasApiKey();
    },
    language: () => settings.get().sttLanguage,
    provider: sttProvider,
    vocabulary: () => activeProfile(settings.get()).vocabulary ?? [],
  });
  const FRAMES_PER_SECOND = Math.round(SAMPLE_RATE / FRAME_SAMPLES);
  let speechFrames = 0;
  audio.onFrame(({ source, pcm, ts }) => {
    stt.push(source, { pcm, ts });
    // Сюда доходит только то, что пропустил детектор речи: это и уходит на распознавание. Настройки здесь не читаются.
    if (++speechFrames >= FRAMES_PER_SECOND) {
      const speech = stt.state();
      if (speech.hasKey) meter.addSpeech((speechFrames * FRAME_SAMPLES) / SAMPLE_RATE, stt.speechLanguage(), speech.provider);
      speechFrames = 0;
    }
  });
  const audioErrors: Record<'teacher' | 'student', string | undefined> = { teacher: undefined, student: undefined };
  audio.onState((state) => {
    for (const source of ['teacher', 'student'] as const) {
      const error = state[source].error;
      if (error !== audioErrors[source] && error) journal.warn('audio', error, source);
      audioErrors[source] = error;
    }
    // Новое «Слушать» снова пробует модель: сбой мог быть разовым. До него настройки честно показывают, что модель не загрузилась.
    if (state.phase === 'starting') gigaamEngine.resetFailures();
    windows.send(IpcChannel.audioState, state);
    stt.setSourceActive('teacher', state.teacher.status === 'listening');
    stt.setSourceActive('student', state.student.status === 'listening');
  });
  const levelGate = createLevelGate();
  audio.onLevel((level) => {
    const next = levelGate(level);
    if (next) windows.send(IpcChannel.audioLevel, next);
  });
  let reconnecting = false;
  const sttErrors: Record<'teacher' | 'student', string | undefined> = { teacher: undefined, student: undefined };
  stt.onState((state) => {
    for (const source of ['teacher', 'student'] as const) {
      const error = state[source].error;
      if (error !== sttErrors[source] && error) journal.warn('stt', error, `${source} ${state.provider}`);
      sttErrors[source] = error;
    }
    windows.send(IpcChannel.sttState, state);
    const next = sttDegraded(state);
    if (next === reconnecting) return;
    reconnecting = next;
    audio.setReconnecting(next);
  });
  stt.onPartial((event) => windows.send(IpcChannel.sttPartial, event));
  const autoHint = createAutoHint({
    enabled: () => settings.get().autoHint,
    sessionActive: () => session?.state().active ?? false,
    now: () => Date.now(),
    request: (question) => hints.requestAuto(question),
  });
  // Часы с дробными мс в эпохе Date.now: VAD и распознавание ставят метки по Date.now, а разбор вопроса длится доли мс.
  const preciseNow = () => performance.timeOrigin + performance.now();
  const dialogue = createDialogueManager({
    now: preciseNow,
    endPauseMs: () => settings.get().interview.endPauseMs,
    resolver: sourceSpeakerResolver(() => settings.get().interview.interviewerSource),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  });
  // В e2e буфер обмена в памяти шва: тест не должен затирать то, что скопировал пользователь.
  const clipboardSink = { write: (text: string) => (e2e ? undefined : clipboard.writeText(text)) };
  // Отдельным объектом: тест подменяет «идёт прослушивание», не открывая настоящий звук.
  const listeningGate = {
    listening: () => {
      const { teacher, student } = audio.state();
      return teacher.status === 'listening' || student.status === 'listening';
    },
  };
  const interview = createInterviewService({
    provider: llmProvider,
    getApiKey: () => secrets.getApiKey(),
    now: preciseNow,
    settings: () => {
      const s = settings.get();
      return { mode: s.mode, interview: s.interview, model: s.model };
    },
    notesExcerpt: () => notes.excerpt(),
    warningSeen: () => settings.get().welcomeShown,
    capture: captureScreen,
    listening: () => listeningGate.listening(),
    dialogue,
    onUsage: (model, usage) => meter.addUsage(model, usage),
    writeClipboard: (text) => clipboardSink.write(text),
    events: {
      state: (state) => windows.send(IpcChannel.interviewState, state),
      chunk: (chunk) => windows.send(IpcChannel.interviewChunk, chunk),
    },
  });
  const onVoice = (event: VoiceEvent): void => dialogue.onVoice(event);
  audio.onVoice(onVoice);
  const onFinal = (event: SttEvent): void => {
    transcript.add(event);
    lessonLog.addFinal(event);
    windows.send(IpcChannel.sttFinal, event);
    // В собеседовании фразу копит менеджер диалога, а автоподсказка урока молчит: иначе два запроса на одну фразу.
    if (settings.get().mode === 'interview') dialogue.onFinal(event);
    else autoHint.onFinal(event);
    if (autoHint.limitReached()) session?.notify();
  };
  stt.onFinal(onFinal);

  const closeAnswer = (): void => session?.setAnswerOpen(false);
  session = createSessionController({
    windows,
    startListening: () => toggleListening(audio, settings, true),
    stopListening: () => toggleListening(audio, settings, false),
    clearLesson: () => {
      hints.endSession();
      transcript.clear();
      lessonLog.clear();
      meter.reset();
      autoHint.reset();
      interview.reset();
      // Копия в окне очищается этим событием, а не заранее: оно приходит раньше любого события нового сеанса,
      // а при отказе main (урок не сохранён) окно ничего не теряет.
      windows.send(IpcChannel.historyCleared, undefined);
    },
    setEscape: (on) => {
      if (!on) shortcuts.unregister('Escape');
      // Занято другой программой — не беда: Esc сработает, когда фокус у панели.
      else if (!shortcuts.register('Escape', closeAnswer)) console.error('Esc занят другой программой');
    },
    onChange: (state) => {
      windows.send(IpcChannel.sessionState, state);
      tray?.refresh();
    },
    autoHintLimitReached: () => autoHint.limitReached(),
  });
  const sessionControl = session;

  const hotkeys = new HotkeyService(shortcuts);
  const lessonCheck = { unsaved: () => exporter.unsaved() };
  const exporter = createExportService({ log: lessonLog, notesName: () => notes.state().name, labels: () => strings.exportDoc });
  const exportPicker = {
    pick: () =>
      windows.aroundDialog(async () => {
        const result = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      }),
  };
  // Отчёт об ошибке: путь выбирает пользователь в системном диалоге; тест подменяет выбор.
  const reportPicker = {
    pick: (name: string) =>
      windows.aroundDialog(async () => {
        const parent = BrowserWindow.getFocusedWindow();
        const options = { defaultPath: join(app.getPath('documents'), name), filters: [{ name: 'Text', extensions: ['txt'] }] };
        const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
        return result.canceled || !result.filePath ? null : result.filePath;
      }),
  };
  const saveErrorReport = async (): Promise<ErrorReportResult> => {
    const now = Date.now();
    const path = await reportPicker.pick(reportFileName(now));
    if (path === null) return { ok: false, error: 'cancelled' };
    try {
      const s = settings.get();
      const plan = gigaamInstaller.plan();
      const last = check.last();
      const text = buildErrorReport(
        {
          createdAt: now,
          appVersion: app.getVersion(),
          electron: process.versions.electron ?? '',
          chrome: process.versions.chrome ?? '',
          node: process.versions.node,
          platform,
          osRelease: release(),
          arch: process.arch,
          uiLanguage: s.language,
          sttProvider: s.sttProvider,
          sttLanguage: s.sttLanguage,
          whisperModel: s.whisperModel,
          claudeModel: s.model,
          keys: { anthropic: secrets.hasApiKey(), deepgram: sttKeys.for('deepgram').hasApiKey(), openai: sttKeys.for('openai').hasApiKey() },
          gigaam: { installed: plan.status.ready, damaged: plan.status.damaged === true, installing: plan.installing !== null, ...(plan.lastResult?.error ? { lastError: plan.lastResult.error } : {}) },
          lastCheck: last ? { status: last.status, reason: last.reason, caveatSck: last.caveatSck } : null,
        },
        await journalSink.read(),
        homedir(),
      );
      await writeFile(path, text, { mode: 0o600 });
      journal.info('report', 'saved');
      return { ok: true, name: basename(path) };
    } catch (error) {
      journal.warn('report', 'write-failed', describeError(error).code);
      return { ok: false, error: 'write-failed' };
    }
  };
  // Заполняется ниже, когда окно создано; обработчики вызываются позже.
  const applyHotkeysRef: { current: () => string[] } = { current: () => [] };
  registerIpcHandlers({
    windows, check, hints, interview, settings, secrets, notes, notesPicker, audio, stt, sttKeys, whisper, gigaam: gigaamInstaller, transcript, session: sessionControl, meter,
    defaultExportDir: app.getPath('documents'),
    applyHotkeys: () => applyHotkeysRef.current(),
    exporter,
    lessonLog,
    exportPicker,
    // Через audioDeps: тесты подменяют их, и настоящие запросы системы не появляются.
    permission: (kind) => audioDeps.permission(kind),
    askMicrophone: () => audioDeps.askMicrophone(),
    clearLesson: () => {
      hints.endSession();
      transcript.clear();
      meter.reset();
      autoHint.reset();
      interview.reset();
    },
    onViewChanged: () => tray?.refresh(),
    takeStartupNotice: () => {
      const notice = startupNotice;
      startupNotice = null;
      return notice;
    },
    saveErrorReport,
    lessonCheck,
  });
  app.on('second-instance', () => {
    if (!windows.isVisible()) windows.toggle();
    sessionControl.expand();
  });
  // Выход с неэкспортированным уроком: спросить. Нативный диалог, а не окно приложения: оверлей в этот момент может быть скрыт,
  // сжат в полоску или пропускать клики, а значок в трее доступен всегда. В диалоге нет текста урока, только вопрос.
  const quitPrompt = {
    ask: (): Promise<LessonChoice> =>
      windows.aroundDialog(async () => {
        const t = strings.lessonGuard;
        const { response } = await dialog.showMessageBox({ type: 'question', buttons: [t.save, t.discard, t.cancel], defaultId: 0, cancelId: 2, noLink: true, message: t.quitTitle, detail: t.quitDetail });
        return (['save', 'discard', 'cancel'] as const)[response] ?? 'cancel';
      }),
    exportFailed: (error: 'empty' | 'write-failed'): Promise<void> =>
      windows.aroundDialog(async () => {
        await dialog.showMessageBox({ type: 'warning', buttons: ['OK'], message: strings.lessonGuard.saveFailed, detail: strings.exportFailed[error] });
      }),
  };
  // Спрашиваем только при выходе, который начал сам пользователь (пункт «Выход» в меню значка; Cmd+Q без меню приложения не назначен,
  // закрытие окна его только скрывает). Выход, начатый системой — выключение, завершение сеанса, SIGTERM, — идёт без вопроса:
  // before-quit его не задерживает, иначе выключение зависло бы на диалоге, который некому закрыть.
  let askingQuit = false;
  const requestQuit = async (): Promise<void> => {
    if (!exporter.unsaved()) {
      app.quit();
      return;
    }
    if (askingQuit) return;
    askingQuit = true;
    try {
      const choice = await quitPrompt.ask();
      if (choice === 'cancel') return;
      if (choice === 'save') {
        const result = exporter.exportLesson(settings.get().exportDir ?? app.getPath('documents'));
        if (!result.ok) {
          journal.warn('export', result.error, 'при выходе');
          await quitPrompt.exportFailed(result.error);
          return;
        }
      }
      app.quit();
    } finally {
      askingQuit = false;
    }
  };
  app.on('before-quit', () => {
    notes.flush();
    settings.flush();
    stt.dispose();
    interview.dispose();
    dialogue.dispose();
    gigaamEngine.dispose();
    audio.dispose();
    windows.prepareToQuit();
  });
  app.on('will-quit', () => {
    journal.info('app', 'quit');
    journalSink.flushSync();
    hotkeys.unregisterAll();
    tray?.destroy();
  });
  // Без Dock окно закрывается только через меню значка; пустой обработчик не даёт приложению выйти само.
  app.on('window-all-closed', () => undefined);

  await windows.create();

  const hotkeyActions: Record<HotkeyId, () => void> = {
    toggle: () => windows.toggle(),
    clickThrough: () => windows.toggleClickThrough(),
    focusInput: () => windows.focusInput(),
    // Предупреждение о снимке не закрыто: показываем его без фокуса, поле и запрос не трогаем.
    askText: () => (settings.get().welcomeShown ? windows.sendHotkey('ask-text') : windows.ensureVisible()),
    // Хоткей один на оба режима; идёт только один из запросов, второй вызов ничего не делает.
    cancel: () => {
      hints.cancelActive();
      interview.cancel();
    },
    previous: () => windows.sendHotkey('previous'),
    next: () => windows.sendHotkey('next'),
    scrollUp: () => windows.sendHotkey('scroll-up'),
    scrollDown: () => windows.sendHotkey('scroll-down'),
    tabNotes: () => {
      windows.ensureVisible();
      windows.sendHotkey('tab-notes');
    },
    tabHints: () => {
      windows.ensureVisible();
      windows.sendHotkey('tab-hints');
    },
    headingPrevious: () => windows.sendHotkey('heading-previous'),
    headingNext: () => windows.sendHotkey('heading-next'),
    teleprompter: () => {
      windows.ensureVisible();
      windows.sendHotkey('teleprompter');
    },
    markNext: () => windows.sendHotkey('mark-next'),
    listen: () => void toggleListening(audio, settings),
  };
  // Комбинация → действие, по настройкам. Объект общий с тестовым швом, поэтому обновляется на месте.
  const hotkeyBindings: Record<string, () => void> = {};
  const registerHotkeys = (): string[] => {
    const map = activeHotkeys(settings.get());
    for (const accelerator of Object.keys(hotkeyBindings)) delete hotkeyBindings[accelerator];
    for (const id of HOTKEY_IDS) if (map[id] !== '') hotkeyBindings[map[id]] = hotkeyActions[id];
    const failures = hotkeys.register(hotkeyBindings);
    windows.setHotkeyFailures(failures);
    return failures;
  };
  // Перенастройка: снимаем только свои комбинации, чужие остаются занятыми и честно дают отказ.
  applyHotkeysRef.current = () => {
    hotkeys.unregisterOwn();
    return registerHotkeys();
  };
  registerHotkeys();
  const trayActions: TrayActions = {
    isVisible: () => windows.isVisible(),
    isClickThrough: () => windows.isClickThrough(),
    toggle: () => windows.toggle(),
    toggleClickThrough: () => windows.toggleClickThrough(),
    runCheck: () => void check.run(),
    quit: () => void requestQuit(),
    session: () => sessionControl.state(),
    expandSession: () => sessionControl.expand(),
    collapseSession: () => sessionControl.collapse(),
    endSession: () => void sessionControl.stop(),
  };
  if (!loadRun) tray = new AppTray(platform, trayActions);

  const startupCheck: Promise<CheckResult> = loadRun ? Promise.resolve({ status: 'unverified', reason: 'capture-failed', caveatSck: false }) : check.run();

  if (seamModule) {
    const testSeam = seamModule.installTestSeam({ windows, check, checkDeps, startupCheck, registerHotkeys, trayItems: () => trayMenuItems(trayActions), trayMenu: () => tray?.items() ?? [], hotkeys: hotkeyBindings, exportPicker, hints, screenDeps, notes, notesPicker, audio, audioDeps, stt, transcript, session: sessionControl, meter, settings, injectFinal: onFinal, injectVoice: onVoice, interview, clipboardSink, listeningGate, closeAnswer, gigaamEngine, setGigaamSource: (source) => { gigaamSource = source; }, quitPrompt, reportPicker, journal: journalSink, lessonUnsaved: () => exporter.unsaved(), lessonCheck });
    if (__LP_SEAM__ && loadRun) {
      const { runLoad } = await import('./load-run');
      const fail = (error: unknown) => {
        console.error('Нагрузочный прогон упал', error);
        app.exit(1);
      };
      runLoad({ seam: testSeam, stt, settings, sttKey: (key) => sttKeys.for('deepgram').setApiKey(key), engineRunning: () => gigaamEngine.running(), listen: (on) => toggleListening(audio, settings, on), audioPhase: () => audio.state().phase, windows: () => BrowserWindow.getAllWindows(), metrics: () => app.getAppMetrics(), hotkeyTaken: (accelerator) => globalShortcut.isRegistered(accelerator), hotkeyNames: () => Object.keys(hotkeyBindings), env: process.env, quit: () => app.quit() }).catch(fail);
    }
  }
}

if (app.requestSingleInstanceLock()) {
  main().catch((error: unknown) => {
    console.error('Приложение не запустилось', error);
    app.exit(1);
  });
} else {
  app.quit();
}
