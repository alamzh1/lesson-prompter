import { useState } from 'react';
import type { AudioSource } from '../shared/audio';
import type { AudioTestResult } from '../shared/ipc';
import type { SttProviderName } from '../shared/stt';
import { soundTestNotice } from './status-line';
import { audioErrorText, strings } from './strings';

const isMac = navigator.userAgent.includes('Macintosh');
const SOURCES: AudioSource[] = ['teacher', 'student'];

function lineFor(source: AudioSource, result: AudioTestResult): string {
  const who = strings.audio.source[source];
  const part = result[source];
  if (part.error) return strings.settings.soundFailed(who, audioErrorText(part.error, isMac));
  if (part.off) return strings.settings.soundOff(who);
  return part.heard ? strings.settings.soundHeard(who) : strings.settings.soundSilent(who);
}

/** Кнопка проверки звука: короткое окно записи и честный итог по сигналу. Используется в настройках и в мастере. */
export function SoundTest({ prefix, provider }: { prefix: string; provider: SttProviderName | undefined }) {
  const notice = provider ? soundTestNotice(provider) : null;
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AudioTestResult | null>(null);
  const run = async () => {
    setRunning(true);
    setResult(null);
    try {
      setResult(await window.api.audioTest());
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className="field" data-testid={`${prefix}-sound-test`}>
      {notice && (
        <p className="warning" data-testid={`${prefix}-sound-cloud`}>
          {notice}
        </p>
      )}
      <div className="row">
        <button className="button-primary" data-testid={`${prefix}-sound-test-run`} disabled={running} onClick={() => void run()}>
          {running ? strings.settings.soundTestRunning : strings.settings.soundTestButton}
        </button>
      </div>
      {result &&
        SOURCES.map((source) => (
          <p key={source} className={result[source].error ? 'warning' : 'key-state'} data-testid={`${prefix}-sound-${source}`} data-heard={result[source].heard}>
            {lineFor(source, result)}
          </p>
        ))}
    </div>
  );
}
