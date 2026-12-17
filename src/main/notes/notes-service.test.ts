import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeSettings, type Settings } from '../window-geometry';
import { createNotesService, type NotesService } from './notes-service';
import type { NotesState } from '../../shared/ipc';

let dir: string;
let stored: Settings;
let pushes: NotesState[];
let fireWatch: (file: string | null) => void;
let service: NotesService;

const settings = {
  get: () => stored,
  update: (patch: Partial<Settings>) => {
    stored = { ...stored, ...patch };
  },
};
const make = () =>
  createNotesService({
    settings,
    recoveryPath: join(dir, 'recovery', 'notes-recovery.json'),
    onState: (s) => pushes.push(s),
    autosaveMs: 20,
    retryMs: 40,
    memoSaveMs: 10,
    watchDebounceMs: 0,
    watch: (_dir, onEvent) => {
      fireWatch = onEvent;
      return () => undefined;
    },
  });
const file = (name: string, content: string | Buffer = '# Заголовок\n\nтекст\n') => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
/** Меняем файл «снаружи» так, чтобы отличалась и отметка времени: на быстрой ФС она может совпасть. */
const changeOutside = (path: string, content: string) => {
  writeFileSync(path, content);
  const future = new Date(Date.now() + 5000);
  utimesSync(path, future, future);
};
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lp-notes-')));
  stored = sanitizeSettings({});
  pushes = [];
  service = make();
});

