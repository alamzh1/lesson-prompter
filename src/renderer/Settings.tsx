import { useEffect, useState } from 'react';
import type { AudioDevice } from '../shared/audio';
import type { PublicSettings, SaveKeyError } from '../shared/ipc';
import { isSttKeyProvider, sttLanguageMismatch, STT_LANGUAGES, STT_PROVIDERS, type SttKeyProvider } from '../shared/stt';
import { WHISPER_MODELS, type WhisperInstallError, type WhisperPlan, type WhisperProgress } from '../shared/whisper';
import { ANSWER_FORMATS, ANSWER_LENGTHS, DEFAULT_PROFILE_ID, MAX_REPLICA_COUNT, MODELS } from '../shared/llm';
import type { CostState } from '../shared/session';
import { GigaamSetup } from './GigaamSetup';
import { vocabularyNote } from './status-line';
import { strings } from './strings';
import { Tooltip } from './Tooltip';
import { applyAppearance } from './appearance';
import { DataSection } from './DataSection';
import { HotkeysSection } from './HotkeysSection';
import { InterviewSection } from './InterviewSection';
import { SoundTest } from './SoundTest';
import { ViewSection } from './ViewSection';

const t = strings.settings;
const COST_POLL_MS = 1000;
/** Общий профиль хранится с русским названием по умолчанию: на английском показываем перевод, пока название не меняли. */
const profileTitle = (profile: { id: string; name: string } | undefined): string => (profile === undefined ? '' : profile.id === DEFAULT_PROFILE_ID && profile.name === 'Общий' ? t.profileGeneral : profile.name);
const usd = (value: number) => `$${value.toFixed(value < 1 ? 4 : 2)}`;

function CostPanel() {
  const [cost, setCost] = useState<CostState | null>(null);
  useEffect(() => {
    const load = () => void window.api.sessionCost().then(setCost);
    load();
    const timer = setInterval(load, COST_POLL_MS);
    return () => clearInterval(timer);
  }, []);
  if (!cost) return null;
  return (
    <section className="field" data-testid="cost">
      <p className="key-state" data-testid="cost-total">
        {t.costTotal(usd(cost.totalUsd))}
      </p>
      <p className="muted" data-testid="cost-llm">
        {t.costLlm(usd(cost.llmUsd), cost.requests)}
      </p>
      <p className="muted" data-testid="cost-tokens">
        {t.costTokens(cost.inputTokens, cost.cacheWriteTokens, cost.cacheReadTokens, cost.outputTokens)}
      </p>
      <p className="muted" data-testid="cost-speech">
        {t.costSpeech(usd(cost.speechUsd), (cost.speechSeconds / 60).toFixed(1))}
      </p>
      {cost.unpriced && <p className="warning">{t.costUnpriced}</p>}
      <p className="muted">{t.costHelp}</p>
    </section>
  );
}

/** Состояние движка и модели; план берётся из main при показе. */
function WhisperStatusLines({ plan, onLoad }: { plan: WhisperPlan | null; onLoad: (plan: WhisperPlan) => void }) {
  useEffect(() => {
    if (!plan) void window.api.whisperPlan().then(onLoad);
  }, [plan, onLoad]);
  if (!plan) return null;
  return (
    <>
      <p className="key-state" data-testid="whisper-engine-state">
        {t.whisperEngine(plan.status.engine)}
      </p>
      <p className="key-state" data-testid="whisper-model-state">
        {t.whisperModelStatus(plan.status.model)}
      </p>
    </>
  );
}

/**
 * Отдельное защищённое окно. Выбор модели — переключатели, а не <select>: выпадающий список
 * рисуется системным окном, которое защита от захвата не закрывает, как и атрибут title.
 */
