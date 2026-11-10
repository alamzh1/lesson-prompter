import { useState } from 'react';
import { ANSWER_LENGTHS } from '../shared/llm';
import {
  APP_MODES, END_PAUSE_MAX_MS, END_PAUSE_MIN_MS, MAX_CONTEXT_LENGTH, MAX_FIELD_LENGTH, MAX_RESUME_LENGTH, MAX_WORK_ENTRIES, type CandidateProfile,
} from '../shared/interview';
import type { PublicSettings } from '../shared/ipc';
import { addWork, clampPauseMs, removeWork, updateWork } from './interview-view';
import { strings } from './strings';

type TextField = Exclude<keyof CandidateProfile, 'experience'>;
const SHORT_FIELDS = ['name', 'targetRole'] as const;
const LONG_FIELDS = ['education', 'skills', 'projects', 'techStack', 'salary', 'relocation', 'unconfirmed'] as const;
const WORK_KEYS = ['company', 'role', 'period', 'duties', 'results'] as const;

/** Поле с видимым пределом: лишнее не набирается, а не теряется при сохранении. */
function Limited({ id, testId, label, help, value, max, rows, onChange }: { id: string; testId: string; label: string; help?: string; value: string; max: number; rows?: number; onChange(value: string): void }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {rows ? (
        <textarea id={id} data-testid={testId} rows={rows} value={value} maxLength={max} spellCheck={false} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input id={id} data-testid={testId} value={value} maxLength={max} spellCheck={false} onChange={(event) => onChange(event.target.value)} />
      )}
      <span className="muted field-limit" data-testid={`${testId}-limit`}>
        {strings.interview.settings.limit(value.length, max)}
      </span>
      {help && <p className="muted">{help}</p>}
    </div>
  );
}