afterEach(() => {
  service.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe('открытие', () => {
  it('.md и .txt открываются, тип определяется по расширению', () => {
    const md = service.open(file('a.md'));
    expect(md).toMatchObject({ ok: true, state: { name: 'a.md', kind: 'markdown', text: '# Заголовок\n\nтекст\n', dirty: false } });
    expect(service.open(file('b.TXT', 'простой'))).toMatchObject({ ok: true, state: { name: 'b.TXT', kind: 'text', text: 'простой' } });
  });

  it('ровно 1 МБ открывается, на байт больше — нет, текущий конспект цел', () => {
    service.open(file('cur.md', 'текущий'));
    expect(service.open(file('big.md', 'x'.repeat(1024 * 1024 + 1)))).toEqual({ ok: false, error: 'too-large' });
    expect(service.state()).toMatchObject({ name: 'cur.md', text: 'текущий' });
    expect(service.open(file('limit.md', 'x'.repeat(1024 * 1024)))).toMatchObject({ ok: true });
  });

  it('не текст: двоичный файл, чужое расширение, битый UTF-8; текущий конспект цел', () => {
    service.open(file('cur.md', 'текущий'));
    expect(service.open(file('bin.md', Buffer.from([0x41, 0x00, 0x42])))).toEqual({ ok: false, error: 'not-text' });
    expect(service.open(file('cp1251.txt', Buffer.from([0xcf, 0xf0, 0xe8])))).toEqual({ ok: false, error: 'not-text' });
    expect(service.open(file('page.pdf', 'текст'))).toEqual({ ok: false, error: 'bad-extension' });
    expect(service.state()).toMatchObject({ name: 'cur.md', text: 'текущий' });
  });

  it('недоступный файл: каталог и файл без прав — понятная ошибка', () => {
    expect(service.open(dir + '/нет.md')).toEqual({ ok: false, error: 'missing' });
    const locked = file('locked.md');
    chmodSync(locked, 0o000);
    expect(service.open(locked)).toEqual({ ok: false, error: 'unreadable' });
    chmodSync(locked, 0o600);
  });
});

describe('недавние', () => {
  it('не больше 10, свежий первым, без повторов', () => {
    const paths = Array.from({ length: 12 }, (_, i) => file(`${i}.md`));
    paths.forEach((p) => service.open(p));
    service.open(paths[5] as string);
    const recent = service.recent();
    expect(recent).toHaveLength(10);
    expect(recent[0]).toEqual({ path: paths[5], name: '5.md' });
    expect(recent.filter((r) => r.path === paths[5])).toHaveLength(1);
  });

  it('пропавший файл убирается из списка и сообщается', () => {
    const gone = file('gone.md');
    const stays = file('stays.md');
    service.open(gone);
    service.open(stays);
    unlinkSync(gone);
    expect(service.openRecent(gone)).toEqual({ ok: false, error: 'missing' });
    expect(service.recent().map((r) => r.name)).toEqual(['stays.md']);
    expect(service.state().name).toBe('stays.md');
  });

  it('из интерфейса нельзя открыть файл не из списка', () => {
    const outside = file('outside.md');
    expect(service.openRecent(outside)).toEqual({ ok: false, error: 'missing' });
    expect(service.state().path).toBeNull();
  });
});

describe('правка и автосохранение', () => {
  it('правка сразу «не сохранено», через паузу файл на диске и «сохранено»', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    service.edit('стало');
    expect(service.state()).toMatchObject({ dirty: true, text: 'стало' });
    expect(readFileSync(path, 'utf8')).toBe('было');
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toBe('стало'));
    expect(service.state().dirty).toBe(false);
    expect(pushes.some((s) => s.dirty)).toBe(true);
    expect(pushes.at(-1)?.dirty).toBe(false);
  });

  it('правка не меняет revision: иначе интерфейс затёр бы то, что печатают', () => {
    service.open(file('a.md'));
    const revision = service.state().revision;
    service.edit('новое');
    expect(service.state().revision).toBe(revision);
  });

  it('запись не удалась: остаётся «не сохранено» с причиной, текст в памяти и в запасном файле; потом сохраняется', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    chmodSync(path, 0o400);
    service.edit('правка');
    await vi.waitFor(() => expect(service.state().saveError).toBe('write-failed'));
    expect(service.state()).toMatchObject({ dirty: true, text: 'правка' });
    expect(readFileSync(path, 'utf8')).toBe('было');
    expect(JSON.parse(readFileSync(join(dir, 'recovery', 'notes-recovery.json'), 'utf8'))).toMatchObject({ path, text: 'правка' });
    chmodSync(path, 0o600);
    await vi.waitFor(() => expect(readFileSync(path, 'utf8')).toBe('правка'));
    expect(service.state()).toMatchObject({ dirty: false, saveError: null });
    expect(existsSync(join(dir, 'recovery', 'notes-recovery.json'))).toBe(false);
  });

  it('права на файл после сохранения те же', async () => {
    const path = file('a.md', 'было');
    chmodSync(path, 0o640);
    service.open(path);
    service.save('стало');
    expect(readFileSync(path, 'utf8')).toBe('стало');
    expect((await import('node:fs')).statSync(path).mode & 0o777).toBe(0o640);
  });

  it('больше 1 МБ на диск не пишется: файл потом не открылся бы', () => {
    const path = file('a.md', 'было');
    service.open(path);
    service.save('x'.repeat(1024 * 1024 + 1));
    expect(service.state()).toMatchObject({ dirty: true, saveError: 'too-large' });
    expect(readFileSync(path, 'utf8')).toBe('было');
  });

  it('flush при выходе пишет сразу, без паузы', () => {
    const path = file('a.md', 'было');
    service.open(path);
    service.edit('стало');
    service.flush();
    expect(readFileSync(path, 'utf8')).toBe('стало');
  });

  it('переход к другому файлу сохраняет правки прежнего', () => {
    const a = file('a.md', 'было');
    service.open(a);
    service.edit('стало');
    service.open(file('b.md'));
    expect(readFileSync(a, 'utf8')).toBe('стало');
  });
});

