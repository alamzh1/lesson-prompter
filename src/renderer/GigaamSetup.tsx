import { useEffect, useState } from 'react';
import type { GigaamInstallError, GigaamPlan, GigaamProgress } from '../shared/gigaam';
import { strings } from './strings';

const mb = (bytes: number) => (bytes / 1e6).toFixed(0);

/**
 * Модель GigaAM: состояние, окно согласия с адресом и лицензией, ход загрузки с отменой, понятные ошибки.
 * Общая для настроек и мастера первого запуска. Без нажатия «Согласен» сеть не трогается.
 * Сама загрузка живёт в main: ход и итог приходят всем окнам, а план отдаёт их окну, открытому позже начала.
 * background — только ход и ошибка, для шагов мастера, где модель не выбирают.
 */
export function GigaamSetup({ background = false }: { background?: boolean }) {
  const t = strings.settings;
  const [plan, setPlan] = useState<GigaamPlan | null>(null);
  const [consent, setConsent] = useState(false);
  const [installing, setInstalling] = useState<GigaamProgress | null>(null);
  const [result, setResult] = useState<{ ok: boolean; error?: GigaamInstallError } | null>(null);

  useEffect(() => {
    const load = () =>
      void window.api.gigaamPlan().then((next) => {
        setPlan(next);
        setInstalling(next.installing);
        setResult(next.lastResult);
      });
    load();
    // Окно настроек могло стоять открытым, пока движок признал модель негодной.
    window.addEventListener('focus', load);
    const offProgress = window.api.onGigaamProgress((progress) => {
      setResult(null);
      setInstalling(progress);
    });
    const offResult = window.api.onGigaamResult((outcome) => {
      setInstalling(null);
      setResult(outcome.error ? { ok: false, error: outcome.error } : { ok: true });
      setPlan((current) => (current ? { ...current, status: outcome.status } : current));
    });
    return () => {
      window.removeEventListener('focus', load);
      offProgress();
      offResult();
    };
  }, []);

  if (!plan) return null;

  const install = async () => {
    setConsent(false);
    // Адрес — ровно тот, что показан в согласии. Ход и итог придут событиями; здесь только отказ, который итогом не считается.
    const outcome = await window.api.gigaamInstall({ url: plan.url });
    if (outcome.error === 'not-consented') setResult({ ok: false, error: outcome.error });
  };

  const percent = installing && installing.total > 0 ? Math.min(100, Math.round((installing.done / installing.total) * 100)) : 0;
  const stateText = plan.status.damaged ? t.gigaamDamaged : plan.status.ready ? t.gigaamReady : t.gigaamMissing;

  return (
    <div className="field" data-testid="gigaam-setup">
      {!background && (
        <p className={plan.status.ready ? 'key-state' : 'warning'} data-testid="gigaam-state" data-ready={plan.status.ready} data-damaged={plan.status.damaged === true}>
          {stateText}
        </p>
      )}
      {!background && !consent && !installing && (
        <button className={plan.status.ready ? 'button-quiet' : 'button-primary'} data-testid="gigaam-download" onClick={() => setConsent(true)}>
          {plan.status.ready || plan.status.damaged ? t.gigaamReinstall : t.gigaamDownload}
        </button>
      )}
      {!background && consent && (
        <div className="warning" data-testid="gigaam-consent" role="alert">
          <p>{t.gigaamConsentTitle}</p>
          <ul>
            <li data-testid="gigaam-consent-file">{t.gigaamConsentFile(mb(plan.bytes), mb(plan.unpackedBytes), plan.url)}</li>
            <li data-testid="gigaam-consent-license">{t.gigaamConsentLicense(plan.license, plan.licenseUrl)}</li>
          </ul>
          <p>{t.gigaamConsentSum}</p>
          <div className="row">
            <button className="button-primary" data-testid="gigaam-consent-ok" onClick={() => void install()}>
              {t.gigaamConsentOk}
            </button>
            <button className="button-quiet" data-testid="gigaam-consent-cancel" onClick={() => setConsent(false)}>
              {t.gigaamConsentCancel}
            </button>
          </div>
        </div>
      )}
      {installing && (
        <div className="row">
          <p className="muted" data-testid="gigaam-progress">
            {`${t.gigaamProgress[installing.step]}: ${percent}%`}
          </p>
          <button className="button-quiet" data-testid="gigaam-cancel" onClick={() => void window.api.gigaamCancel()}>
            {t.gigaamCancel}
          </button>
        </div>
      )}
      {result && !(background && result.ok) && (
        <p className={result.ok ? 'muted' : 'warning'} data-testid="gigaam-result" data-error={result.error}>
          {result.ok ? t.gigaamDone : t.gigaamErrors[result.error ?? 'download-failed']}
        </p>
      )}
    </div>
  );
}
