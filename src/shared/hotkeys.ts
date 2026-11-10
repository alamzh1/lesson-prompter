// «Ctrl = Cmd на macOS» — так задано в ТЗ.
export const HOTKEYS = {
  toggle: 'CommandOrControl+Shift+H',
  clickThrough: 'CommandOrControl+Shift+T',
  focusInput: 'CommandOrControl+Shift+K',
  askText: 'CommandOrControl+Shift+Enter',
  cancel: 'CommandOrControl+Shift+Backspace',
  previous: 'CommandOrControl+Shift+Left',
  next: 'CommandOrControl+Shift+Right',
  scrollUp: 'CommandOrControl+Shift+Up',
  scrollDown: 'CommandOrControl+Shift+Down',
  tabNotes: 'CommandOrControl+Shift+1',
  tabHints: 'CommandOrControl+Shift+2',
  headingPrevious: 'CommandOrControl+Shift+,',
  headingNext: 'CommandOrControl+Shift+.',
  teleprompter: 'CommandOrControl+Shift+Y',
  markNext: 'CommandOrControl+Shift+J',
  listen: 'CommandOrControl+Shift+R',
} as const;

export type HotkeyId = keyof typeof HOTKEYS;
export const HOTKEY_IDS = Object.keys(HOTKEYS) as HotkeyId[];
/** Стрелки с Cmd+Shift перехватывают выделение текста во всех программах: их можно отключить разом. */
export const ARROW_HOTKEYS: readonly HotkeyId[] = ['previous', 'next', 'scrollUp', 'scrollDown'];

const MODIFIERS: Record<string, string> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};
const MODIFIER_ORDER = ['CommandOrControl', 'Command', 'Control', 'Alt', 'Shift'];
const NAMED_KEYS: Record<string, string> = {
  space: 'Space',
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  delete: 'Delete',
  insert: 'Insert',
};
const PUNCTUATION = ',.;/\\[]-=`\'';

function normalizeKey(raw: string): string | null {
  const named = NAMED_KEYS[raw.toLowerCase()];
  if (named) return named;
  if (/^[a-z0-9]$/i.test(raw)) return raw.toUpperCase();
  if (/^f([1-9]|1\d|2[0-4])$/i.test(raw)) return raw.toUpperCase();
  if (raw.length === 1 && PUNCTUATION.includes(raw)) return raw;
  return null;
}

/**
 * Приводит комбинацию к одному написанию: порядок модификаторов, регистр, синонимы.
 * null — это не комбинация, которую можно занять: нет клавиши, две клавиши или только Shift (так перехватывался бы обычный ввод).
 */
export function normalizeAccelerator(accelerator: string): string | null {
  const parts = accelerator.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => p === '')) {
    // «+» как клавиша записывается «Shift++»: после разбиения остаётся пустая часть; её не поддерживаем.
    return null;
  }
  const keyPart = parts[parts.length - 1] as string;
  const mods = new Set<string>();
  for (const part of parts.slice(0, -1)) {
    const mod = MODIFIERS[part.toLowerCase()];
    if (!mod) return null;
    mods.add(mod);
  }
  const key = normalizeKey(keyPart);
  if (!key) return null;
  // Нужен модификатор кроме Shift.
  if (![...mods].some((m) => m !== 'Shift')) return null;
  if (mods.has('CommandOrControl') && (mods.has('Command') || mods.has('Control'))) return null;
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+');
}

export interface KeyEventLike {
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Нажатое сочетание → комбинация. null — клавиша не из тех, что можно занять (или нажаты одни модификаторы). */
export function acceleratorFromEvent(event: KeyEventLike, isMac: boolean): string | null {
  const mods: string[] = [];
  if (isMac ? event.metaKey : event.ctrlKey) mods.push('CommandOrControl');
  if (isMac && event.ctrlKey) mods.push('Control');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  // Букву берём по физической клавише: с Alt или другой раскладкой event.key даёт другой символ.
  let key: string | null = null;
  const code = /^Key([A-Z])$/.exec(event.code)?.[1] ?? /^Digit(\d)$/.exec(event.code)?.[1] ?? /^F\d{1,2}$/.exec(event.code)?.[0] ?? null;
  if (code) key = code;
  else {
    const arrow = /^Arrow(Up|Down|Left|Right)$/.exec(event.code)?.[1];
    const byCode: Record<string, string> = { Comma: ',', Period: '.', Semicolon: ';', Slash: '/', Backslash: '\\', BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Backquote: '`', Quote: "'" };
    key = arrow ?? byCode[event.code] ?? normalizeKey(event.key === ' ' ? 'Space' : event.key);
  }
  if (!key || mods.length === 0) return null;
  return normalizeAccelerator([...mods, key].join('+'));
}

/** Что действует сейчас: изменённые комбинации поверх умолчаний; '' — действие отключено. */
export function effectiveHotkeys(overrides: unknown, arrowsEnabled: boolean): Record<HotkeyId, string> {
  const source = typeof overrides === 'object' && overrides !== null ? (overrides as Record<string, unknown>) : {};
  const result = {} as Record<HotkeyId, string>;
  for (const id of HOTKEY_IDS) {
    const custom = source[id];
    const normalized = typeof custom === 'string' && custom !== '' ? normalizeAccelerator(custom) : null;
    result[id] = normalized ?? HOTKEYS[id];
    if (custom === '') result[id] = '';
    if (!arrowsEnabled && ARROW_HOTKEYS.includes(id)) result[id] = '';
  }
  return result;
}

/** Группы действий с одной и той же комбинацией. Пустые (отключённые) не считаются. */
export function hotkeyDuplicates(map: Record<HotkeyId, string>): HotkeyId[][] {
  const byCombo = new Map<string, HotkeyId[]>();
  for (const id of HOTKEY_IDS) {
    const combo = map[id];
    if (combo === '') continue;
    byCombo.set(combo, [...(byCombo.get(combo) ?? []), id]);
  }
  return [...byCombo.values()].filter((ids) => ids.length > 1);
}

export interface HotkeysChange {
  bindings: Record<string, string>;
  arrows: boolean;
}

export type HotkeysResult =
  | { ok: true; /** Комбинации, которые система не дала занять: сохранены, но не работают. */ busy: HotkeyId[] }
  | { ok: false; error: 'invalid' | 'duplicate'; ids: HotkeyId[] };
