import { useState } from 'react';
import type { ErrorReportResult, ExportOutcome, PublicSettings } from '../shared/ipc';
import { strings } from './strings';

/** «Данные»: папка экспорта, экспорт урока, очистка истории, возврат к мастеру. */
export function DataSection({ settings, onSettings }: { settings: PublicSettings; onSettings(next: PublicSettings): void }) {
  const t = strings.settings;
  const [result, setResult] = useState<ExportOutcome | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [cleared, setCleared] = useState(false);

  const pick = async () => {
    const dir = await window.api.exportPickDir();
    if (dir !== null) onSettings(await window.api.getSettings());
  };

  return (
    <div data-testid="data">
      <p className="muted">{t.dataHelp}</p>
      <div className="field">
        <label>{t.exportDirLabel}</label>
        <p className="key-state" data-testid="export-dir">
          {settings.exportDir}
        </p>
        {settings.exportDirIsDefault && <p className="muted">{t.exportDirDefault(settings.exportDir)}</p>}
        <div className="row">
          <button className="button-quiet" data-testid="export-dir-pick" onClick={() => void pick()}>
            {t.exportDirChoose}
          </button>
          {!settings.exportDirIsDefault && (
            <button className="button-quiet" data-testid="export-dir-reset" onClick={() => void window.api.setSettings({ exportDir: null }).then(onSettings)}>
              {t.exportDirReset}
            </button>
          )}
        </div>
        <div className="row">
          <button className="button-primary" data-testid="export-now" onClick={() => void window.api.exportLesson().then(setResult)}>
            {t.exportNow}
          </button>
        </div>
        {result && (
          <p className={result.ok ? 'key-state' : 'warning'} data-testid="export-result" data-ok={result.ok}>
            {result.ok ? t.exportDone(result.name) : t.exportErrors[result.error]}
          </p>
        )}
      </div>
      <div className="field">
        <p className="muted">{t.clearHelp}</p>
        <div className="row">
          {!confirming ? (
            <button className="button-quiet" data-testid="clear-history" onClick={() => { setCleared(false); setConfirming(true); }}>
              {t.clearHistory}
            </button>
          ) : (
            <>
              <button className="button-primary" data-testid="clear-history-confirm" autoFocus onClick={() => void window.api.clearHistory().then(() => { setConfirming(false); setCleared(true); setResult(null); })}>
                {t.clearConfirm}
              </button>
              <button className="button-quiet" data-testid="clear-history-cancel" onClick={() => setConfirming(false)}>
                {t.clearCancel}
              </button>
            </>
          )}
          {cleared && (
            <span className="muted" data-testid="history-cleared">
              {t.historyCleared}
            </span>
          )}
        </div>
      </div>
      <ReportField />
      <div className="field">
        <button className="button-quiet" data-testid="open-wizard" onClick={() => void window.api.openWizard()}>
          {t.wizardOpen}
        </button>
      </div>
    </div>
  );
}

/** Отчёт об ошибке: сначала видно, что войдёт в файл, потом системный диалог сохранения. В сеть ничего не уходит. */
function ReportField() {
  const t = strings.settings;
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ErrorReportResult | null>(null);
  const save = async () => {
    setBusy(true);
    const next = await window.api.saveErrorReport();
    setBusy(false);
    // Отмена в диалоге — просто возврат к кнопке, без сообщения.
    if (!next.ok && next.error === 'cancelled') return;
    setResult(next);
    setPreview(false);
  };
  return (
    <div className="field" data-testid="report">
      <label>{t.reportTitle}</label>
      <p className="muted">{t.reportHelp}</p>
      {!preview ? (
        <div className="row">
          <button className="button-quiet" data-testid="report-open" onClick={() => { setResult(null); setPreview(true); }}>
            {t.reportButton}
          </button>
        </div>
      ) : (
        <div data-testid="report-preview">
          <p>{t.reportIncludesTitle}</p>
          <ul>
            {t.reportIncludes.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p className="muted">{t.reportExcludes}</p>
          <div className="row">
            <button className="button-primary" data-testid="report-save" autoFocus disabled={busy} onClick={() => void save()}>
              {t.reportSave}
            </button>
            <button className="button-quiet" data-testid="report-cancel" disabled={busy} onClick={() => setPreview(false)}>
              {t.reportCancel}
            </button>
          </div>
        </div>
      )}
      {result && (
        <p className={result.ok ? 'key-state' : 'warning'} data-testid="report-result" data-ok={result.ok}>
          {result.ok ? t.reportSaved(result.name) : t.reportFailed}
        </p>
      )}
    </div>
  );
}
