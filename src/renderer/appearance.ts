import type { PublicSettings } from '../shared/ipc';
import { setLanguage } from './strings';

/** Язык и тема окна по настройкам. Вызывается до перерисовки: тексты читаются из живого набора. */
export function applyAppearance(settings: Pick<PublicSettings, 'language' | 'theme'>): void {
  setLanguage(settings.language);
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.lang = settings.language;
}
