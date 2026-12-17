import { useEffect, useRef, useState } from 'react';
import type { AudioSource } from '../shared/audio';
import { DEFAULT_STT_PROVIDER, sttIsLocal, type SttProviderName, type SttSourceState, type SttState } from '../shared/stt';
import { ListenControls } from './AudioControl';
import { requestInterview } from './InterviewPanel';
import { transcriptEmptyText } from './status-line';
import { useAppStore } from './store';
import { strings, sttErrorText, sttNoKeyText } from './strings';
import { Tooltip } from './Tooltip';
import { FEED_COLLAPSED_LINES, formatLineTime } from './transcript-feed';

const SOURCES: AudioSource[] = ['teacher', 'student'];

function Notice({ kind, text, testId, settings }: { kind: 'warning' | 'error'; text: string; testId: string; settings?: boolean }) {
  return (
    <p className={`transcript-notice transcript-notice-${kind}`} data-testid={testId} role="alert">
      {text}
      {settings && (
        <button className="button-link" data-testid="stt-open-settings" onClick={() => void window.api.openSettings()}>
          {strings.buttons.settings}
        </button>
      )}
    </p>
  );
}

const KEY_ERRORS = new Set(['bad-key', 'no-funds', 'no-key', 'engine-missing', 'model-missing', 'engine-failed', 'model-damaged', 'language-unsupported']);

function sourceNotices(source: AudioSource, state: SttSourceState, provider: SttProviderName) {
  const who = strings.audio.source[source];
  const notices = [];
  if (state.status === 'error' && state.error && state.error !== 'no-key') {
    notices.push(<Notice key={`${source}-error`} kind="error" testId={`stt-error-${source}`} text={`${who}: ${sttErrorText(state.error, provider)}`} settings={KEY_ERRORS.has(state.error)} />);
  } else if (state.status === 'retrying') {
    const reason = state.error ? sttErrorText(state.error, provider) : sttErrorText('network', provider);
    notices.push(<Notice key={`${source}-retry`} kind="warning" testId={`stt-reconnecting-${source}`} text={`${who}: ${reason} ${strings.stt.retrying(state.retryInSec, state.bufferedSec)}`} settings={sttIsLocal(provider)} />);
  } else if (state.status === 'open' && state.bufferedSec >= 1) {
    notices.push(<Notice key={`${source}-catch`} kind="warning" testId={`stt-catching-up-${source}`} text={`${who}: ${(sttIsLocal(provider) ? strings.stt.catchingUpLocal : strings.stt.catchingUp)(state.bufferedSec)}`} />);
  }
  if (state.lostSec > 0) notices.push(<Notice key={`${source}-lost`} kind="warning" testId={`stt-lost-${source}`} text={`${who}: ${strings.stt.lost(state.lostSec)}`} />);
  return notices;
}

function Notices({ stt }: { stt: SttState | null }) {
  if (!stt) return null;
  return (
    <>
      {!stt.hasKey && <Notice kind="warning" testId="stt-no-key" text={sttNoKeyText(stt.provider)} settings />}
      {SOURCES.map((source) => sourceNotices(source, stt[source], stt.provider))}
    </>
  );
}

/** Лента разговора: что слушаем и что услышали, «Я» и «Собеседник». Свёрнуто — последние 5 реплик. У реплики собеседника — «Ответить на это». */
export function TranscriptPanel() {
  const lines = useAppStore((s) => s.transcript);
  const stt = useAppStore((s) => s.stt);
  const [expanded, setExpanded] = useState(false);
  const feedRef = useRef<HTMLOListElement>(null);
  const shown = expanded ? lines : lines.slice(-FEED_COLLAPSED_LINES);

  useEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    // На узком окне прокручивается вся панель, а не сама лента.
    if (feed.parentElement) feed.parentElement.scrollTop = feed.parentElement.scrollHeight;
  }, [lines, expanded]);

  return (
    <section className={`transcript${expanded ? ' transcript-expanded' : ''}`} data-testid="transcript" data-expanded={expanded} aria-label={strings.stt.label}>
      <div className="transcript-head">
        <ListenControls />
        {lines.length > 0 && (
          <Tooltip text={expanded ? strings.stt.collapse : strings.stt.expand}>
            <button className="button-quiet transcript-toggle" data-testid="transcript-toggle" aria-expanded={expanded} aria-label={expanded ? strings.stt.collapse : strings.stt.expand} onClick={() => setExpanded(!expanded)}>
              {expanded ? '▾' : '▸'} {lines.length}
            </button>
          </Tooltip>
        )}
      </div>
      <div className="transcript-notices">
        <Notices stt={stt} />
      </div>
      {lines.length === 0 ? (
        <p className="transcript-empty" data-testid="transcript-empty">
          {transcriptEmptyText(stt?.provider ?? DEFAULT_STT_PROVIDER)}
        </p>
      ) : (
        <ol className="transcript-feed" ref={feedRef} data-testid="transcript-feed" tabIndex={0}>
          {shown.map((line) => (
            <li className={`transcript-line${line.final ? '' : ' transcript-line-partial'}`} key={line.id} data-testid="transcript-line" data-final={line.final} data-speaker={line.speaker}>
              <time className="transcript-time">{formatLineTime(line.ts)}</time> <span className={`transcript-speaker transcript-speaker-${line.speaker}`}>{strings.audio.source[line.speaker]}:</span> <span className="transcript-text">{line.text}</span>
              {line.final && line.speaker === 'student' && (
                <>
                  {' '}
                  <button className="button-link transcript-answer" data-testid="transcript-answer-this" onClick={() => void requestInterview({ question: line.text })}>
                    {strings.interview.answerThis}
                  </button>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
