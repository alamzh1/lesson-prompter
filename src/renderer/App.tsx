import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CHECK_FILL_COLOR, rgbToCss } from '../shared/check-colors';
import { AudioErrors, RecordIndicator } from './AudioControl';
import { SessionStrip } from './SessionStrip';
import { InterviewPanel, requestInterview } from './InterviewPanel';
import { hk } from './hotkey-labels';
import type { AppTab, CheckResult, HotkeyAction, StartupNotice } from '../shared/ipc';
import { FONT_SIZE_DEFAULT, FONT_SIZE_MAX, FONT_SIZE_MIN, FONT_SIZE_STEP, SCROLL_STEP_PX, clampFontSize } from '../shared/notes';
import { NotesTab, type NotesHandle } from './NotesTab';
import { connectStore, useAppStore } from './store';
import { hotkeyLabel, reasonText, strings } from './strings';
import { DEFAULT_STT_PROVIDER } from '../shared/stt';
import { speechNotice, statusText } from './status-line';
import { answerSourceLabel } from '../shared/answer-source';
import { Tooltip } from './Tooltip';
import { Wizard } from './Wizard';
import { TranscriptPanel } from './TranscriptPanel';

const isMac = navigator.userAgent.includes('Macintosh');
const HIDE_TOAST_MS = 1400;
const EXPORT_TOAST_MS = 5000;

function Indicator({ check }: { check: CheckResult | null }) {
  const status = check?.status ?? 'idle';
  const hint = check ? reasonText(check.reason, isMac) : strings.status.idle;
  const sheet = useAppStore((s) => s.sheet);
  const setSheet = useAppStore((s) => s.setSheet);
  return (
    <Tooltip text={hint}>
      <button
        className={`indicator indicator-${status}`}
        data-testid="indicator"
        data-status={status}
        aria-expanded={sheet === 'check'}
        aria-label={strings.tips.indicator}
        onClick={() => setSheet(sheet === 'check' ? null : 'check')}
      >
        <span className="indicator-dot" aria-hidden />
        <span className="indicator-label">{strings.status[status]}</span>
      </button>
    </Tooltip>
  );
}

function CapturedFrame({ check }: { check: CheckResult }) {
  if (!check.framePreview) return null;
  const rect = check.windowRect;
  return (
    <figure className="frame" data-testid="frame">
      <figcaption>{strings.frame.title}</figcaption>
      <div className="frame-picture">
        <img src={check.framePreview} alt={strings.frame.alt} />
        {rect && (
          <div
            className="frame-rect"
            data-testid="frame-rect"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          />
        )}
      </div>
      <p className="muted">{strings.frame.legend}</p>
    </figure>
  );
}

function CheckPanel({ check, onClose }: { check: CheckResult | null; onClose(): void }) {
  const running = check?.status === 'checking';
  return (
    <section className="sheet" data-testid="check-panel" role="dialog" aria-label={strings.checkPanel.title}>
      <div className="sheet-head">
        <h2>{strings.checkPanel.title}</h2>
        <button className="button-quiet" data-testid="check-panel-close" autoFocus onClick={onClose}>
          {strings.buttons.closePanel}
        </button>
      </div>
      <section className="sample" data-testid="sample">
        <h1>{strings.sample.heading}</h1>
        <p>{strings.sample.body}</p>
      </section>
      <Tooltip text={strings.checkTooltip}>
        <button className="button-primary" data-testid="check-button" disabled={running} onClick={() => void window.api.runCheck()}>
          {running ? strings.buttons.checking : strings.buttons.check}
        </button>
      </Tooltip>
      {check && !running && (
        <p className="reason" data-testid="reason">
          {reasonText(check.reason, isMac)}
        </p>
      )}
      {check?.caveatSck && !running && (
        <p className="caveat" data-testid="caveat">
          {strings.caveatSck}
        </p>
      )}
      {check && !running && <CapturedFrame check={check} />}
      <p className="instruction" data-testid="instruction">
        {strings.instruction}
      </p>
      <p className="muted">{strings.advice}</p>
    </section>
  );
}