describe('внешнее изменение', () => {
  it('без своих правок показывается новая версия, revision растёт', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    const revision = service.state().revision;
    changeOutside(path, 'снаружи');
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().text).toBe('снаружи'));
    expect(service.state()).toMatchObject({ dirty: false, conflict: null });
    expect(service.state().revision).toBeGreaterThan(revision);
  });

  it('событие про другой файл каталога ничего не меняет', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    changeOutside(path, 'снаружи');
    fireWatch('other.md');
    await settle();
    expect(service.state().text).toBe('было');
  });

  it('свои правки: файл не затирается и правки не теряются, решает человек', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    service.edit('моё');
    changeOutside(path, 'снаружи');
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().conflict).toBe('changed'));
    await settle();
    expect(readFileSync(path, 'utf8')).toBe('снаружи');
    expect(service.state()).toMatchObject({ text: 'моё', dirty: true });

    service.resolveConflict('mine');
    expect(readFileSync(path, 'utf8')).toBe('моё');
    expect(service.state()).toMatchObject({ conflict: null, dirty: false, text: 'моё' });
  });

  it('конфликт: выбор версии с диска заменяет текст', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    service.edit('моё');
    changeOutside(path, 'снаружи');
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().conflict).toBe('changed'));
    const revision = service.state().revision;
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ conflict: null, dirty: false, text: 'снаружи' });
    expect(service.state().revision).toBeGreaterThan(revision);
  });

  it('изменение прямо перед записью, когда уведомление ещё не пришло: не затирается', () => {
    const path = file('a.md', 'было');
    service.open(path);
    changeOutside(path, 'снаружи');
    service.save('моё');
    expect(readFileSync(path, 'utf8')).toBe('снаружи');
    expect(service.state()).toMatchObject({ conflict: 'changed', dirty: true, text: 'моё' });
  });

  it('файл удалён снаружи: текст остаётся; «моё» создаёт файл заново, «с диска» закрывает конспект', async () => {
    const path = file('a.md', 'было');
    service.open(path);
    unlinkSync(path);
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().conflict).toBe('deleted'));
    expect(service.state().text).toBe('было');
    service.resolveConflict('mine');
    expect(readFileSync(path, 'utf8')).toBe('было');

    unlinkSync(path);
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().conflict).toBe('deleted'));
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ path: null, text: '', conflict: null });
    expect(service.recent()).toEqual([]);
  });

  it('конфликт нельзя молча потерять переходом к другому файлу', async () => {
    const path = file('a.md', 'было');
    const other = file('b.md');
    service.open(path);
    service.edit('моё');
    changeOutside(path, 'снаружи');
    fireWatch('a.md');
    await vi.waitFor(() => expect(service.state().conflict).toBe('changed'));
    expect(service.open(other)).toEqual({ ok: false, error: 'current-unsaved' });
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'моё' });
  });
});

describe('память о файле', () => {
  it('положение и отметки переживают перезапуск и хранятся отдельно для каждого файла', async () => {
    const a = file('a.md');
    const b = file('b.md');
    service.open(a);
    service.setPosition({ line: 7, scrollTop: 300, editorScrollTop: 50, cursor: 12 });
    service.toggleMark('пункт#1');
    service.toggleMark('пункт#2');
    service.toggleMark('пункт#1');
    service.open(b);
    expect(service.state()).toMatchObject({ marks: [], position: { line: 0, scrollTop: 0 } });
    service.dispose();

    service = make();
    service.open(a);
    expect(service.state()).toMatchObject({ marks: ['пункт#2'], position: { line: 7, scrollTop: 300, editorScrollTop: 50, cursor: 12 } });
  });

  it('позиция из интерфейса приводится к норме', () => {
    service.open(file('a.md'));
    service.setPosition({ line: -1, scrollTop: Number.NaN, editorScrollTop: 1, cursor: 2.5 });
    expect(service.state().position).toEqual({ line: 0, scrollTop: 0, editorScrollTop: 1, cursor: 2 });
  });
});

