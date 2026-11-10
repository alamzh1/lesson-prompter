import { APP_MODES, type AppMode } from '../shared/interview';
import { useAppStore } from './store';
import { strings } from './strings';
import { Tooltip } from './Tooltip';

/** Переключатель «Урок / Собеседование» в шапке оверлея. */
export function ModeSwitch() {
  const mode = useAppStore((s) => s.settings?.mode ?? 'lesson');
  const setSettings = useAppStore((s) => s.setSettings);
  const choose = (next: AppMode) => {
    if (next === mode) return;
    const current = useAppStore.getState().settings;
    if (current) setSettings({ ...current, mode: next });
    void window.api.setSettings({ mode: next }).then(setSettings);
  };
  return (
    <div className="mode-switch" role="group" aria-label={strings.interview.modeLabel}>
      {APP_MODES.map((id) => (
        // Подсказка у каждой кнопки: в узком окне видно сокращение, полное название — в ней.
        <Tooltip key={id} text={strings.interview.modeTips[id]}>
          <button className={`mode-button${mode === id ? ' mode-button-active' : ''}`} data-testid={`mode-${id}`} aria-pressed={mode === id} aria-label={strings.interview.modes[id]} onClick={() => choose(id)}>
            {/* Полные названия переносят верхний ряд в окне уже 800 px: там сокращение, в самом узком — буква. */}
            <span className="mode-label-wide">{strings.interview.modes[id]}</span>
            <span className="mode-label-mid" aria-hidden>{strings.interview.modesMid[id]}</span>
            <span className="mode-label-narrow" aria-hidden>{strings.interview.modesShort[id]}</span>
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
