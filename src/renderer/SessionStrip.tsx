import { useEffect, useMemo, type ReactNode } from 'react';
import { RecordIndicator } from './AudioControl';
import { stripPreview, refusedText } from './interview-view';
import { useAppStore } from './store';
import type { HintRecord } from '../shared/ipc';
import { audioErrorText, hintErrorText, hotkeyLabel, screenSkippedText, sttErrorText, sttNoKeyText, strings } from './strings';

/** Что на самом деле ушло в запрос. Без этой строки ответ без контекста выглядел бы ответом по уроку. */
export function ContextLine({ hint }: { hint: HintRecord }) {
  const context = hint.context;
  if (!context) return null;
  const lesson = context.notesChars > 0 || context.replicas > 0 || hint.withScreen;
  // Пока идёт снимок, неизвестно, войдёт ли он: «только по вопросу» здесь было бы неправдой.
  if (!lesson && hint.status === 'pending' && hint.origin !== 'auto' && !hint.screenSkipped) return null;
  const parts = [
    ...(hint.withScreen ? [strings.chat.contextScreen] : []),
    ...(context.notesChars > 0 ? [strings.chat.contextNotes] : []),
    ...(context.replicas > 0 ? [strings.chat.contextReplicas(context.replicas)] : []),
    ...(context.earlierAnswers > 0 ? [strings.chat.contextEarlier(context.earlierAnswers)] : []),
  ];
  return (
    <p className={`answer-context${lesson ? '' : ' answer-context-none'}`} data-testid="answer-context" data-context={lesson ? 'lesson' : 'none'}>
      {lesson ? strings.chat.contextUsed(parts) : strings.chat.contextNone}
    </p>
  );
}

function useNotices(isMac: boolean): string[] {
  const audio = useAppStore((s) => s.audio);
  const stt = useAppStore((s) => s.stt);
  const failures = useAppStore((s) => s.windowState.hotkeyFailures);
  const limit = useAppStore((s) => s.session.autoHintLimitReached);
  const language = useAppStore((s) => s.settings?.language);
  return useMemo(() => {
    const list: string[] = [];
    for (const source of ['teacher', 'student'] as const) {
      const error = audio?.[source].error;
      if (error) list.push(`${strings.audio.source[source]}: ${audioErrorText(error, isMac)}`);
      const sttError = stt?.[source].error;
      if (sttError && sttError !== 'no-key') list.push(`${strings.audio.source[source]}: ${sttErrorText(sttError, stt?.provider)}`);
    }
    if (stt && !stt.hasKey) list.push(sttNoKeyText(stt.provider));
    for (const hotkey of failures) list.push(strings.hotkeyBusy(hotkeyLabel(hotkey, isMac)));
    if (limit) list.push(strings.chat.autoHintLimit);
    return list;
  }, [audio, stt, failures, limit, isMac, language]);
}

/** Полоска сеанса. Всплывающих подсказок нет: в окне высотой в строку им негде появиться. */
export function SessionStrip({ composer, isMac }: { composer: ReactNode; isMac: boolean }) {
  const session = useAppStore((s) => s.session);
  const hints = useAppStore((s) => s.hints);
  const interviewMode = useAppStore((s) => s.settings?.mode === 'interview');
  const interview = useAppStore((s) => s.interview);
  const refused = useAppStore((s) => s.interviewRefused);
  const autoHint = useAppStore((s) => (interviewMode ? s.settings?.interview.autoAnswer === true : s.settings?.autoHint === true));
  const newest = hints.at(-1) ?? null;
  const baseNotices = useNotices(isMac);
  const notices = interviewMode && refused ? [...baseNotices, refusedText(refused)] : baseNotices;
  const generating = interviewMode ? interview?.phase === 'generating' : newest?.status === 'pending' || newest?.status === 'streaming';
  const showPreview = (interviewMode || newest !== null) && !session.answerOpen;
  const hasBelow = showPreview || notices.length > 0;

  useEffect(() => {
    void window.api.sessionSetPreview(hasBelow);
  }, [hasBelow]);

  const previewText = () => {
    if (interviewMode) return stripPreview(interview);
    if (!newest) return '';
    if (newest.status === 'error' && newest.error) return hintErrorText(newest.error);
    if (newest.text) return newest.text;
    return newest.status === 'pending' ? strings.chat.thinking : strings.chat.cancelled;
  };

  return (
    <>
      <header className="session-strip" data-testid="session-strip">
        <RecordIndicator />
        {autoHint && <span className="session-auto" data-testid="session-auto">{strings.chat.autoHintOn}</span>}
        {composer}
        {generating && (interviewMode || newest) && (
          <button className="button-action button-stop" data-testid="session-stop" onClick={() => void (interviewMode ? window.api.interviewCancel() : window.api.hintCancel(newest?.hintId ?? ''))}>
            {strings.buttons.stop}
          </button>
        )}
        <button className="button-action" data-testid="session-expand" onClick={() => void window.api.sessionExpand()}>
          {strings.buttons.expand}
        </button>
        <button className="button-action" data-testid="session-end" aria-label={strings.tips.finishSession} onClick={() => void window.api.sessionStop()}>
          {strings.buttons.finishSession}
        </button>
      </header>
      {hasBelow && (
        <div className="session-below">
          {showPreview && (
            <button className="session-preview" data-testid="session-preview" aria-label={strings.chat.expandAnswer} onClick={() => void window.api.sessionSetAnswerOpen(true)}>
              {!interviewMode && newest?.context?.notesChars === 0 && newest.context.replicas === 0 && !newest.withScreen && <ContextLine hint={newest} />}
              {!interviewMode && newest?.screenSkipped && (
                <span className="session-preview-mark" data-testid="session-preview-no-screen">
                  {screenSkippedText(newest.screenSkipped, isMac)}
                </span>
              )}
              <span className="session-preview-text" data-testid="session-preview-text">
                {previewText()}
              </span>
            </button>
          )}
          {notices.map((text) => (
            <p className="session-notice" data-testid="session-notice" role="alert" key={text}>
              {text}
            </p>
          ))}
        </div>
      )}
      {session.answerOpen && (
        <div className="session-answer-head">
          <button className="button-action" data-testid="session-answer-collapse" onClick={() => void window.api.sessionSetAnswerOpen(false)}>
            {strings.chat.collapseAnswer} <kbd>{strings.chat.collapseAnswerTip}</kbd>
          </button>
        </div>
      )}
    </>
  );
}
