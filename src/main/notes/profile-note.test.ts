import { describe, expect, it } from 'vitest';
import { pastedNoteName, placeProfileNote, uniqueNotePath, writeProfileNote } from './profile-note';

describe('имена конспектов в папке данных', () => {
  it('вставленный текст: «Конспект ДД.ММ ЧЧ-ММ» по местному времени, с нулями', () => {
    expect(pastedNoteName(new Date(2026, 0, 5, 9, 7))).toBe('Конспект 05.01 09-07');
    expect(pastedNoteName(new Date(2026, 11, 15, 23, 59))).toBe('Конспект 15.12 23-59');
  });

  it('занятое имя получает суффикс (2), (3)…', () => {
    const taken = new Set(['/d/Обо мне.md', '/d/Обо мне (2).md']);
    expect(uniqueNotePath('/d', 'Обо мне', (p) => taken.has(p))).toBe('/d/Обо мне (3).md');
    expect(uniqueNotePath('/d', 'Конспект', () => false)).toBe('/d/Конспект.md');
  });
});

describe('перенос профиля в файл', () => {
  it('пишет «Обо мне.md» и возвращает путь', () => {
    const written: [string, string][] = [];
    const path = writeProfileNote({ dir: '/data/notes', text: '# Обо мне\n', exists: () => false, write: (p, t) => written.push([p, t]) });
    expect(path).toBe('/data/notes/Обо мне.md');
    expect(written).toEqual([['/data/notes/Обо мне.md', '# Обо мне\n']]);
  });

  it('файл с таким именем уже есть — новый «Обо мне (2).md», старый не трогается', () => {
    const written: string[] = [];
    const path = writeProfileNote({ dir: '/n', text: 'x', exists: (p) => p === '/n/Обо мне.md', write: (p) => written.push(p) });
    expect(path).toBe('/n/Обо мне (2).md');
    expect(written).toEqual(['/n/Обо мне (2).md']);
  });
});

describe('после миграции: файл «Обо мне» и что с ним делать', () => {
  const setup = (o: { text?: string; open?: boolean; current?: string | null; openFails?: boolean; failWrite?: boolean }) => {
    const stored: Record<string, unknown> = { ...(o.text === undefined ? {} : { profileNoteText: o.text }), ...(o.open ? { profileNoteOpen: true } : {}) };
    const calls: string[] = [];
    const files = new Set<string>();
    const deps = {
      dir: '/u/notes',
      pending: () => ({ text: stored.profileNoteText as string | undefined, open: stored.profileNoteOpen === true }),
      clear: () => {
        delete stored.profileNoteText;
        delete stored.profileNoteOpen;
      },
      notes: {
        state: () => ({ path: o.current ?? null }),
        open: (p: string) => {
          calls.push(`open ${p}`);
          return o.openFails ? { ok: false as const, error: 'current-unsaved' as const } : { ok: true as const };
        },
        remember: (p: string) => calls.push(`remember ${p}`),
      },
      exists: (p: string) => files.has(p),
      write: (p: string) => {
        if (o.failWrite) throw new Error('EACCES');
        files.add(p);
      },
    };
    return { deps, stored, calls, files };
  };

  it('нечего переносить — ничего не происходит', () => {
    const { deps, calls, files } = setup({});
    expect(placeProfileNote(deps)).toBeNull();
    expect(calls).toEqual([]);
    expect(files.size).toBe(0);
  });

  it('конспект не открыт — «Обо мне» открывается, текст переноса стирается', () => {
    const { deps, stored, calls } = setup({ text: '# Обо мне\n' });
    expect(placeProfileNote(deps)).toBe('opened');
    expect(calls).toEqual(['open /u/notes/Обо мне.md']);
    expect(stored).toEqual({});
  });

  it('был режим «Собеседование» — открывается и поверх открытого конспекта', () => {
    const { deps, calls } = setup({ text: 'x', open: true, current: '/plan.md' });
    expect(placeProfileNote(deps)).toBe('opened');
    expect(calls).toEqual(['open /u/notes/Обо мне.md']);
  });

  it('был урок с открытым конспектом — файл в недавних, его не открывают (окно покажет уведомление)', () => {
    const { deps, calls, stored } = setup({ text: 'x', current: '/plan.md' });
    expect(placeProfileNote(deps)).toBe('remembered');
    expect(calls).toEqual(['remember /u/notes/Обо мне.md']);
    expect(stored).toEqual({});
  });

  it('открыть не вышло (правки текущего не записать) — в недавние', () => {
    const { deps, calls } = setup({ text: 'x', open: true, current: '/plan.md', openFails: true });
    expect(placeProfileNote(deps)).toBe('remembered');
    expect(calls).toEqual(['open /u/notes/Обо мне.md', 'remember /u/notes/Обо мне.md']);
  });

  it('второй запуск второго файла не создаёт', () => {
    const { deps, files } = setup({ text: 'x' });
    placeProfileNote(deps);
    placeProfileNote(deps);
    expect([...files]).toEqual(['/u/notes/Обо мне.md']);
  });

  it('запись не удалась — текст переноса остаётся до следующего запуска', () => {
    const { deps, stored } = setup({ text: 'x', failWrite: true });
    expect(() => placeProfileNote(deps)).toThrow();
    expect(stored.profileNoteText).toBe('x');
  });
});