function WelcomePanel({ onClose }: { onClose(): void }) {
  const provider = useAppStore((s) => s.settings?.sttProvider) ?? DEFAULT_STT_PROVIDER;
  // Куда уходит текст и снимок — по выбранному источнику ответов (версия 5).
  const source = useAppStore((s) => s.settings?.answer.source) ?? 'chatgpt';
  const cloud = source === 'anthropic' ? strings.welcome.cloud : source === 'openai' ? strings.welcome.cloudOpenai : strings.welcome.cloudChatgpt;
  return (
    <section className="sheet" data-testid="welcome" role="dialog" aria-label={strings.welcome.label}>
      <h2>{strings.welcome.title}</h2>
      <p data-testid="welcome-cloud">{cloud}</p>
      <p data-testid="welcome-speech">{speechNotice(provider)}</p>
      <p>{strings.welcome.students}</p>
      <button className="button-primary" data-testid="welcome-ok" autoFocus onClick={onClose}>
        {strings.buttons.gotIt}
      </button>
    </section>
  );
}

/** Неэкспортированный урок перед новым сеансом: сохранить, не сохранять или отменить. Внутри окна, под защитой от захвата. */
function LessonGuardPanel({ error, busy, onSave, onDiscard, onCancel }: { error: string | null; busy: boolean; onSave(): void; onDiscard(): void; onCancel(): void }) {
  const t = strings.lessonGuard;
  return (
    <section className="sheet" data-testid="lesson-guard" role="alertdialog" aria-label={t.label}>
      <h2>{t.title}</h2>
      <p>{t.startDetail}</p>
      {error && (
        <p className="warning" data-testid="lesson-guard-error" role="alert">
          {error}
        </p>
      )}
      <div className="row">
        <button className="button-primary" data-testid="lesson-guard-save" autoFocus disabled={busy} onClick={onSave}>
          {t.save}
        </button>
        <button className="button-quiet" data-testid="lesson-guard-discard" disabled={busy} onClick={onDiscard}>
          {t.discard}
        </button>
        <button className="button-quiet" data-testid="lesson-guard-cancel" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
      </div>
    </section>
  );
}

function StartupNoticeLine({ notice, onClose }: { notice: StartupNotice; onClose(): void }) {
  return (
    <div className="warning" data-testid="startup-notice" data-notice={notice} role="status">
      <span>{strings.startupNotice[notice]}</span>{' '}
      <button className="button-quiet" data-testid="startup-notice-close" onClick={onClose}>
        {strings.startupNotice.dismiss}
      </button>
    </div>
  );
}

function HintBar({ onDismiss }: { onDismiss(): void }) {
  const items: [string, string][] = [
    [hk('focusInput'), strings.chat.hintBar.focus],
    [`${hk('scrollUp')} ${hk('scrollDown').slice(-1)}`, strings.chat.hintBar.scroll],
    [hk('toggle'), strings.chat.hintBar.hide],
    [hk('clickThrough'), strings.chat.hintBar.clickThrough],
  ];
  return (
    <div className="hintbar" data-testid="hint-bar">
      {items.map(([combo, label]) => (
        <span className="hintbar-item" key={combo}>
          <kbd>{combo}</kbd> {label}
        </span>
      ))}
      <button className="button-link" data-testid="hint-bar-dismiss" onClick={onDismiss}>
        {strings.buttons.dontShowAgain}
      </button>
    </div>
  );
}

