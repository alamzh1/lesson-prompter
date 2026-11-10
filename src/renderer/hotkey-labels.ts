import { HOTKEYS, type HotkeyId } from '../shared/hotkeys';
import { useAppStore } from './store';
import { hotkeyLabel } from './strings';

const isMac = navigator.userAgent.includes('Macintosh');
/** Отключённое действие подписывается прочерком: комбинации у него нет. */
const NONE = '—';

/** Подпись комбинации действия по текущим настройкам. Читается при отрисовке: смена настройки перерисовывает окно. */
export function hk(id: HotkeyId): string {
  const accelerator = useAppStore.getState().settings?.hotkeys[id] ?? HOTKEYS[id];
  return accelerator === '' ? NONE : hotkeyLabel(accelerator, isMac);
}
