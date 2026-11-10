import { describe, expect, it } from 'vitest';
import { HotkeyService, INERT_SHORTCUTS } from './hotkey-service';

function fake(busy: string[] = [], throwing: string[] = []) {
  const registered = new Map<string, () => void>();
  let cleared = 0;
  return {
    registered,
    cleared: () => cleared,
    api: {
      register(accelerator: string, callback: () => void) {
        if (throwing.includes(accelerator)) throw new Error('bad accelerator');
        if (busy.includes(accelerator)) return false;
        registered.set(accelerator, callback);
        return true;
      },
      unregister(accelerator: string) {
        registered.delete(accelerator);
      },
      unregisterAll() {
        cleared++;
        registered.clear();
      },
    },
  };
}

describe('HotkeyService', () => {
  it('регистрирует все комбинации и не сообщает об отказах', () => {
    const f = fake();
    let pressed = 0;
    const failures = new HotkeyService(f.api).register({
      'CommandOrControl+Shift+H': () => pressed++,
      'CommandOrControl+Shift+T': () => undefined,
    });
    expect(failures).toEqual([]);
    expect([...f.registered.keys()]).toEqual(['CommandOrControl+Shift+H', 'CommandOrControl+Shift+T']);
    f.registered.get('CommandOrControl+Shift+H')?.();
    expect(pressed).toBe(1);
  });

  it('занятая комбинация возвращается в списке, остальные работают', () => {
    const f = fake(['CommandOrControl+Shift+T']);
    const failures = new HotkeyService(f.api).register({
      'CommandOrControl+Shift+H': () => undefined,
      'CommandOrControl+Shift+T': () => undefined,
    });
    expect(failures).toEqual(['CommandOrControl+Shift+T']);
    expect(f.registered.has('CommandOrControl+Shift+H')).toBe(true);
  });

  it('исключение при регистрации считается отказом', () => {
    const f = fake([], ['CommandOrControl+Shift+H']);
    expect(new HotkeyService(f.api).register({ 'CommandOrControl+Shift+H': () => undefined })).toEqual(['CommandOrControl+Shift+H']);
  });

  it('unregisterAll снимает всё', () => {
    const f = fake();
    const service = new HotkeyService(f.api);
    service.register({ 'CommandOrControl+Shift+H': () => undefined });
    service.unregisterAll();
    expect(f.registered.size).toBe(0);
    expect(f.cleared()).toBe(1);
  });

  it('перерегистрация снимает только свои комбинации: чужая, занятая другой программой, остаётся занятой', () => {
    const f = fake();
    // Чужая регистрация: стоит в системе, не от нашей службы.
    f.registered.set('CommandOrControl+Shift+G', () => undefined);
    const service = new HotkeyService(f.api);
    service.register({ 'CommandOrControl+Shift+H': () => undefined });
    service.unregisterOwn();
    expect([...f.registered.keys()]).toEqual(['CommandOrControl+Shift+G']);
    expect(f.cleared()).toBe(0);
    // Свои после снятия можно занять заново с другим действием.
    let pressed = 0;
    expect(service.register({ 'CommandOrControl+Shift+H': () => pressed++ })).toEqual([]);
    f.registered.get('CommandOrControl+Shift+H')?.();
    expect(pressed).toBe(1);
  });

  it('отказ не попадает в список своих: снимать нечего', () => {
    const f = fake(['CommandOrControl+Shift+T']);
    const service = new HotkeyService(f.api);
    service.register({ 'CommandOrControl+Shift+T': () => undefined });
    f.registered.set('CommandOrControl+Shift+T', () => undefined); // чужая
    service.unregisterOwn();
    expect(f.registered.has('CommandOrControl+Shift+T')).toBe(true);
  });
});

describe('нагрузочный прогон', () => {
  it('комбинации никуда не уходят и отказов не дают', () => {
    const service = new HotkeyService(INERT_SHORTCUTS);
    expect(service.register({ 'CommandOrControl+Shift+H': () => undefined })).toEqual([]);
    expect(() => service.unregisterAll()).not.toThrow();
  });
});
