import { useEffect, useState } from 'react';
import { WIZARD_STEPS } from '../shared/appearance';
import type { CheckResult, PermissionsInfo } from '../shared/ipc';
import { sttIsLocal } from '../shared/stt';
import { ANSWER_SOURCES, type AnswerSource } from '../shared/answer-source';
import { ChatgptSignIn } from './ChatgptSection';
import { GigaamSetup } from './GigaamSetup';
import { SoundTest } from './SoundTest';
import { useAppStore } from './store';
import { reasonText, strings } from './strings';

const isMac = navigator.userAgent.includes('Macintosh');

/** Шаг 1: откуда брать ответы (ChatGPT первым) и движок речи. Ключи вписываются в настройках, вход ChatGPT — прямо здесь. */
function SourceStep() {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const t = strings.wizard;
  if (!settings) return null;
  const local = sttIsLocal(settings.sttProvider);
  const speechKey = settings.sttProvider === 'openai' ? settings.hasSttKeys.openai : settings.hasSttKeys.deepgram;
  const pick = (source: AnswerSource) => {
    setSettings({ ...settings, answer: { ...settings.answer, source } });
    void window.api.setSettings({ answerSource: source }).then(setSettings);
  };
  const source = settings.answer.source;
  return (
    <>
      <p>{t.sourceIntro}</p>
      <fieldset className="field" data-testid="wizard-sources">
        {ANSWER_SOURCES.map((option) => (
          <label className="radio" key={option}>
            <input type="radio" name="wizard-source" data-testid={`wizard-source-${option}`} checked={source === option} onChange={() => pick(option)} />
            <span>{strings.settings.sources[option]}</span>
            <span className="muted">{strings.settings.sourceNotes[option]}</span>
          </label>
        ))}
      </fieldset>
      {source === 'chatgpt' && <ChatgptSignIn settings={settings} onSettings={setSettings} prefix="wizard-" />}
      {source !== 'chatgpt' && (
        <p className="key-state" data-testid="wizard-key-answer">
          {t.sourceState}: {settings.answer.ready ? t.keyOk : t.keyNo}
        </p>
      )}
      <p className="muted">{strings.settings.claudeNote}</p>
      <p>{t.speechIntro}</p>
      <p className="key-state" data-testid="wizard-key-speech">
        {t.keySpeech}: {local ? t.keySpeechLocal : speechKey ? t.keyOk : t.keyNo}
      </p>
      {settings.sttProvider === 'gigaam' && <GigaamSetup />}
      <p className="muted" data-testid="wizard-cloud-choice">
        {t.speechCloudChoice}
      </p>
      <button className="button-quiet" data-testid="wizard-open-settings" onClick={() => void window.api.openSettings()}>
        {t.openSettings}
      </button>
    </>
  );
}

function PermissionsStep() {
  const [info, setInfo] = useState<PermissionsInfo | null>(null);
  const t = strings.wizard;
  useEffect(() => {
    void window.api.permissions().then(setInfo);
  }, []);
  const status = (state: string) => t.permStatus[state] ?? t.permStatus.unknown;
  return (
    <>
      <p>{t.permIntro}</p>
      {info && (
        <>
          <p className="key-state" data-testid="perm-mic">
            {t.permMic}: {status(info.microphone)}
          </p>
          <p className="key-state" data-testid="perm-screen">
            {t.permScreen}: {info.platform === 'darwin' ? status(info.screen) : t.permOtherOs}
          </p>
          {info.platform === 'darwin' && <p className="muted">{t.permScreenHelp}</p>}
        </>
      )}
      <div className="row">
        {info?.microphone === 'not-determined' && (
          <button className="button-primary" data-testid="perm-ask" onClick={() => void window.api.requestMicrophone().then(setInfo)}>
            {t.permAsk}
          </button>
        )}
        <button className="button-quiet" data-testid="perm-recheck" onClick={() => void window.api.permissions().then(setInfo)}>
          {t.permRecheck}
        </button>
      </div>
    </>
  );
}

function CheckStep() {
  const check = useAppStore((s) => s.check);
  const t = strings.wizard;
  const running = check?.status === 'checking';
  const done: CheckResult | null = check && !running ? check : null;
  return (
    <>
      <p>{t.invisibilityIntro}</p>
      <button className="button-primary" data-testid="wizard-check-run" disabled={running} onClick={() => void window.api.runCheck()}>
        {running ? strings.buttons.checking : t.invisibilityRun}
      </button>
      {done && (
        <p className="reason" data-testid="wizard-check-result" data-status={done.status}>
          {strings.status[done.status]}. {reasonText(done.reason, isMac)}
        </p>
      )}
      <p className="instruction" data-testid="wizard-instruction">
        {t.invisibilityDemo}
      </p>
    </>
  );
}

/** Мастер первого запуска: четыре шага, можно пропустить и вернуться из настроек. Шаг запоминается. */
export function Wizard({ onClose }: { onClose(): void }) {
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const [step, setStep] = useState(settings?.wizardStep ?? 0);
  const t = strings.wizard;
  const last = step === WIZARD_STEPS - 1;

  const go = (next: number) => {
    setStep(next);
    void window.api.setSettings({ wizardStep: next }).then(setSettings);
  };
  const leave = (status: 'skipped' | 'done') => {
    // Пройденный мастер пропуском не становится «пропущенным».
    const patch = status === 'skipped' && settings?.wizardStatus === 'done' ? { wizardStep: step } : { wizardStatus: status, wizardStep: status === 'done' ? 0 : step };
    void window.api.setSettings(patch).then((next) => {
      setSettings(next);
      onClose();
    });
  };

  return (
    <section className="sheet" data-testid="wizard" role="dialog" aria-label={t.label}>
      <div className="sheet-head">
        <h2>{t.title}</h2>
        <span className="muted" data-testid="wizard-step">
          {t.step(step + 1, WIZARD_STEPS)}: {t.steps[step]}
        </span>
      </div>
      <div data-testid={`wizard-step-${step}`} className="wizard-body">
        {step === 0 && <SourceStep />}
        {step === 1 && <PermissionsStep />}
        {step === 2 && (
          <>
            <p>{t.soundIntro}</p>
            <SoundTest prefix="wizard" provider={settings?.sttProvider} />
          </>
        )}
        {step === 3 && <CheckStep />}
        {last && (
          <p className="key-state" data-testid="wizard-final">
            {t.finalHint}
          </p>
        )}
      </div>
      {/* Загрузка идёт и после «Далее»: её ход и ошибка видны на любом шаге. */}
      {step !== 0 && settings?.sttProvider === 'gigaam' && <GigaamSetup background />}
      <p className="muted">{t.returnLater}</p>
      <div className="row">
        {step > 0 && (
          <button className="button-quiet" data-testid="wizard-back" onClick={() => go(step - 1)}>
            {t.back}
          </button>
        )}
        {last ? (
          <button className="button-primary" data-testid="wizard-finish" autoFocus onClick={() => leave('done')}>
            {t.finish}
          </button>
        ) : (
          <button className="button-primary" data-testid="wizard-next" autoFocus onClick={() => go(step + 1)}>
            {t.next}
          </button>
        )}
        <button className="button-link" data-testid="wizard-skip" onClick={() => leave('skipped')}>
          {t.skip}
        </button>
      </div>
    </section>
  );
}