export function App() {
  const windowState = useAppStore((s) => s.windowState);
  const check = useAppStore((s) => s.check);
  const toast = useAppStore((s) => s.toast);
  const setToast = useAppStore((s) => s.setToast);
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const draft = useAppStore((s) => s.draft);
  const setDraft = useAppStore((s) => s.setDraft);
  const sheet = useAppStore((s) => s.sheet);
  const setSheet = useAppStore((s) => s.setSheet);
  const tab = useAppStore((s) => s.tab);
  const setTab = useAppStore((s) => s.setTab);
  const session = useAppStore((s) => s.session);
  const audio = useAppStore((s) => s.audio);
  const stt = useAppStore((s) => s.stt);
  const compact = session.compact;
  const fontSize = settings?.fontSize ?? FONT_SIZE_DEFAULT;

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  const notesRef = useRef<NotesHandle>(null);
  const welcomeOpen = settings !== null && !settings.welcomeShown;
  const wizardForced = useAppStore((s) => s.wizardOpen);
  const setWizardOpen = useAppStore((s) => s.setWizardOpen);
  // Мастер ждёт своей очереди после предупреждения; пропущенный или пройденный открывается только руками.
  const wizardOpen = settings !== null && settings.welcomeShown && (settings.wizardStatus === undefined || wizardForced);

  useEffect(() => connectStore(), []);

  const interviewPhase = useAppStore((s) => s.interview?.phase ?? 'waiting');
  const lastAnswer = useAppStore((s) => s.interview?.answer ?? null);
  const generating = interviewPhase === 'generating';

  // Ответ только по нажатию: кнопка, Enter в поле, Cmd+Shift+Enter. Пустое поле — последняя реплика собеседника, решает main.
  const send = (text: string = useAppStore.getState().draft) => {
    setDraft('');
    const question = text.trim();
    // Отказ main не должен съесть введённый текст.
    void requestInterview(question ? { question } : {}).then((accepted) => {
      if (!accepted && question && !useAppStore.getState().draft) setDraft(text);
    });
  };

  const [guard, setGuard] = useState<{ error: string | null; busy: boolean } | null>(null);
  const [notice, setNotice] = useState<StartupNotice | null>(null);
  useEffect(() => {
    // Отдаётся один раз: второй вызов (StrictMode, перезапуск интерфейса) получает null и уже показанное не стирает.
    void window.api.takeStartupNotice().then((next) => {
      if (next) setNotice(next);
    });
  }, []);

  const beginSession = (discard: boolean) => {
    // Копию чата и расшифровки очищает событие historyCleared из main: только если сеанс действительно начался.
    void window.api.sessionStart(discard).then(({ refused, ...state }) => {
      useAppStore.getState().setSession(state);
      // Урок стал несохранённым между проверкой и стартом: ничего не стёрто, спрашиваем снова.
      if (refused) setGuard({ error: null, busy: false });
    });
  };

  const startSession = () => {
    setSheet(null);
    // Новый сеанс стирает урок: неэкспортированный молча не стираем.
    void window.api.lessonUnsaved().then((unsaved) => {
      if (unsaved) setGuard({ error: null, busy: false });
      else beginSession(false);
    });
  };

  const guardSave = () => {
    setGuard({ error: null, busy: true });
    void window.api.exportLesson().then((result) => {
      if (!result.ok) {
        // Не сохранилось — ничего не стираем: окно остаётся, можно выбрать другое.
        setGuard({ error: `${strings.lessonGuard.saveFailed} ${strings.exportFailed[result.error]}`, busy: false });
        return;
      }
      setGuard(null);
      setToast(strings.exported(result.name));
      setTimeout(() => setToast(null), EXPORT_TOAST_MS);
      beginSession(false);
    });
  };
  const guardDiscard = () => {
    setGuard(null);
    beginSession(true);
  };
  const guardCancel = () => {
    setGuard(null);
    inputRef.current?.focus();
  };
  const guardOpen = useRef(false);
  guardOpen.current = guard !== null;

  const switchTab = (next: AppTab) => {
    setSheet(null);
    setTab(next);
  };

  const handleHotkey = (action: HotkeyAction) => {
    const answer = answerRef.current;
    const onNotes = useAppStore.getState().tab === 'notes' && !useAppStore.getState().session.compact;
    switch (action) {
      case 'focus-input':
        if (useAppStore.getState().settings?.welcomeShown !== false) inputRef.current?.focus();
        else document.querySelector<HTMLElement>('[data-testid=welcome-ok]')?.focus();
        break;
      case 'ask-text':
        send();
        break;
      case 'scroll-up':
        if (onNotes) notesRef.current?.scrollBy(-SCROLL_STEP_PX);
        else answer?.scrollBy({ top: -SCROLL_STEP_PX });
        break;
      case 'scroll-down':
        if (onNotes) notesRef.current?.scrollBy(SCROLL_STEP_PX);
        else answer?.scrollBy({ top: SCROLL_STEP_PX });
        break;
      case 'tab-notes':
        if (!useAppStore.getState().session.compact) switchTab('notes');
        break;
      case 'tab-hints':
        if (!useAppStore.getState().session.compact) switchTab('hints');
        break;
      case 'heading-previous':
        if (onNotes) notesRef.current?.headingStep(-1);
        break;
      case 'heading-next':
        if (onNotes) notesRef.current?.headingStep(1);
        break;
      case 'teleprompter':
        if (useAppStore.getState().session.compact) break;
        switchTab('notes');
        notesRef.current?.toggleTeleprompter();
        break;
      case 'mark-next':
        if (onNotes) notesRef.current?.markNext();
        break;
    }
  };
  const hotkeyHandler = useRef(handleHotkey);
  useEffect(() => {
    hotkeyHandler.current = handleHotkey;
  });
  useEffect(() => window.api.onHotkey((action) => hotkeyHandler.current(action)), []);

  // Новый ответ читается сначала; во время потока окно не прыгает, начало ответа остаётся на виду.
  const answerId = lastAnswer?.answerId;
  useEffect(() => {
    answerRef.current?.scrollTo({ top: 0 });
  }, [answerId]);

  const closeWelcome = () => {
    void window.api.setSettings({ welcomeShown: true }).then((next) => {
      setSettings(next);
      inputRef.current?.focus();
    });
  };

  // Esc снимает верхний слой; когда снимать нечего, ввод возвращается предыдущему приложению.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      const { session: current } = useAppStore.getState();
      const latestSettings = useAppStore.getState().settings;
      if (guardOpen.current) {
        setGuard(null);
        inputRef.current?.focus();
      } else if (latestSettings?.welcomeShown === false) closeWelcome();
      else if (latestSettings && (latestSettings.wizardStatus === undefined || useAppStore.getState().wizardOpen)) {
        // Esc в мастере — «пропустить»: то, что уже пройдено, не теряется, вернуться можно из настроек.
        const skipped = latestSettings.wizardStatus === 'done' ? { wizardStep: latestSettings.wizardStep } : { wizardStatus: 'skipped' as const };
        void window.api.setSettings(skipped).then(useAppStore.getState().setSettings);
        useAppStore.getState().setWizardOpen(false);
        inputRef.current?.focus();
      } else if (current.compact && current.answerOpen) void window.api.sessionSetAnswerOpen(false);
      else if (useAppStore.getState().sheet) {
        setSheet(null);
        inputRef.current?.focus();
      } else void window.api.releaseFocus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const close = () => {
    setToast(strings.hiddenToast(hk('toggle')));
    setTimeout(() => {
      void window.api.hideWindow();
      setToast(null);
    }, HIDE_TOAST_MS);
  };

  const exportLesson = () => {
    void window.api.exportLesson().then((result) => {
      setToast(result.ok ? strings.exported(result.name) : strings.exportFailed[result.error]);
      setTimeout(() => setToast(null), EXPORT_TOAST_MS);
    });
  };

  const dismissHintBar = () => {
    void window.api.setSettings({ hintBarDismissed: true }).then(setSettings);
  };

  const changeFont = (delta: number) => {
    const next = clampFontSize(fontSize + delta);
    if (settings) setSettings({ ...settings, fontSize: next });
    void window.api.setSettings({ fontSize: next });
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send();
  };

  const sessionControls = (
    <>
        {!session.active && (
          <Tooltip text={strings.tips.startSession}>
            <button className="button-session" data-testid="session-start" aria-label={strings.buttons.startSession} onClick={startSession}>
              <span className="label-wide">{strings.buttons.startSession}</span>
              <span className="label-narrow" aria-hidden>▶</span>
            </button>
          </Tooltip>
        )}
        {session.active && !compact && (
          <>
            <Tooltip text={strings.tips.collapse}>
              <button className="button-session" data-testid="session-collapse" aria-label={strings.buttons.collapse} onClick={() => void window.api.sessionCollapse()}>
                <span className="label-wide">{strings.buttons.collapse}</span>
                <span className="label-narrow" aria-hidden>▴</span>
              </button>
            </Tooltip>
            <Tooltip text={strings.tips.finishSession}>
              <button className="button-session" data-testid="session-end" aria-label={strings.buttons.finishSession} onClick={() => void window.api.sessionStop()}>
                <span className="label-wide">{strings.buttons.finishSession}</span>
                <span className="label-narrow" aria-hidden>■</span>
              </button>
            </Tooltip>
          </>
        )}
    </>
  );

  const composer = (
    <div className="composer">
      {!compact && sessionControls}
      <textarea
        ref={inputRef}
        data-testid="question"
        rows={1}
        value={draft}
        placeholder={compact ? strings.chat.placeholderCompact : strings.chat.placeholder}
        aria-label={strings.chat.inputLabel}
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onInputKeyDown}
      />
      {/* В полоске места под всплывающую подсказку нет: комбинация написана на самой кнопке. */}
      {compact ? (
        <button className="button-primary" data-testid="ask" aria-label={strings.tips.ask(hk('askText'))} onClick={() => send()}>
          {strings.buttons.ask} <kbd>{hk('askText')}</kbd>
        </button>
      ) : (
        <Tooltip text={strings.tips.ask(hk('askText'))}>
          <button className="button-primary" data-testid="ask" onClick={() => send()}>
            {strings.buttons.ask}
          </button>
        </Tooltip>
      )}
    </div>
  );

  const hotkeyWarnings = windowState.hotkeyFailures.map((hotkey) => (
    <p className="warning" key={hotkey} data-testid="hotkey-warning">
      {strings.hotkeyBusy(hotkeyLabel(hotkey, isMac))}
    </p>
  ));

  return (
    <main className={`overlay${windowState.clickThrough ? ' overlay-click-through' : ''}${compact ? ' overlay-compact' : ''}`} data-testid="overlay" style={{ '--reading-size': `${fontSize}px` } as CSSProperties}>
      {compact && <SessionStrip composer={composer} isMac={isMac} />}

      <header className="topbar">
        <div className="tabs" role="tablist" aria-label={strings.tabs.label}>
          {(['notes', 'hints'] as const).map((id) => (
            <Tooltip key={id} text={strings.tabs.tip(hk(id === 'notes' ? 'tabNotes' : 'tabHints'))}>
              <button className={`tab${tab === id ? ' tab-active' : ''}`} role="tab" aria-selected={tab === id} data-testid={`tab-${id}`} onClick={() => switchTab(id)}>
                {strings.tabs[id]}
              </button>
            </Tooltip>
          ))}
        </div>
        <span className="status" data-testid="status" role="status">
          {statusText({ answer: lastAnswer, clickThroughText: windowState.clickThrough ? strings.clickThroughOn(hk('clickThrough')) : null, toast, phase: audio?.phase ?? null, provider: stt?.provider, source: settings?.answer.source })}
        </span>
        {settings && (
          <span className={`answer-source muted${settings.answer.ready ? '' : ' answer-source-off'}`} data-testid="answer-source" data-ready={settings.answer.ready}>
            {answerSourceLabel(settings.answer)}
          </span>
        )}
        {!compact && <RecordIndicator />}
        <Indicator check={check} />
        <Tooltip text={`${strings.font.smallerTip}. ${strings.font.current(fontSize)}`}>
          <button className="button-font" data-testid="font-smaller" aria-label={strings.font.smallerTip} disabled={fontSize <= FONT_SIZE_MIN} onClick={() => changeFont(-FONT_SIZE_STEP)}>
            {strings.font.smaller}
          </button>
        </Tooltip>
        <Tooltip text={`${strings.font.largerTip}. ${strings.font.current(fontSize)}`}>
          <button className="button-font" data-testid="font-larger" aria-label={strings.font.largerTip} disabled={fontSize >= FONT_SIZE_MAX} onClick={() => changeFont(FONT_SIZE_STEP)}>
            {strings.font.larger}
          </button>
        </Tooltip>
        <Tooltip text={strings.opacity}>
          <label className="opacity" data-testid="opacity-control">
            <input
              type="range"
              min={30}
              max={100}
              step={5}
              value={windowState.opacity}
              data-testid="opacity"
              aria-label={strings.opacity}
              onChange={(event) => void window.api.setOpacity(Number(event.target.value))}
            />
            <output data-testid="opacity-value">{windowState.opacity} %</output>
          </label>
        </Tooltip>
        <Tooltip text={strings.buttons.settings}>
          <button className="button-icon" aria-label={strings.buttons.settings} data-testid="open-settings" onClick={() => void window.api.openSettings()}>
            ⚙
          </button>
        </Tooltip>
        <Tooltip text={strings.buttons.close}>
          <button className="button-icon button-close" aria-label={strings.buttons.close} data-testid="close" onClick={close}>
            ×
          </button>
        </Tooltip>
      </header>

      <nav className="actions" hidden={tab !== 'hints'}>
        <Tooltip text={strings.tips.ask(hk('askText'))}>
          <button className="button-action" data-testid="ask-action" onClick={() => send()}>
            {strings.buttons.ask} <kbd>{hk('askText')}</kbd>
          </button>
        </Tooltip>
        <Tooltip text={strings.tips.exportLesson}>
          <button className="button-action" data-testid="export-lesson" onClick={exportLesson}>
            {strings.buttons.exportLesson}
          </button>
        </Tooltip>
        {generating && (
          <Tooltip text={strings.tips.stop(hk('cancel'))}>
            <button className="button-action button-stop" data-testid="stop" onClick={() => void window.api.interviewCancel()}>
              {strings.buttons.stop} <kbd>{hk('cancel')}</kbd>
            </button>
          </Tooltip>
        )}
      </nav>

      <AudioErrors />

      <NotesTab ref={notesRef} warnings={tab === 'notes' && !compact && hotkeyWarnings} />

      {!compact && composer}

      {!compact && tab === 'hints' && settings && !settings.hintBarDismissed && <HintBar onDismiss={dismissHintBar} />}

      <div className="hints-body" hidden={compact ? !session.answerOpen : tab !== 'hints'}>
        <div className="hints-main">
          <div className="answer" ref={answerRef} data-testid="answer" data-state={interviewPhase} tabIndex={0} aria-label={strings.interview.replyLabel}>
            {!compact && tab === 'hints' && hotkeyWarnings}
            <InterviewPanel onGenerate={() => send()} />
          </div>
        </div>
        {!compact && <TranscriptPanel />}
      </div>

      {notice && !compact && <StartupNoticeLine notice={notice} onClose={() => setNotice(null)} />}
      {guard && <LessonGuardPanel error={guard.error} busy={guard.busy} onSave={guardSave} onDiscard={guardDiscard} onCancel={guardCancel} />}
      {sheet === 'check' && <CheckPanel check={check} onClose={() => setSheet(null)} />}
      {welcomeOpen && <WelcomePanel onClose={closeWelcome} />}
      {wizardOpen && (
        <Wizard
          onClose={() => {
            setWizardOpen(false);
            inputRef.current?.focus();
          }}
        />
      )}

      {windowState.checkFill && <div className="check-fill" data-testid="check-fill" style={{ background: rgbToCss(CHECK_FILL_COLOR) }} />}
    </main>
  );
}
