import { useEffect, useRef, useState } from 'react';
import type { InterviewGenerateRequest, InterviewGenerateResult, InterviewUtterance } from '../shared/ipc';
import { hk } from './hotkey-labels';
import { lengthControls, phaseText, refusedText, shownReply, timingRows } from './interview-view';
import { useAppStore } from './store';
import { hintErrorText, strings } from './strings';
import { Tooltip } from './Tooltip';

const COPIED_MS = 2000;
const HISTORY_SHOWN = 6;

/** Запрос ответа собеседования. Отказ main остаётся в хранилище и показывается словами; true — запрос принят. */
export async function requestInterview(request: InterviewGenerateRequest): Promise<boolean> {
  const result: InterviewGenerateResult = await window.api.interviewGenerate(request);
  useAppStore.getState().setInterviewRefused('refused' in result ? result.refused : null);
  return !('refused' in result);
}

function InterviewToggle({ field, testId, label, tip }: { field: 'autoAnswer' | 'withScreen'; testId: string; label: string; tip: string }) {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const on = settings?.interview[field] === true;
  const toggle = (value: boolean) => {
    if (settings) setSettings({ ...settings, interview: { ...settings.interview, [field]: value } });
    void window.api.setSettings({ interview: { [field]: value } }).then(setSettings);
  };
  return (
    <Tooltip text={tip}>
      <label className="radio interview-toggle">
        <input type="checkbox" data-testid={testId} checked={on} onChange={(event) => toggle(event.target.checked)} />
        <span>{label}</span>
      </label>
    </Tooltip>
  );
}