/** Раздел «Собеседование» окна настроек: режим, профиль кандидата, резюме, контекст, промпт, длина, авто, снимок, конспект, пауза, источник. */
export function InterviewSection({ settings, onSettings }: { settings: PublicSettings; onSettings(next: PublicSettings): void }) {
  const t = strings.interview.settings;
  const current = settings.interview;
  const [candidate, setCandidate] = useState<CandidateProfile>(current.candidate);
  const [context, setContext] = useState(current.context);
  const [profileSaved, setProfileSaved] = useState(false);
  const [prompt, setPrompt] = useState(current.systemPrompt ?? settings.defaultInterviewPrompt);
  const [promptSaved, setPromptSaved] = useState(false);
  const [pause, setPause] = useState(String(current.endPauseMs));

  const patch = (interview: Parameters<typeof window.api.setSettings>[0]['interview']) => {
    void window.api.setSettings({ interview }).then(onSettings);
  };
  // Сразу на экране: управляемый переключатель иначе откатывался бы до ответа main.
  const patchNow = (interview: NonNullable<Parameters<typeof window.api.setSettings>[0]['interview']>) => {
    onSettings({ ...settings, interview: { ...current, ...interview, candidate: current.candidate } });
    patch(interview);
  };
  const edit = (field: TextField, value: string) => {
    setCandidate({ ...candidate, [field]: value });
    setProfileSaved(false);
  };
  const editWork = (next: CandidateProfile['experience']) => {
    setCandidate({ ...candidate, experience: next });
    setProfileSaved(false);
  };
  const saveProfile = () => {
    void window.api.setSettings({ interview: { candidate, context } }).then((next) => {
      onSettings(next);
      setProfileSaved(true);
    });
  };
  const savePrompt = (value: string) => {
    void window.api.setSettings({ interview: { systemPrompt: value } }).then((next) => {
      onSettings(next);
      setPrompt(next.interview.systemPrompt ?? next.defaultInterviewPrompt);
      setPromptSaved(true);
    });
  };
  const commitPause = () => {
    const value = clampPauseMs(Number(pause));
    setPause(String(value));
    if (value !== current.endPauseMs) patchNow({ endPauseMs: value });
  };

  return (
    <div data-testid="interview-settings">
      <fieldset className="field" data-testid="mode-setting">
        <legend>{t.modeLabel}</legend>
        {APP_MODES.map((mode) => (
          <label className="radio" key={mode}>
            <input
              type="radio"
              name="app-mode"
              data-testid={`mode-setting-${mode}`}
              checked={settings.mode === mode}
              onChange={() => {
                onSettings({ ...settings, mode });
                void window.api.setSettings({ mode }).then(onSettings);
              }}
            />
            <span>{strings.interview.modes[mode]}</span>
          </label>
        ))}
      </fieldset>

      <h3>{t.profileTitle}</h3>
      <p className="muted">{t.profileHelp}</p>
      {SHORT_FIELDS.map((field) => (
        <Limited key={field} id={`candidate-${field}`} testId={`candidate-${field}`} label={t.fields[field]} value={candidate[field]} max={MAX_FIELD_LENGTH} onChange={(value) => edit(field, value)} />
      ))}
      {LONG_FIELDS.slice(0, 2).map((field) => (
        <Limited key={field} id={`candidate-${field}`} testId={`candidate-${field}`} label={t.fields[field]} value={candidate[field]} max={MAX_FIELD_LENGTH} rows={3} onChange={(value) => edit(field, value)} />
      ))}

      <fieldset className="field" data-testid="work-list">
        <legend>{t.experience}</legend>
        {candidate.experience.map((work, index) => (
          <div className="work-card" key={index} data-testid={`work-${index}`}>
            <h4>{t.workTitle(index + 1)}</h4>
            {WORK_KEYS.map((key) => (
              <Limited
                key={key}
                id={`work-${index}-${key}`}
                testId={`work-${index}-${key}`}
                label={t.work[key]}
                value={work[key]}
                max={MAX_FIELD_LENGTH}
                {...(key === 'duties' || key === 'results' ? { rows: 3 } : {})}
                onChange={(value) => editWork(updateWork(candidate.experience, index, key, value))}
              />
            ))}
            <button className="button-quiet" data-testid={`work-remove-${index}`} onClick={() => editWork(removeWork(candidate.experience, index))}>
              {t.workRemove}
            </button>
          </div>
        ))}
        <div className="row">
          <button className="button-quiet" data-testid="work-add" disabled={candidate.experience.length >= MAX_WORK_ENTRIES} onClick={() => editWork(addWork(candidate.experience))}>
            {t.workAdd}
          </button>
          {candidate.experience.length >= MAX_WORK_ENTRIES && <span className="muted">{t.workLimit(MAX_WORK_ENTRIES)}</span>}
        </div>
      </fieldset>

      {LONG_FIELDS.slice(2).map((field) => (
        <Limited key={field} id={`candidate-${field}`} testId={`candidate-${field}`} label={t.fields[field]} value={candidate[field]} max={MAX_FIELD_LENGTH} rows={field === 'unconfirmed' ? 3 : 2} onChange={(value) => edit(field, value)} />
      ))}
      <Limited id="candidate-resumeText" testId="candidate-resumeText" label={t.fields.resumeText} help={t.resumeHelp} value={candidate.resumeText} max={MAX_RESUME_LENGTH} rows={8} onChange={(value) => edit('resumeText', value)} />
      <Limited
        id="interview-context"
        testId="interview-context"
        label={t.contextLabel}
        help={t.contextHelp}
        value={context}
        max={MAX_CONTEXT_LENGTH}
        rows={3}
        onChange={(value) => {
          setContext(value);
          setProfileSaved(false);
        }}
      />
      <div className="row field">
        <button className="button-primary" data-testid="candidate-save" onClick={saveProfile}>
          {t.profileSave}
        </button>
        {profileSaved && (
          <span className="muted" data-testid="candidate-saved" role="status">
            {t.profileSaved}
          </span>
        )}
      </div>

      <section className="field">
        <label htmlFor="interview-prompt">{t.promptLabel}</label>
        <textarea
          id="interview-prompt"
          data-testid="interview-prompt"
          rows={8}
          value={prompt}
          spellCheck={false}
          onChange={(event) => {
            setPrompt(event.target.value);
            setPromptSaved(false);
          }}
        />
        <div className="row">
          <button className="button-primary" data-testid="interview-prompt-save" onClick={() => savePrompt(prompt)}>
            {t.promptSave}
          </button>
          <button className="button-quiet" data-testid="interview-prompt-reset" onClick={() => savePrompt('')}>
            {t.promptReset}
          </button>
          {promptSaved && <span className="muted">{t.promptSaved}</span>}
        </div>
      </section>

      <fieldset className="field">
        <legend>{t.lengthLabel}</legend>
        {ANSWER_LENGTHS.map((length) => (
          <label className="radio" key={length}>
            <input type="radio" name="interview-length" data-testid={`interview-length-${length}`} checked={current.length === length} onChange={() => patchNow({ length })} />
            <span>{t.lengths[length]}</span>
          </label>
        ))}
      </fieldset>

      <section className="field">
        <label className="radio">
          <input type="checkbox" data-testid="interview-auto-setting" checked={current.autoAnswer} onChange={(event) => patchNow({ autoAnswer: event.target.checked })} />
          <span>{t.autoLabel}</span>
        </label>
        <p className="warning" data-testid="interview-auto-warning">
          {t.autoWarning}
        </p>
      </section>

      <section className="field">
        <label className="radio">
          <input type="checkbox" data-testid="interview-screen-setting" checked={current.withScreen} onChange={(event) => patchNow({ withScreen: event.target.checked })} />
          <span>{t.screenLabel}</span>
        </label>
        <p className="muted">{t.screenHelp}</p>
      </section>

      <section className="field">
        <label className="radio">
          <input type="checkbox" data-testid="interview-notes-setting" checked={current.useNotes} onChange={(event) => patchNow({ useNotes: event.target.checked })} />
          <span>{t.notesLabel}</span>
        </label>
        <p className="muted">{t.notesHelp}</p>
      </section>

      <section className="field">
        <label htmlFor="interview-pause">{t.pauseLabel}</label>
        <input
          id="interview-pause"
          type="number"
          min={END_PAUSE_MIN_MS}
          max={END_PAUSE_MAX_MS}
          step={100}
          data-testid="interview-pause"
          value={pause}
          onChange={(event) => setPause(event.target.value)}
          onBlur={commitPause}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitPause();
          }}
        />
        <p className="muted">{t.pauseHelp(END_PAUSE_MIN_MS, END_PAUSE_MAX_MS)}</p>
      </section>

      <fieldset className="field">
        <legend>{t.sourceLabel}</legend>
        {(['student', 'teacher'] as const).map((source) => (
          <label className="radio" key={source}>
            <input type="radio" name="interviewer-source" data-testid={`interviewer-source-${source}`} checked={current.interviewerSource === source} onChange={() => patchNow({ interviewerSource: source })} />
            <span>{t.sources[source]}</span>
          </label>
        ))}
        <p className="muted">{t.sourceHelp}</p>
      </fieldset>
    </div>
  );
}
