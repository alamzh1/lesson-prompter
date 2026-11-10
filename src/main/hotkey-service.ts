export interface ShortcutApi {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  unregisterAll(): void;
}

/** Нагрузочный прогон идёт, пока пользователь работает: глобальные комбинации остаются за ним. */
export const INERT_SHORTCUTS: ShortcutApi = {
  register: () => true,
  unregister: () => undefined,
  unregisterAll: () => undefined,
};

export class HotkeyService {
  private own: string[] = [];

  constructor(private readonly shortcuts: ShortcutApi) {}

  /** Возвращает комбинации, которые занять не удалось. */
  register(bindings: Record<string, () => void>): string[] {
    const failures: string[] = [];
    for (const [accelerator, action] of Object.entries(bindings)) {
      let ok = false;
      try {
        ok = this.shortcuts.register(accelerator, action);
      } catch (error) {
        console.error('Хоткей не зарегистрирован', accelerator, error);
      }
      if (ok) this.own.push(accelerator);
      else failures.push(accelerator);
    }
    return failures;
  }

  /** Снимает только то, что занято этой службой: перерегистрация не должна отпускать чужие комбинации. */
  unregisterOwn(): void {
    for (const accelerator of this.own) this.shortcuts.unregister(accelerator);
    this.own = [];
  }

  unregisterAll(): void {
    this.own = [];
    this.shortcuts.unregisterAll();
  }
}