function History({ items }: { items: InterviewUtterance[] }) {
  const t = strings.interview.history;
  const recent = items.slice(-HISTORY_SHOWN).reverse();
  return (
    <section className="interview-history" data-testid="interview-history" aria-label={t.title}>
      <h3>{t.title}</h3>
      {recent.length === 0 && <p className="muted">{t.empty}</p>}
      {recent.map((item) => (
        <div className="interview-utterance" key={item.id} data-testid="interview-utterance" data-role={item.role}>
          <p>
            <span className="badge">{t.roles[item.role]}</span>
            {item.text}
          </p>
          <div className="row">
            <button className="button-quiet" data-testid="interview-swap-role" onClick={() => void window.api.interviewSetRole(item.id, item.role === 'interviewer' ? 'candidate' : 'interviewer')}>
              {t.swapRole}
            </button>
            <button className="button-quiet" data-testid="interview-answer-this" onClick={() => void requestInterview({ question: item.text })}>
              {t.answerThis}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

/** Панель режима «Собеседование»: вопрос, крупная реплика, пометки, кнопки, задержки, последние реплики. */
export function InterviewPanel({ onGenerate }: { onGenerate(): void }) {
  const t = strings.interview;
  const state = useAppStore((s) => s.interview);
  const refused = useAppStore((s) => s.interviewRefused);
  const [copied, setCopied] = useState(false);
  // «Показать всё равно» — для одного ответа: следующий комментарий снова скрыт.
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
  }, []);

  const phase = state?.phase ?? 'waiting';
  const answer = state?.answer ?? null;
  const reply = shownReply(answer, answer !== null && revealedId === answer.answerId);
  const controls = lengthControls(answer);
  const generating = phase === 'generating';
  const questionText = state?.pending?.text || state?.question?.text || '';

  const copy = () => {
    void window.api.interviewCopy().then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
    });
  };

  return (
    <div className="interview-panel" data-testid="interview-panel">
      <div className="interview-head">
        <span className={`interview-phase interview-phase-${phase}`} data-testid="interview-phase" data-phase={phase} role="status">
          {phaseText(phase)}
        </span>
        <InterviewToggle field="autoAnswer" testId="interview-auto" label={t.auto} tip={t.tips.auto} />
        <InterviewToggle field="withScreen" testId="interview-screen" label={t.screen} tip={t.tips.screen} />
      </div>

      <section aria-label={t.questionLabel}>
        <h3 className="interview-label">{t.questionLabel}</h3>
        <p className={`interview-question${questionText ? '' : ' interview-empty'}`} data-testid="interview-question">
          {questionText || (phase === 'listening' ? t.questionPending : t.questionEmpty)}
        </p>
      </section>

      <section aria-label={t.replyLabel}>
        <h3 className="interview-label">{t.replyLabel}</h3>
        {reply.noData ? (
          <p className="warning" data-testid="interview-insufficient">
            {t.noData}
          </p>
        ) : (
          <p className={`interview-reply${reply.text ? '' : ' interview-empty'}`} data-testid="interview-reply">
            {reply.text || (reply.metaHidden ? t.metaHidden : reply.writing ? phaseText('generating') : t.replyEmpty)}
          </p>
        )}
        {reply.metaHidden && answer && (
          <button className="button-quiet" data-testid="interview-meta-show" onClick={() => setRevealedId(answer.answerId)}>
            {t.metaShow}
          </button>
        )}
        {answer?.insufficient && !reply.noData && (
          <p className="mark" data-testid="interview-insufficient">
            {t.insufficientMark}
          </p>
        )}
        {answer?.meta && !reply.metaHidden && (
          <p className="mark" data-testid="interview-meta-warning">
            {t.metaMark}
          </p>
        )}
        {answer?.missingCompany && (
          <p className="mark" data-testid="interview-company-warning">
            {t.companyMark(answer.missingCompany)}
          </p>
        )}
        {answer && answer.unsupportedNumbers.length > 0 && (
          <p className="mark" data-testid="interview-numbers-warning">
            {t.numbersMark(answer.unsupportedNumbers.join(', '))}
          </p>
        )}
        {answer?.truncated && (
          <p className="mark" data-testid="interview-truncated">
            {t.truncatedMark}
          </p>
        )}
        {answer?.status === 'cancelled' && (
          <p className="mark" data-testid="interview-cancelled">
            {t.cancelledMark}
          </p>
        )}
        {answer?.withScreen && <p className="answer-context">{t.screenMark}</p>}
        {answer?.status === 'error' && answer.error && (
          <p className="warning" data-testid="interview-error" role="alert">
            {hintErrorText({ code: answer.error })}
          </p>
        )}
        {refused && (
          <p className="warning" data-testid="interview-refused" role="alert">
            {refusedText(refused)}
          </p>
        )}
        {state?.autoLimitReached && (
          <p className="mark" data-testid="interview-auto-limit">
            {t.autoLimit}
          </p>
        )}
      </section>

      <div className="row interview-buttons">
        <Tooltip text={t.tips.generate(hk('askText'))}>
          <button className="button-primary" data-testid="interview-generate" onClick={onGenerate}>
            {t.buttons.generate}
          </button>
        </Tooltip>
        {generating && (
          <button className="button-action button-stop" data-testid="interview-stop" onClick={() => void window.api.interviewCancel()}>
            {t.buttons.stop}
          </button>
        )}
        <Tooltip text={t.tips.shorter}>
          <button className="button-action" data-testid="interview-shorter" disabled={!controls.shorter} onClick={() => void requestInterview({ variant: 'shorter' })}>
            {t.buttons.shorter}
          </button>
        </Tooltip>
        <Tooltip text={t.tips.longer}>
          <button className="button-action" data-testid="interview-longer" disabled={!controls.longer} onClick={() => void requestInterview({ variant: 'longer' })}>
            {t.buttons.longer}
          </button>
        </Tooltip>
        <Tooltip text={t.tips.retry}>
          <button className="button-action" data-testid="interview-retry" disabled={!controls.retry} onClick={() => void requestInterview({ variant: 'retry' })}>
            {t.buttons.retry}
          </button>
        </Tooltip>
        <Tooltip text={t.tips.copy}>
          <button className="button-action" data-testid="interview-copy" disabled={reply.text === '' || answer?.meta === true} onClick={copy}>
            {t.buttons.copy}
          </button>
        </Tooltip>
        {copied && (
          <span className="muted" data-testid="interview-copied" role="status">
            {t.buttons.copied}
          </span>
        )}
      </div>

      {answer && (
        <p className="interview-timings muted" data-testid="interview-timings" aria-label={t.timings.label}>
          {t.timings.label}:{' '}
          {timingRows(answer.timings).map((row) => (
            <span key={row.key} data-timing={row.key}>
              {row.label} {row.value}{' '}
            </span>
          ))}
        </p>
      )}

      <History items={state?.history ?? []} />
    </div>
  );
}
