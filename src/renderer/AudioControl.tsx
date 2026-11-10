import { useAppStore } from './store';
import { audioErrorText, strings } from './strings';
import { hk } from './hotkey-labels';
import { DEFAULT_STT_PROVIDER } from '../shared/stt';
import { listenTip } from './status-line';
import { Tooltip } from './Tooltip';
import type { AudioSource } from '../shared/audio';

const isMac = navigator.userAgent.includes('Macintosh');
const SOURCES: AudioSource[] = ['teacher', 'student'];

/** Индикатор записи в верхней панели: виден на любой вкладке. */
export function RecordIndicator() {
  const phase = useAppStore((s) => s.audio?.phase ?? 'off');
  return (
    <Tooltip text={strings.audio.phase[phase]}>
      <span className="audio" data-testid="record-indicator" role="img" aria-label={strings.audio.phase[phase]}>
        <span className={`audio-dot audio-dot-${phase}`} data-testid="audio-dot" data-phase={phase} aria-hidden />
      </span>
    </Tooltip>
  );
}

/** Полоска уровня: подписана только на свой источник, а transform не трогает раскладку и почти не перерисовывает окно. */
function LevelBar({ source }: { source: AudioSource }) {
  const level = useAppStore((s) => s.audioLevels[source]);
  return (
    <Tooltip text={strings.audio.source[source]}>
      <span className="audio-level" data-testid={`audio-level-${source}`} data-level={level} aria-label={strings.audio.source[source]}>
        <span className={`audio-level-fill audio-level-${source}`} style={{ transform: `scaleX(${level})` }} />
      </span>
    </Tooltip>
  );
}

/** Источник, «Слушать» и уровни. Интерфейс видит только состояние и уровень, не сам звук. */
export function ListenControls() {
  const audio = useAppStore((s) => s.audio);
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const phase = audio?.phase ?? 'off';
  const running = phase === 'listening' || phase === 'reconnecting' || phase === 'starting';
  const hotkey = hk('listen');

  const chooseSource = (systemAudio: boolean) => {
    void window.api.setSettings({ systemAudio }).then((next) => {
      setSettings(next);
      // Идёт запись: новый набор источников действует сразу.
      if (running) void window.api.audioToggle(true);
    });
  };

  return (
    <div className="listen" data-testid="audio-control">
      <Tooltip text={`${strings.audio.phase[phase]}. ${running ? strings.audio.stopTip : listenTip(settings?.sttProvider ?? DEFAULT_STT_PROVIDER)}. ${hotkey}`}>
        <button className="button-quiet audio-toggle" data-testid="audio-toggle" aria-label={running ? strings.audio.stop : strings.audio.listen} onClick={() => void window.api.audioToggle()}>
          {running ? strings.audio.stop : strings.audio.listen}
        </button>
      </Tooltip>
      {SOURCES.map((source) => (
        <LevelBar key={source} source={source} />
      ))}
      <div className="source-switch" role="radiogroup" aria-label={strings.audio.sourceSwitch.label}>
        {([true, false] as const).map((system) => (
          <Tooltip key={String(system)} text={system ? strings.audio.sourceSwitch.bothTip : strings.audio.sourceSwitch.micTip}>
            <button
              className={`source-option${settings?.systemAudio === system ? ' source-option-active' : ''}`}
              role="radio"
              aria-checked={settings?.systemAudio === system}
              data-testid={system ? 'source-both' : 'source-mic'}
              onClick={() => chooseSource(system)}
            >
              {system ? strings.audio.sourceSwitch.both : strings.audio.sourceSwitch.mic}
            </button>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}

export function AudioErrors() {
  const audio = useAppStore((s) => s.audio);
  if (!audio) return null;
  return (
    <>
      {SOURCES.map((source) => {
        const error = audio[source].error;
        return error ? (
          <p className="warning audio-error" key={source} data-testid={`audio-error-${source}`} role="alert">
            {strings.audio.source[source]}: {audioErrorText(error, isMac)}
          </p>
        ) : null;
      })}
    </>
  );
}
