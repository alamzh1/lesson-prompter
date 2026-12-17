import { useEffect, useRef, useState } from 'react';
import type { InterviewGenerateRequest, InterviewGenerateResult } from '../shared/ipc';
import { hk } from './hotkey-labels';
import { lengthControls, phaseText, refusedText, shownReply, timingRows } from './interview-view';
import { useAppStore } from './store';
import { hintErrorText, strings } from './strings';
import { Tooltip } from './Tooltip';

const COPIED_MS = 2000;
// Ошибки, которые чинятся в настройках: ключ и модель.
const SETTINGS_ERRORS = new Set(['no-key', 'bad-key', 'bad-request', 'signed-out', 'not-eligible']);

/** «Лимиты»: страница лимитов подписки в браузере. Адрес держит main. */
function UsageLink() {
  return (
    <>
      {' '}
      <button className="button-link" data-testid="error-usage" onClick={() => void window.api.chatgptOpenUsage()}>
        {strings.errors.usageLink}
      </button>
    </>
  );
}

/** Запрос ответа. Отказ main остаётся в хранилище и показывается словами; true — запрос принят. */
export async function requestInterview(request: InterviewGenerateRequest): Promise<boolean> {
  const result: InterviewGenerateResult = await window.api.interviewGenerate(request);
  const store = useAppStore.getState();
  store.setInterviewRefused('refused' in result ? result.refused : null);
  // Ответ нужно видеть, даже если его попросили с вкладки конспекта.
  if (!('refused' in result)) store.setTab('hints');
  return !('refused' in result);
}

/** «Снимок к ответу»: по умолчанию выключен, снимок только к ответу по нажатию (G04). */
export function ScreenToggle({ testId, label, tip }: { testId: string; label: string; tip: string }) {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const on = settings?.withScreen === true;
  const toggle = (value: boolean) => {
    if (settings) setSettings({ ...settings, withScreen: value });
    void window.api.setSettings({ withScreen: value }).then(setSettings);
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

/** Панель ответа: вопрос, крупная фраза, опоры мельче, пометки, кнопки, задержки. Реплики — в ленте рядом. */
export function InterviewPanel({ onGenerate }: { onGenerate(): void }) {
  const t = strings.interview;
  const state = useAppStore((s) => s.interview);
  const refused = useAppStore((s) => s.interviewRefused);
  const source = useAppStore((s) => s.settings?.answer.source);
  const chatgptExpired = useAppStore((s) => s.settings?.chatgpt.state === 'expired');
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
        <ScreenToggle testId="interview-screen" label={t.screen} tip={t.tips.screen} />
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
        {reply.supports.length > 0 && !reply.metaHidden && (
          <section className="interview-supports" data-testid="interview-supports" aria-label={t.supportsLabel}>
            <h4 className="interview-label">{t.supportsLabel}</h4>
            <ul>
              {reply.supports.map((item, index) => (
                <li key={index} data-testid="interview-support">
                  {item}
                </li>
              ))}
            </ul>
          </section>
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
        {answer?.screenSkipped && (
          <p className="mark" data-testid="interview-screen-skipped">
            {t.screenSkipped[answer.screenSkipped]}
          </p>
        )}
        {answer?.status === 'error' && answer.error && (
          <p className="warning" data-testid="interview-error" role="alert">
            {hintErrorText({ code: answer.error }, source)}
            {answer.error === 'usage-limit' && <UsageLink />}
            {SETTINGS_ERRORS.has(answer.error) && (
              <>
                {' '}
                <button className="button-link" data-testid="error-settings" onClick={() => void window.api.openSettings()}>
                  {strings.buttons.settings}
                </button>
              </>
            )}
          </p>
        )}
        {refused && (
          <p className="warning" data-testid="interview-refused" role="alert">
            {/* Вход был, но истёк: не «войдите», а «войдите снова» (R12.4). */}
            {refused === 'signed-out' && chatgptExpired ? strings.errors.signedOut : refusedText(refused)}
            {(refused === 'no-key' || refused === 'signed-out') && (
              <>
                {' '}
                <button className="button-link" data-testid="error-settings" onClick={() => void window.api.openSettings()}>
                  {strings.buttons.settings}
                </button>
              </>
            )}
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
    </div>
  );
}
