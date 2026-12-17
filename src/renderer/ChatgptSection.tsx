import { useEffect, useState } from 'react';
import type { HintErrorCode, PublicSettings } from '../shared/ipc';
import { hintErrorText, strings } from './strings';

type PlanModels = { state: 'idle' | 'loading' } | { state: 'ready'; models: { id: string; label: string }[]; defaultModel: string } | { state: 'error'; error: HintErrorCode };

/** Строка состояния входа: окно знает только состояние и почту, токенов здесь нет. */
function stateText(settings: PublicSettings): string {
  const t = strings.settings;
  const { state, email } = settings.chatgpt;
  if (state === 'signed-in') return email ? t.chatgptSignedIn(email) : t.chatgptSignedInNoEmail;
  if (state === 'signing-in') return t.chatgptSigningIn;
  if (state === 'expired') return t.chatgptExpired;
  return t.chatgptSignedOut;
}

/**
 * Вход через подписку ChatGPT: кнопка, ожидание браузера с «Отменой», «Выйти», ошибка словами,
 * одноразовое предупреждение о лимите. prefix различает копии в настройках и в мастере.
 */
export function ChatgptSignIn({ settings, onSettings, prefix = '' }: { settings: PublicSettings; onSettings(next: PublicSettings): void; prefix?: string }) {
  const t = strings.settings;
  const id = (name: string) => `${prefix}chatgpt-${name}`;
  const { state, error } = settings.chatgpt;
  const refresh = () => void window.api.getSettings().then(onSettings);
  const signIn = () => {
    onSettings({ ...settings, chatgpt: { state: 'signing-in', ...(settings.chatgpt.email ? { email: settings.chatgpt.email } : {}) } });
    void window.api.chatgptSignIn().then(refresh);
  };
  const dismissNotice = () => {
    onSettings({ ...settings, chatgptNoticeShown: true });
    void window.api.setSettings({ chatgptNoticeShown: true }).then(onSettings);
  };
  return (
    <section className="field">
      <p className={state === 'expired' ? 'warning' : 'key-state'} data-testid={id('state')}>
        {stateText(settings)}
      </p>
      {error && state !== 'signing-in' && (
        <p className="warning" data-testid={id('error')} role="alert">
          {t.chatgptErrors[error]}
        </p>
      )}
      <div className="row">
        {(state === 'signed-out' || state === 'expired') && (
          <button className="button-primary" data-testid={id('sign-in')} onClick={signIn}>
            {t.chatgptSignIn}
          </button>
        )}
        {state === 'signing-in' && (
          <button className="button-quiet" data-testid={id('cancel')} onClick={() => void window.api.chatgptCancelSignIn()}>
            {t.chatgptCancel}
          </button>
        )}
        {state === 'signed-in' && (
          <button className="button-quiet" data-testid={id('sign-out')} onClick={() => void window.api.chatgptSignOut().then(refresh)}>
            {t.chatgptSignOut}
          </button>
        )}
      </div>
      {state === 'signed-in' && !settings.chatgptNoticeShown && (
        <div className="caveat" data-testid={id('notice')} role="status">
          <p>{t.chatgptNotice}</p>
          <div className="row">
            <button className="button-link" data-testid={id('usage')} onClick={() => void window.api.chatgptOpenUsage()}>
              {t.chatgptUsage}
            </button>
            <button className="button-primary" data-testid={id('notice-ok')} onClick={dismissNotice}>
              {t.chatgptNoticeOk}
            </button>
          </div>
        </div>
      )}
      <p className="muted">{t.chatgptHelp}</p>
    </section>
  );
}

/** Модели подписки: список от OpenAI для этого аккаунта (visibility == "list"), по умолчанию первая. */
export function ChatgptModels({ settings, onSettings }: { settings: PublicSettings; onSettings(next: PublicSettings): void }) {
  const t = strings.settings;
  const [models, setModels] = useState<PlanModels>({ state: 'idle' });
  const signedIn = settings.chatgpt.state === 'signed-in';
  const who = settings.chatgpt.email ?? '';
  const load = () => {
    setModels({ state: 'loading' });
    void window.api.chatgptModels().then((result) => setModels(result.ok ? { state: 'ready', models: result.models, defaultModel: result.defaultModel } : { state: 'error', error: result.error }));
  };
  useEffect(() => {
    if (signedIn) load();
    else setModels({ state: 'idle' });
  }, [signedIn, who]);
  if (!signedIn) return null;
  const chosen = settings.chatgptModel ?? (models.state === 'ready' ? models.defaultModel : settings.answer.model);
  const pick = (model: { id: string; label: string }) => {
    onSettings({ ...settings, chatgptModel: model.id, answer: { ...settings.answer, model: model.id, modelLabel: model.label } });
    void window.api.setSettings({ chatgptModel: model.id }).then(onSettings);
  };
  return (
    <fieldset className="field" data-testid="chatgpt-models">
      <legend>{t.chatgptModelLabel}</legend>
      {models.state === 'loading' && <p className="muted" data-testid="chatgpt-models-loading">{t.chatgptModelsLoading}</p>}
      {models.state === 'error' && (
        <p className="warning" data-testid="chatgpt-models-error">
          {t.chatgptModelsFailed(hintErrorText({ code: models.error }, 'chatgpt'))}{' '}
          <button className="button-link" data-testid="chatgpt-models-retry" onClick={load}>
            {t.openaiModelsRetry}
          </button>
        </p>
      )}
      {models.state === 'ready' &&
        models.models.map((model) => (
          <label className="radio" key={model.id}>
            <input type="radio" name="chatgpt-model" data-testid={`chatgpt-model-${model.id}`} checked={chosen === model.id} onChange={() => pick(model)} />
            <span>{model.label}</span>
            {model.id === models.defaultModel && <span className="muted">{t.openaiModelDefault}</span>}
          </label>
        ))}
    </fieldset>
  );
}