describe('запуск заново', () => {
  it('открывается последний конспект; пропавший — пустое состояние и чистый список', () => {
    const a = file('a.md', 'последний');
    service.open(a);
    service.dispose();

    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'последний', dirty: false });
    service.dispose();

    unlinkSync(a);
    service = make();
    service.restore();
    expect(service.state().path).toBeNull();
    expect(service.recent()).toEqual([]);
  });

  it('не записанные правки возвращаются из запасного файла и больше не считаются сохранёнными', async () => {
    const a = file('a.md', 'было');
    service.open(a);
    chmodSync(a, 0o400);
    service.edit('правка');
    service.flush();
    service.dispose();
    chmodSync(a, 0o600);

    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'правка', dirty: true, conflict: null });
    await vi.waitFor(() => expect(readFileSync(a, 'utf8')).toBe('правка'));
  });

  it('файл сменился, пока приложения не было: правки не перезаписывают его', () => {
    const a = file('a.md', 'было');
    service.open(a);
    chmodSync(a, 0o400);
    service.edit('правка');
    service.flush();
    service.dispose();
    chmodSync(a, 0o600);
    changeOutside(a, 'снаружи');

    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ text: 'правка', dirty: true, conflict: 'changed' });
    expect(readFileSync(a, 'utf8')).toBe('снаружи');
  });

  const recoveryFile = () => join(dir, 'recovery', 'notes-recovery.json');
  /** Правки попали в запасную копию, запись не удалась, приложение закрылось. */
  const leaveRecovery = (a: string) => {
    service.open(a);
    chmodSync(a, 0o400);
    service.edit('правка');
    service.flush();
    service.dispose();
    chmodSync(a, 0o600);
    expect(existsSync(recoveryFile())).toBe(true);
  };

  it('файл с правками не читается (нет доступа): не «удалён», а настоящая причина; копия цела и после «отказаться»', () => {
    const a = file('a.md', 'было');
    leaveRecovery(a);
    chmodSync(a, 0o000);
    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'правка', dirty: true, conflict: 'unreadable' });
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'правка', dirty: true, conflict: 'unreadable' });
    expect(existsSync(recoveryFile())).toBe(true);
    expect(JSON.parse(readFileSync(recoveryFile(), 'utf8'))).toMatchObject({ text: 'правка' });
    service.dispose();
    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ text: 'правка', conflict: 'unreadable' });
    chmodSync(a, 0o600);
  });

  it('файл стал слишком большим или перестал быть текстом: своя причина, копия не удаляется', () => {
    const a = file('a.md', 'было');
    leaveRecovery(a);
    writeFileSync(a, 'я'.repeat(1024 * 1024));
    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ text: 'правка', conflict: 'too-large' });
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ text: 'правка', conflict: 'too-large' });
    expect(existsSync(recoveryFile())).toBe(true);
    service.dispose();

    writeFileSync(a, Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]));
    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ text: 'правка', conflict: 'not-text' });
    expect(existsSync(recoveryFile())).toBe(true);
  });

  it('файл снова читается: повтор не выбрасывает правки, а сверяет их с диском', () => {
    const a = file('a.md', 'было');
    leaveRecovery(a);
    chmodSync(a, 0o000);
    service = make();
    service.restore();
    chmodSync(a, 0o600);
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ text: 'правка', dirty: true, conflict: null });
    service.flush();
    expect(readFileSync(a, 'utf8')).toBe('правка');
    expect(existsSync(recoveryFile())).toBe(false);
  });

  it('файл снова читается, но его изменили снаружи: конфликт «изменён», правки на месте', () => {
    const a = file('a.md', 'было');
    leaveRecovery(a);
    changeOutside(a, 'снаружи');
    chmodSync(a, 0o000);
    service = make();
    service.restore();
    chmodSync(a, 0o600);
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ text: 'правка', dirty: true, conflict: 'changed' });
    expect(existsSync(recoveryFile())).toBe(true);
  });

  it('файл пропал во время конфликта о чтении: «закрыть» снова означает закрыть, только при настоящем ENOENT', () => {
    const a = file('a.md', 'было');
    leaveRecovery(a);
    chmodSync(a, 0o000);
    service = make();
    service.restore();
    chmodSync(a, 0o600);
    unlinkSync(a);
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'правка', conflict: 'deleted' });
    expect(existsSync(recoveryFile())).toBe(true);
    service.resolveConflict('disk');
    expect(service.state()).toMatchObject({ path: null, text: '', conflict: null });
    expect(existsSync(recoveryFile())).toBe(false);
  });

  it('конфликт «изменён», а файл уже не читается: «взять с диска» не закрывает конспект и не стирает копию', () => {
    const a = file('a.md', 'было');
    service.open(a);
    service.edit('правка');
    changeOutside(a, 'снаружи');
    fireWatch('a.md');
    return vi.waitFor(() => expect(service.state().conflict).toBe('changed')).then(() => {
      chmodSync(a, 0o000);
      service.resolveConflict('disk');
      expect(service.state()).toMatchObject({ text: 'правка', conflict: 'unreadable' });
      expect(existsSync(recoveryFile())).toBe(true);
      chmodSync(a, 0o600);
    });
  });

  it('файл с правками удалён, пока приложения не было: правки на месте, конфликт «удалён»', () => {
    const a = file('a.md', 'было');
    service.open(a);
    chmodSync(a, 0o400);
    service.edit('правка');
    service.flush();
    service.dispose();
    chmodSync(a, 0o600);
    unlinkSync(a);

    service = make();
    service.restore();
    expect(service.state()).toMatchObject({ name: 'a.md', text: 'правка', dirty: true, conflict: 'deleted' });
  });
});

