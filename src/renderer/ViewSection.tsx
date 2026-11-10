import { useEffect, useState } from 'react';
import { THEMES, UI_LANGUAGES } from '../shared/appearance';
import type { PublicSettings } from '../shared/ipc';
import { clampFontSize, FONT_SIZE_MAX, FONT_SIZE_MIN, FONT_SIZE_STEP } from '../shared/notes';
import { strings } from './strings';

/** «Вид»: шрифт, прозрачность, тема, язык интерфейса. Всё действует сразу. */
export function ViewSection({ settings, onSettings }: { settings: PublicSettings; onSettings(next: PublicSettings): void }) {
  const t = strings.settings;
  const [opacity, setOpacity] = useState<number | null>(null);
  useEffect(() => {
    void window.api.getWindowState().then((state) => setOpacity(state.opacity));
  }, []);
  const font = (delta: number) => void window.api.setSettings({ fontSize: clampFontSize(settings.fontSize + delta) }).then(onSettings);

  return (
    <div data-testid="view">
      <div className="field">
        <label>{t.fontLabel}</label>
        <div className="row">
          <button className="button-quiet" data-testid="settings-font-smaller" aria-label={strings.font.smallerTip} disabled={settings.fontSize <= FONT_SIZE_MIN} onClick={() => font(-FONT_SIZE_STEP)}>
            {strings.font.smaller}
          </button>
          <span data-testid="settings-font-value">{settings.fontSize} px</span>
          <button className="button-quiet" data-testid="settings-font-larger" aria-label={strings.font.largerTip} disabled={settings.fontSize >= FONT_SIZE_MAX} onClick={() => font(FONT_SIZE_STEP)}>
            {strings.font.larger}
          </button>
        </div>
      </div>
      <div className="field">
        <label htmlFor="settings-opacity">{t.opacityLabel}</label>
        <div className="row">
          <input
            id="settings-opacity"
            type="range"
            min={30}
            max={100}
            step={5}
            data-testid="settings-opacity"
            value={opacity ?? 100}
            onChange={(event) => {
              setOpacity(Number(event.target.value));
              void window.api.setOpacity(Number(event.target.value)).then(setOpacity);
            }}
          />
          <span data-testid="settings-opacity-value">{opacity ?? 100} %</span>
        </div>
      </div>
      <fieldset className="field" data-testid="theme">
        <legend>{t.themeLabel}</legend>
        {THEMES.map((theme) => (
          <label className="radio" key={theme}>
            <input type="radio" name="theme" data-testid={`theme-${theme}`} checked={settings.theme === theme} onChange={() => void window.api.setSettings({ theme }).then(onSettings)} />
            <span>{t.themes[theme]}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="field" data-testid="language">
        <legend>{t.languageLabel}</legend>
        {UI_LANGUAGES.map((language) => (
          <label className="radio" key={language}>
            <input type="radio" name="language" data-testid={`language-${language}`} checked={settings.language === language} onChange={() => void window.api.setSettings({ language }).then(onSettings)} />
            <span>{t.languages[language]}</span>
          </label>
        ))}
        <p className="muted">{t.languageNote}</p>
      </fieldset>
    </div>
  );
}