export function SettingsApp() {
  const [settings, setSettingsState] = useState<PublicSettings | null>(null);
  // Язык и тема этого окна следуют за настройками сразу, как только main их подтвердил.
  const setSettings = (next: PublicSettings) => {
    applyAppearance(next);
    setSettingsState(next);
  };
  const [key, setKey] = useState('');
  const [keyError, setKeyError] = useState<SaveKeyError | null>(null);
  const [prompt, setPrompt] = useState('');
  const [promptSaved, setPromptSaved] = useState(false);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [sttKey, setSttKey] = useState('');
  const [sttKeyError, setSttKeyError] = useState<SaveKeyError | null>(null);
  const [newProfile, setNewProfile] = useState('');
  const [vocabulary, setVocabulary] = useState('');
  const [vocabularySaved, setVocabularySaved] = useState(false);
  const [plan, setPlan] = useState<WhisperPlan | null>(null);
  const [consent, setConsent] = useState(false);
  const [installing, setInstalling] = useState<WhisperProgress | 'start' | null>(null);
  const [installResult, setInstallResult] = useState<{ ok: boolean; error?: WhisperInstallError } | null>(null);

  useEffect(() => {
    void window.api.getSettings().then((s) => {
      setSettings(s);
      setPrompt(s.systemPrompt);
      setVocabulary(s.vocabulary);
    });
    const offProgress = window.api.onWhisperProgress((progress) => setInstalling(progress));
    void window.api.audioDevices().then(setDevices, () => setDevices([]));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void window.api.closeSettings();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      offProgress();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!settings) return null;

  const refresh = () => void window.api.getSettings().then(setSettings);
  const virtualDevices = devices.filter((device) => /blackhole/i.test(device.label));

  const saveKey = async () => {
    const result = await window.api.saveApiKey(key);
    setKeyError(result.error ?? null);
    if (result.ok) {
      setKey('');
      refresh();
    }
  };

  const keyProvider = (settings.sttProvider === 'openai' ? 'openai' : 'deepgram') satisfies SttKeyProvider;
  const hasKeyForProvider = settings.hasSttKeys[keyProvider];

  const saveSttKey = async () => {
    const result = await window.api.saveSttKey(keyProvider, sttKey);
    setSttKeyError(result.error ?? null);
    if (result.ok) {
      setSttKey('');
      refresh();
    }
  };

  const askConsent = () => {
    setInstallResult(null);
    void window.api.whisperPlan().then((next) => {
      setPlan(next);
      setConsent(true);
    });
  };

  const install = async () => {
    if (!plan) return;
    setConsent(false);
    setInstalling('start');
    // Адреса — ровно те, что показаны в согласии.
    const result = await window.api.whisperInstall({
      ...(plan.status.engine ? {} : { engineUrl: plan.engineUrl }),
      ...(plan.status.model ? {} : { modelUrl: plan.modelUrl }),
    });
    setInstalling(null);
    setInstallResult(result);
    setPlan({ ...plan, status: result.status });
  };

  // Сразу на экране: управляемый переключатель иначе откатывался бы до ответа main.
  const patchProfiles = async (patch: Parameters<typeof window.api.setSettings>[0], optimistic?: Partial<PublicSettings>) => {
    if (optimistic) setSettings({ ...settings, ...optimistic });
    const next = await window.api.setSettings(patch);
    setSettings(next);
    setPrompt(next.systemPrompt);
    setPromptSaved(false);
  };
  const profile = settings.profiles.find((p) => p.id === settings.activeProfileId) ?? settings.profiles[0];

  const savePrompt = async (value: string) => {
    setPrompt(value);
    setSettings(await window.api.setSettings({ systemPrompt: value }));
    setPromptSaved(true);
  };

  return (
    <main className="settings" data-testid="settings">
      <header className="settings-head">
        <h1>{t.title}</h1>
        <span className="muted">{t.closeHint}</span>
        <Tooltip text={strings.buttons.closePanel}>
          <button className="button-icon button-close" aria-label={strings.buttons.closePanel} data-testid="settings-close" onClick={() => void window.api.closeSettings()}>
            ×
          </button>
        </Tooltip>
      </header>
      <nav className="settings-nav" aria-label={t.nav.label} data-testid="settings-nav">
        {(['ai', 'interview', 'speech', 'hotkeys', 'view', 'data'] as const).map((id) => (
          <button key={id} className="button-quiet" data-testid={`nav-${id}`} onClick={() => document.getElementById(`section-${id}`)?.scrollIntoView({ block: 'start' })}>
            {t.nav[id]}
          </button>
        ))}
      </nav>
      <h2 id="section-ai" data-testid="section-ai">{t.section}</h2>

      <section className="field">
        <label htmlFor="api-key">{t.keyLabel}</label>
        <p className="key-state" data-testid="key-state">
          {settings.hasApiKey ? t.keySaved : t.keyMissing}
        </p>
        {settings.damagedKeys.anthropic && (
          <p className="warning" data-testid="key-damaged">
            {t.keyDamaged}
          </p>
        )}
        {!settings.encryptionAvailable && (
          <p className="warning" data-testid="no-encryption">
            {t.keyErrors['encryption-unavailable']}
          </p>
        )}
        <div className="row">
          <input
            id="api-key"
            type="password"
            data-testid="api-key"
            value={key}
            placeholder={t.keyPlaceholder}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            onChange={(event) => setKey(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && key) void saveKey();
            }}
          />
          <button className="button-primary" data-testid="save-key" disabled={!key} onClick={() => void saveKey()}>
            {t.saveKey}
          </button>
          {settings.hasApiKey && (
            <button
              className="button-quiet"
              data-testid="delete-key"
              onClick={() => {
                void window.api.deleteApiKey().then(refresh);
              }}
            >
              {t.deleteKey}
            </button>
          )}
        </div>
        {keyError && (
          <p className="warning" data-testid="key-error">
            {t.keyErrors[keyError]}
          </p>
        )}
        <p className="muted">{t.keyHelp}</p>
      </section>

      <fieldset className="field">
        <legend>{t.modelLabel}</legend>
        {MODELS.map((model) => (
          <label className="radio" key={model.id}>
            <input
              type="radio"
              name="model"
              data-testid={`model-${model.id}`}
              checked={settings.model === model.id}
              onChange={() => {
                setSettings({ ...settings, model: model.id });
                void window.api.setSettings({ model: model.id }).then(setSettings);
              }}
            />
            <span>{model.label}</span>
            <span className="muted">{t.modelNotes[model.id] ?? model.note}</span>
          </label>
        ))}
      </fieldset>

      <h2>{t.profileSection}</h2>

      <fieldset className="field" data-testid="profiles">
        <legend>{t.profileLabel}</legend>
        {settings.profiles.map((item) => (
          <label className="radio" key={item.id}>
            <input type="radio" name="profile" data-testid={`profile-${item.id}`} checked={item.id === settings.activeProfileId} onChange={() => void patchProfiles({ activeProfileId: item.id }, { activeProfileId: item.id })} />
            <span>{profileTitle(item)}</span>
          </label>
        ))}
        <div className="row">
          <input data-testid="profile-new-name" aria-label={t.profileName} value={newProfile} placeholder={t.profileNew} spellCheck={false} onChange={(event) => setNewProfile(event.target.value)} />
          <button
            className="button-quiet"
            data-testid="profile-add"
            disabled={!newProfile.trim()}
            onClick={() => {
              void patchProfiles({ addProfile: newProfile });
              setNewProfile('');
            }}
          >
            {t.profileAdd}
          </button>
          {settings.activeProfileId !== DEFAULT_PROFILE_ID && (
            <button className="button-quiet" data-testid="profile-delete" onClick={() => void patchProfiles({ deleteProfile: settings.activeProfileId })}>
              {t.profileDelete}
            </button>
          )}
        </div>
      </fieldset>

      {profile && (
        <>
          <fieldset className="field">
            <legend>{t.lengthLabel}</legend>
            {ANSWER_LENGTHS.map((length) => (
              <label className="radio" key={length}>
                <input type="radio" name="length" data-testid={`length-${length}`} checked={profile.length === length} onChange={() => void patchProfiles({ profile: { id: profile.id, length } }, { profiles: settings.profiles.map((p) => (p.id === profile.id ? { ...p, length } : p)) })} />
                <span>{t.lengths[length]}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="field">
            <legend>{t.formatLabel}</legend>
            {ANSWER_FORMATS.map((format) => (
              <label className="radio" key={format}>
                <input type="radio" name="format" data-testid={`format-${format}`} checked={profile.format === format} onChange={() => void patchProfiles({ profile: { id: profile.id, format } }, { profiles: settings.profiles.map((p) => (p.id === profile.id ? { ...p, format } : p)) })} />
                <span>{t.formats[format]}</span>
              </label>
            ))}
          </fieldset>
        </>
      )}

      <section className="field">
        <label htmlFor="system-prompt">{t.promptLabel}</label>
        <textarea
          id="system-prompt"
          data-testid="system-prompt"
          rows={6}
          value={prompt}
          spellCheck={false}
          onChange={(event) => {
            setPrompt(event.target.value);
            setPromptSaved(false);
          }}
        />
        <div className="row">
          <button className="button-primary" data-testid="save-prompt" onClick={() => void savePrompt(prompt)}>
            {t.promptSave}
          </button>
          <button className="button-quiet" data-testid="reset-prompt" onClick={() => void savePrompt(settings.defaultSystemPrompt)}>
            {t.promptReset}
          </button>
          {promptSaved && <span className="muted">{t.promptSaved}</span>}
        </div>
      </section>

      <h2>{t.contextSection}</h2>

      <section className="field">
        <label htmlFor="replica-count">{t.replicaLabel}</label>
        <input
          id="replica-count"
          type="number"
          min={0}
          max={MAX_REPLICA_COUNT}
          data-testid="replica-count"
          value={settings.replicaCount}
          onChange={(event) => {
            if (event.target.value === '') return;
            setSettings({ ...settings, replicaCount: Number(event.target.value) });
            void window.api.setSettings({ replicaCount: Number(event.target.value) }).then(setSettings);
          }}
        />
        <p className="muted">{t.replicaHelp}</p>
      </section>

      <section className="field">
        <label className="radio">
          <input type="checkbox" data-testid="auto-hint" checked={settings.autoHint} onChange={(event) => {
              setSettings({ ...settings, autoHint: event.target.checked });
              void window.api.setSettings({ autoHint: event.target.checked }).then(setSettings);
            }} />
          <span>{t.autoHintLabel}</span>
        </label>
        <p className="warning" data-testid="auto-hint-warning">
          {t.autoHintWarning}
        </p>
      </section>

      <h2>{t.costSection}</h2>
      <CostPanel />

      <h2 id="section-interview" data-testid="section-interview">{strings.settings.nav.interview}</h2>
      <InterviewSection settings={settings} onSettings={setSettings} />

      <h2 id="section-speech" data-testid="section-speech">{t.speechSection}</h2>

      <fieldset className="field" data-testid="stt-provider">
        <legend>{t.sttProviderLabel}</legend>
        {STT_PROVIDERS.map((provider) => (
          <label className="radio" key={provider}>
            <input type="radio" name="stt-provider" data-testid={`stt-provider-${provider}`} checked={settings.sttProvider === provider} onChange={() => void window.api.setSettings({ sttProvider: provider }).then(setSettings)} />
            <span>{t.sttProviders[provider]}</span>
            {t.sttProviderNotes[provider] && <span className="muted">{t.sttProviderNotes[provider]}</span>}
          </label>
        ))}
      </fieldset>

      {settings.sttProvider === 'gigaam' && (
        <section className="field" data-testid="gigaam">
          <h3>{t.gigaamTitle}</h3>
          <GigaamSetup />
        </section>
      )}

      {isSttKeyProvider(settings.sttProvider) && (
        <section className="field">
          <label htmlFor="stt-key">{keyProvider === 'openai' ? t.openaiKeyLabel : t.sttKeyLabel}</label>
          <p className="key-state" data-testid="stt-key-state">
            {hasKeyForProvider ? t.keySaved : t.keyMissing}
          </p>
          {settings.damagedKeys[keyProvider] && (
            <p className="warning" data-testid="stt-key-damaged">
              {t.keyDamaged}
            </p>
          )}
          <div className="row">
            <input
              id="stt-key"
              type="password"
              data-testid="stt-key"
              value={sttKey}
              placeholder={t.keyPlaceholder}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setSttKey(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && sttKey) void saveSttKey();
              }}
            />
            <button className="button-primary" data-testid="save-stt-key" disabled={!sttKey} onClick={() => void saveSttKey()}>
              {t.saveKey}
            </button>
            {hasKeyForProvider && (
              <button
                className="button-quiet"
                data-testid="delete-stt-key"
                onClick={() => {
                  void window.api.deleteSttKey(keyProvider).then(refresh);
                }}
              >
                {t.deleteKey}
              </button>
            )}
          </div>
          {sttKeyError && (
            <p className="warning" data-testid="stt-key-error">
              {t.keyErrors[sttKeyError]}
            </p>
          )}
          <p className="muted">{keyProvider === 'openai' ? t.openaiKeyHelp : t.sttKeyHelp}</p>
        </section>
      )}

      {settings.sttProvider === 'whisper' && (
        <section className="field" data-testid="whisper">
          <h3>{t.whisperTitle}</h3>
          <fieldset className="field" data-testid="whisper-model">
            <legend>{t.whisperModelLabel}</legend>
            {WHISPER_MODELS.map((model) => (
              <label className="radio" key={model.id}>
                <input type="radio" name="whisper-model" data-testid={`whisper-model-${model.id}`} checked={settings.whisperModel === model.id} onChange={() => void window.api.setSettings({ whisperModel: model.id }).then((next) => { setSettings(next); setPlan(null); })} />
                <span>{t.whisperModels[model.id] ?? model.label}</span>
              </label>
            ))}
          </fieldset>
          <WhisperStatusLines onLoad={setPlan} plan={plan} key={settings.whisperModel} />
          {plan && !(plan.status.engine && plan.status.model) && !consent && !installing && (
            <button className="button-primary" data-testid="whisper-install" onClick={askConsent}>
              {t.whisperInstall}
            </button>
          )}
          {consent && plan && (
            <div className="warning" data-testid="whisper-consent" role="alert">
              <p>{t.whisperConsentTitle}</p>
              <ul>
                {!plan.status.engine && <li data-testid="whisper-consent-engine">{t.whisperConsentEngine((plan.engineBytes / 1e6).toFixed(0), plan.engineUrl)}</li>}
                {!plan.status.model && <li data-testid="whisper-consent-model">{t.whisperConsentModel((plan.modelBytes / 1e6).toFixed(0), plan.modelUrl)}</li>}
              </ul>
              <p>{t.whisperConsentSum}</p>
              <div className="row">
                <button className="button-primary" data-testid="whisper-consent-ok" onClick={() => void install()}>
                  {t.whisperConsentOk}
                </button>
                <button className="button-quiet" data-testid="whisper-consent-cancel" onClick={() => setConsent(false)}>
                  {t.whisperConsentCancel}
                </button>
              </div>
            </div>
          )}
          {installing && (
            <p className="muted" data-testid="whisper-progress">
              {installing === 'start' ? t.whisperProgress['engine-download'] : `${t.whisperProgress[installing.step]}: ${installing.total > 0 ? Math.min(100, Math.round((installing.done / installing.total) * 100)) : 0}%`}
            </p>
          )}
          {installResult && (
            <p className={installResult.ok ? 'muted' : 'warning'} data-testid="whisper-result">
              {installResult.ok ? t.whisperDone : t.whisperErrors[installResult.error ?? 'download-failed']}
            </p>
          )}
        </section>
      )}

      <section className="field">
        <label htmlFor="vocabulary">{t.vocabularyLabel(profileTitle(settings.profiles.find((p) => p.id === settings.activeProfileId)))}</label>
        <textarea
          id="vocabulary"
          data-testid="vocabulary"
          rows={4}
          value={vocabulary}
          placeholder={t.vocabularyPlaceholder}
          spellCheck={false}
          onChange={(event) => {
            setVocabulary(event.target.value);
            setVocabularySaved(false);
          }}
        />
        <div className="row">
          <button
            className="button-primary"
            data-testid="save-vocabulary"
            onClick={() =>
              void window.api.setSettings({ vocabulary }).then((next) => {
                setSettings(next);
                setVocabulary(next.vocabulary);
                setVocabularySaved(true);
              })
            }
          >
            {t.vocabularySave}
          </button>
          {vocabularySaved && <span className="muted" data-testid="vocabulary-saved">{t.vocabularySavedNote}</span>}
        </div>
        <p className="muted">{t.vocabularyHelp}</p>
        <p className="muted" data-testid="vocabulary-engine-note">
          {vocabularyNote(settings.sttProvider, settings.vocabulary.split('\n').filter(Boolean))}
        </p>
      </section>

      <fieldset className="field" data-testid="stt-language">
        <legend>{t.sttLanguageLabel}</legend>
        {STT_LANGUAGES.map((language) => (
          <label className="radio" key={language}>
            <input type="radio" name="stt-language" data-testid={`stt-language-${language}`} checked={settings.sttLanguage === language} onChange={() => void window.api.setSettings({ sttLanguage: language }).then(setSettings)} />
            <span>{t.sttLanguages[language]}</span>
            {t.sttLanguageNotes[language] && <span className="muted">{t.sttLanguageNotes[language]}</span>}
          </label>
        ))}
        {sttLanguageMismatch(settings.sttProvider, settings.sttLanguage) && (
          <div className="warning" data-testid="stt-language-warning" role="alert">
            <p>{t.sttLanguageGigaam}</p>
            <button className="button-quiet" data-testid="stt-language-fix" onClick={() => void window.api.setSettings({ sttLanguage: 'ru' }).then(setSettings)}>
              {t.sttLanguageGigaamFix}
            </button>
          </div>
        )}
        <p className="muted">{t.audioRestart}</p>
      </fieldset>

      <h2>{t.audioSection}</h2>

      <fieldset className="field" data-testid="mic-list">
        <legend>{t.micLabel}</legend>
        <label className="radio">
          <input type="radio" name="mic" data-testid="mic-default" checked={!settings.micId} onChange={() => void window.api.setSettings({ micId: null }).then(setSettings)} />
          <span>{t.micDefault}</span>
        </label>
        {devices.map((device, index) => (
          <label className="radio" key={device.id}>
            <input type="radio" name="mic" data-testid={`mic-${device.id}`} checked={settings.micId === device.id} onChange={() => void window.api.setSettings({ micId: device.id }).then(setSettings)} />
            <span>{device.label || t.micUnnamed(index + 1)}</span>
          </label>
        ))}
      </fieldset>

      <section className="field">
        <label className="radio">
          <input type="checkbox" data-testid="system-audio" checked={settings.systemAudio} onChange={(event) => void window.api.setSettings({ systemAudio: event.target.checked }).then(setSettings)} />
          <span>{t.systemAudioLabel}</span>
        </label>
        <p className="muted">{t.systemAudioHelp}</p>
        {settings.systemAudio && virtualDevices.length > 0 && (
          <fieldset className="field" data-testid="system-source">
            <legend>{t.systemSourceLabel}</legend>
            <label className="radio">
              <input type="radio" name="system-source" data-testid="system-source-default" checked={!settings.systemDeviceId} onChange={() => void window.api.setSettings({ systemDeviceId: null }).then(setSettings)} />
              <span>{t.systemSourceDefault}</span>
            </label>
            {virtualDevices.map((device) => (
              <label className="radio" key={device.id}>
                <input type="radio" name="system-source" data-testid={`system-source-${device.id}`} checked={settings.systemDeviceId === device.id} onChange={() => void window.api.setSettings({ systemDeviceId: device.id }).then(setSettings)} />
                <span>{device.label}</span>
              </label>
            ))}
          </fieldset>
        )}
        <p className="muted">{t.audioRestart}</p>
      </section>

      <h3>{t.soundTestTitle}</h3>
      <p className="muted">{t.soundTestHelp}</p>
      <SoundTest prefix="settings" provider={settings.sttProvider} />

      <h2 id="section-hotkeys" data-testid="section-hotkeys">{t.hotkeysSection}</h2>
      <HotkeysSection settings={settings} onSettings={setSettings} />

      <h2 id="section-view" data-testid="section-view">{t.viewSection}</h2>
      <ViewSection settings={settings} onSettings={setSettings} />

      <h2 id="section-data" data-testid="section-data">{t.dataSection}</h2>
      <DataSection settings={settings} onSettings={setSettings} />
    </main>
  );
}
