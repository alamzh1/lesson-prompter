import { useEffect, useMemo, type ReactNode } from 'react';
import { RecordIndicator } from './AudioControl';
import { answerSourceLabel } from '../shared/answer-source';
import { stripPreview, refusedText } from './interview-view';
import { useAppStore } from './store';
import { audioErrorText, hotkeyLabel, sttErrorText, sttNoKeyText, strings } from './strings';

function useNotices(isMac: boolean): string[] {
  const audio = useAppStore((s) => s.audio);
  const stt = useAppStore((s) => s.stt);
  const failures = useAppStore((s) => s.windowState.hotkeyFailures);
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
    return list;
  }, [audio, stt, failures, isMac, language]);
}

/** Полоска сеанса. Всплывающих подсказок нет: в окне высотой в строку им негде появиться. */
export function SessionStrip({ composer, isMac }: { composer: ReactNode; isMac: boolean }) {
  const session = useAppStore((s) => s.session);
  const interview = useAppStore((s) => s.interview);
  const refused = useAppStore((s) => s.interviewRefused);
  const answerSource = useAppStore((s) => s.settings?.answer);
  const baseNotices = useNotices(isMac);
  const notices = refused ? [...baseNotices, refusedText(refused)] : baseNotices;
  const generating = interview?.phase === 'generating';
  // Превью — когда есть что показать: ответ или речь собеседника. Иначе полоска в одну строку.
  const hasPreview = interview !== null && (interview.answer !== null || (interview.pending?.text ?? '') !== '');
  const showPreview = hasPreview && !session.answerOpen;
  const hasBelow = showPreview || notices.length > 0;

  useEffect(() => {
    void window.api.sessionSetPreview(hasBelow);
  }, [hasBelow]);

  return (
    <>
      <header className="session-strip" data-testid="session-strip">
        <RecordIndicator />
        {answerSource && (
          <span className={`answer-source muted${answerSource.ready ? '' : ' answer-source-off'}`} data-testid="session-source" data-ready={answerSource.ready}>
            {answerSourceLabel(answerSource)}
          </span>
        )}
        {composer}
        {generating && (
          <button className="button-action button-stop" data-testid="session-stop" onClick={() => void window.api.interviewCancel()}>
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
              <span className="session-preview-text" data-testid="session-preview-text">
                {stripPreview(interview)}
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
