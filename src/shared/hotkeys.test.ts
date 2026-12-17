import { describe, expect, it } from 'vitest';
import { ARROW_HOTKEYS, acceleratorFromEvent, effectiveHotkeys, HOTKEY_IDS, HOTKEYS, hotkeyDuplicates, normalizeAccelerator } from './hotkeys';

const ev = (over: Partial<Parameters<typeof acceleratorFromEvent>[0]>) => ({ key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });

describe('normalizeAccelerator', () => {
  it('приводит синонимы и регистр к одному написанию', () => {
    expect(normalizeAccelerator('cmdorctrl+shift+g')).toBe('CommandOrControl+Shift+G');
    expect(normalizeAccelerator('Shift+Ctrl+f5')).toBe('Control+Shift+F5');
    expect(normalizeAccelerator('Option+Command+Left')).toBe('Command+Alt+Left');
  });
  it('отвергает то, что занять нельзя или опасно', () => {
    for (const bad of ['G', 'Shift+G', 'Ctrl+', 'Ctrl+Shift', 'Ctrl+A+B', 'Hyper+A', 'Ctrl+Я', '', 'CommandOrControl+Control+A', 'Ctrl+Escape']) {
      expect(normalizeAccelerator(bad), bad).toBeNull();
    }
  });
  it('все умолчания — правильные комбинации и записаны уже в каноническом виде', () => {
    for (const id of HOTKEY_IDS) expect(normalizeAccelerator(HOTKEYS[id]), id).toBe(HOTKEYS[id]);
  });
});

describe('acceleratorFromEvent', () => {
  it('на Mac Cmd — это CommandOrControl, а Ctrl остаётся Control', () => {
    expect(acceleratorFromEvent(ev({ metaKey: true, shiftKey: true, code: 'KeyG', key: 'G' }), true)).toBe('CommandOrControl+Shift+G');
    expect(acceleratorFromEvent(ev({ ctrlKey: true, altKey: true, code: 'KeyG', key: 'g' }), true)).toBe('Control+Alt+G');
    // Cmd и Ctrl разом: Electron видел бы это как две разные клавиши-модификатора, такую комбинацию не берём.
    expect(acceleratorFromEvent(ev({ metaKey: true, ctrlKey: true, code: 'KeyG', key: 'g' }), true)).toBeNull();
  });
  it('на Windows Ctrl — CommandOrControl', () => {
    expect(acceleratorFromEvent(ev({ ctrlKey: true, altKey: true, code: 'Digit4', key: '4' }), false)).toBe('CommandOrControl+Alt+4');
  });
  it('стрелки, пробел, знаки и раскладка: берётся физическая клавиша', () => {
    expect(acceleratorFromEvent(ev({ metaKey: true, code: 'ArrowLeft', key: 'ArrowLeft' }), true)).toBe('CommandOrControl+Left');
    expect(acceleratorFromEvent(ev({ metaKey: true, code: 'Space', key: ' ' }), true)).toBe('CommandOrControl+Space');
    expect(acceleratorFromEvent(ev({ metaKey: true, code: 'Comma', key: 'б' }), true)).toBe('CommandOrControl+,');
    expect(acceleratorFromEvent(ev({ metaKey: true, code: 'KeyG', key: 'п' }), true)).toBe('CommandOrControl+G');
  });
  it('одни модификаторы или клавиша без модификатора — не комбинация', () => {
    expect(acceleratorFromEvent(ev({ metaKey: true, code: 'MetaLeft', key: 'Meta' }), true)).toBeNull();
    expect(acceleratorFromEvent(ev({ code: 'KeyG', key: 'g' }), true)).toBeNull();
    expect(acceleratorFromEvent(ev({ shiftKey: true, code: 'KeyG', key: 'G' }), true)).toBeNull();
  });
});

describe('effectiveHotkeys и повторы', () => {
  it('без изменений действуют умолчания', () => {
    expect(effectiveHotkeys({}, true)).toEqual(HOTKEYS);
    expect(effectiveHotkeys(undefined, true)).toEqual(HOTKEYS);
  });
  it('своя комбинация заменяет умолчание, пустая отключает действие, мусор игнорируется', () => {
    const map = effectiveHotkeys({ toggle: 'cmdorctrl+alt+h', clickThrough: '', scrollUp: 7, scrollDown: 'Shift+A' }, true);
    expect(map.toggle).toBe('CommandOrControl+Alt+H');
    expect(map.clickThrough).toBe('');
    expect(map.scrollUp).toBe(HOTKEYS.scrollUp);
    expect(map.scrollDown).toBe(HOTKEYS.scrollDown);
  });
  it('переключатель «стрелки» отключает ровно действия со стрелками (прокрутку)', () => {
    const map = effectiveHotkeys({}, false);
    for (const id of HOTKEY_IDS) expect(map[id] === '', id).toBe(ARROW_HOTKEYS.includes(id));
    expect(ARROW_HOTKEYS.map((id) => HOTKEYS[id]).every((c) => /(Left|Right|Up|Down)$/.test(c))).toBe(true);
  });
  it('повтор находит оба действия; отключённые не считаются повтором', () => {
    const map = effectiveHotkeys({ toggle: 'CommandOrControl+Shift+T', cancel: '', teleprompter: '' }, true);
    expect(hotkeyDuplicates(map)).toEqual([['toggle', 'clickThrough']]);
    expect(hotkeyDuplicates(effectiveHotkeys({}, true))).toEqual([]);
  });

  it('спрашивает одна комбинация: Cmd+Shift+Space свободен, старая запись askScreen игнорируется', () => {
    expect(Object.values(HOTKEYS)).not.toContain('CommandOrControl+Shift+Space');
    expect(HOTKEYS.askText).toBe('CommandOrControl+Shift+Enter');
    expect(effectiveHotkeys({ askScreen: 'CommandOrControl+Shift+A' }, true)).not.toHaveProperty('askScreen');
    expect(Object.values(effectiveHotkeys({ askScreen: 'CommandOrControl+Shift+A' }, true))).not.toContain('CommandOrControl+Shift+A');
  });
});
