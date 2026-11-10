import { useEffect, useState } from 'react';
import { acceleratorFromEvent, HOTKEY_IDS, HOTKEYS, type HotkeyId } from '../shared/hotkeys';
import type { PublicSettings } from '../shared/ipc';
import { hotkeyLabel, strings } from './strings';

const isMac = navigator.userAgent.includes('Macintosh');

type Notice = { kind: 'saved' } | { kind: 'busy'; ids: HotkeyId[] } | { kind: 'error'; text: string };

/** Переназначение хоткеев: ввод нажатием, проверка повторов, предупреждение о занятых системой при сохранении. */
export function HotkeysSection({ settings, onSettings }: { settings: PublicSettings; onSettings(next: PublicSettings): void }) {
  const t = strings.settings;
  const [capturing, setCapturing] = useState<HotkeyId | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const names = (ids: HotkeyId[]) => ids.map((id) => t.hotkeyNames[id]).join(', ');

  const save = async (bindings: Record<string, string>, arrows: boolean) => {
    const result = await window.api.saveHotkeys({ bindings, arrows });
    if (!result.ok) {
      setNotice({ kind: 'error', text: result.error === 'duplicate' ? t.hotkeyErrors.duplicate(names(result.ids)) : t.hotkeyErrors.invalid });
      return;
    }
    onSettings(await window.api.getSettings());
    setNotice(result.busy.length > 0 ? { kind: 'busy', ids: result.busy } : { kind: 'saved' });
  };

  const change = (id: HotkeyId, value: string | null) => {
    const bindings = { ...settings.hotkeyOverrides };
    if (value === null) delete bindings[id];
    else bindings[id] = value;
    void save(bindings, settings.arrowHotkeys);
  };

  useEffect(() => {
    if (capturing === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Это окно ловит только эту клавишу: Esc здесь отменяет ввод и не закрывает настройки.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === 'Escape') {
        setCapturing(null);
        return;
      }
      if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return;
      const accelerator = acceleratorFromEvent(event, isMac);
      if (accelerator === null) {
        setNotice({ kind: 'error', text: t.hotkeyErrors.invalid });
        return;
      }
      setCapturing(null);
      change(capturing, accelerator);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });

  return (
    <div data-testid="hotkeys">
      <p className="muted">{t.hotkeysHelp}</p>
      <ul className="hotkey-list">
        {HOTKEY_IDS.map((id) => {
          const accelerator = settings.hotkeys[id];
          const arrowOff = !settings.arrowHotkeys && /(Left|Right|Up|Down)$/.test(HOTKEYS[id]);
          return (
            <li key={id} className="hotkey-row" data-testid={`hotkey-row-${id}`}>
              <span className="hotkey-name">{t.hotkeyNames[id]}</span>
              <kbd className="hotkey-combo" data-testid={`hotkey-combo-${id}`}>
                {capturing === id ? t.hotkeyListening : accelerator === '' ? t.hotkeyOff : hotkeyLabel(accelerator, isMac)}
              </kbd>
              <button className="button-quiet" data-testid={`hotkey-change-${id}`} disabled={arrowOff} onClick={() => { setNotice(null); setCapturing(capturing === id ? null : id); }}>
                {t.hotkeyChange}
              </button>
              <button className="button-quiet" data-testid={`hotkey-off-${id}`} disabled={accelerator === '' || arrowOff} onClick={() => change(id, '')}>
                {t.hotkeyDisable}
              </button>
              <button className="button-quiet" data-testid={`hotkey-reset-${id}`} disabled={accelerator === HOTKEYS[id] || arrowOff} onClick={() => change(id, null)}>
                {t.hotkeyReset}
              </button>
            </li>
          );
        })}
      </ul>
      <label className="radio">
        <input type="checkbox" data-testid="arrow-hotkeys" checked={settings.arrowHotkeys} onChange={(event) => void save({ ...settings.hotkeyOverrides }, event.target.checked)} />
        <span>{t.arrowsLabel}</span>
      </label>
      <p className="muted">{t.arrowsHelp}</p>
      <div className="row">
        <button className="button-quiet" data-testid="hotkeys-reset-all" onClick={() => void save({}, true)}>
          {t.hotkeysResetAll}
        </button>
        {notice?.kind === 'saved' && (
          <span className="muted" data-testid="hotkeys-saved">
            {t.hotkeysSaved}
          </span>
        )}
      </div>
      {notice?.kind === 'busy' && (
        <p className="warning" data-testid="hotkeys-busy">
          {t.hotkeysBusy(names(notice.ids))}
        </p>
      )}
      {notice?.kind === 'error' && (
        <p className="warning" data-testid="hotkeys-error">
          {notice.text}
        </p>
      )}
    </div>
  );
}