describe('выдержка', () => {
  it('идёт от сохранённой позиции и включает несохранённые правки', () => {
    const body = (title: string) => `# ${title}\n${'я'.repeat(300)}\n`;
    service.open(file('a.md', body('А') + body('Б') + body('В')));
    service.setPosition({ line: 4, scrollTop: 0, editorScrollTop: 0, cursor: 0 });
    expect(service.excerpt({ limit: 400 })).toContain('# В');
    expect(service.excerpt({ limit: 400, anchor: { line: 0 } })).toContain('# А');
    service.edit('# Новое\n');
    expect(service.excerpt()).toBe('# Новое\n');
  });

  it('нет конспекта — пустая строка', () => {
    expect(service.excerpt()).toBe('');
  });
});

describe('вставленный текст — новый конспект в папке данных', () => {
  it('создаёт пустой .md с заданным именем, открывает в режиме правки и кладёт в недавние', () => {
    const notesDir = join(dir, 'notes');
    const result = service.create(notesDir, 'Конспект 15.12 10-30');
    expect(result.ok).toBe(true);
    const path = join(notesDir, 'Конспект 15.12 10-30.md');
    expect(readFileSync(path, 'utf8')).toBe('');
    expect(service.state()).toMatchObject({ path, name: 'Конспект 15.12 10-30.md', kind: 'markdown', text: '', editing: true, dirty: false });
    expect(stored.recentNotes[0]).toBe(path);
  });

  it('набранное сохраняется само в этот файл и идёт в выдержку для ответа', async () => {
    service.create(join(dir, 'notes'), 'Конспект');
    service.edit('Я веду уроки химии');
    await vi.waitFor(() => expect(readFileSync(join(dir, 'notes', 'Конспект.md'), 'utf8')).toBe('Я веду уроки химии'));
    expect(service.excerpt()).toContain('Я веду уроки химии');
  });

  it('имя занято — суффикс (2), чужой файл цел', () => {
    const notesDir = join(dir, 'notes');
    service.create(notesDir, 'Конспект');
    service.edit('первый');
    service.flush();
    service.create(notesDir, 'Конспект');
    expect(service.state().name).toBe('Конспект (2).md');
    expect(readFileSync(join(notesDir, 'Конспект.md'), 'utf8')).toBe('первый');
  });

  it('текст больше 1 МБ не записывается: ошибка too-large, текст в редакторе остаётся', async () => {
    service.create(join(dir, 'notes'), 'Конспект');
    const big = 'я'.repeat(600 * 1024);
    service.edit(big);
    await vi.waitFor(() => expect(service.state().saveError).toBe('too-large'));
    expect(service.state()).toMatchObject({ text: big, dirty: true });
    expect(readFileSync(join(dir, 'notes', 'Конспект.md'), 'utf8')).toBe('');
  });

  it('текущий конспект с правками, которые не записать, не бросается: создание отказывает', () => {
    const path = file('a.md', 'старое');
    service.open(path);
    service.edit('x'.repeat(1024 * 1024 + 1));
    expect(service.create(join(dir, 'notes'), 'Конспект')).toEqual({ ok: false, error: 'current-unsaved' });
    expect(existsSync(join(dir, 'notes', 'Конспект.md'))).toBe(false);
  });
});

describe('в недавние без открытия', () => {
  it('remember кладёт файл первым в недавние, открытый конспект не меняется', () => {
    const open = file('a.md');
    const other = file('b.md');
    service.open(open);
    service.remember(other);
    expect(stored.recentNotes).toEqual([other, open]);
    expect(service.state().path).toBe(open);
    expect(stored.lastNotePath).toBe(open);
  });
});
