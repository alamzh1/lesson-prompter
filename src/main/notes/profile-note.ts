// Файлы конспектов, которые программа создаёт сама в папке данных: вставленный текст и перенесённый профиль кандидата.
// Чистые функции: файловая система приходит параметром.
import { join } from 'node:path';

export const PROFILE_NOTE_NAME = 'Обо мне';

const two = (n: number) => String(n).padStart(2, '0');

/** «Конспект ДД.ММ ЧЧ-ММ»: двоеточие в имени файла macOS показывает как «/», поэтому дефис. */
export function pastedNoteName(date: Date): string {
  return `Конспект ${two(date.getDate())}.${two(date.getMonth() + 1)} ${two(date.getHours())}-${two(date.getMinutes())}`;
}

/** Свободное имя: «Имя.md», затем «Имя (2).md» и дальше. Чужой файл с тем же именем не перезаписывается. */
export function uniqueNotePath(dir: string, base: string, exists: (path: string) => boolean): string {
  let path = join(dir, `${base}.md`);
  for (let n = 2; exists(path); n++) path = join(dir, `${base} (${n}).md`);
  return path;
}

/** Записывает профиль кандидата в «Обо мне.md» (или свободное имя рядом) и возвращает путь. */
export function writeProfileNote(o: { dir: string; text: string; exists(path: string): boolean; write(path: string, text: string): void }): string {
  const path = uniqueNotePath(o.dir, PROFILE_NOTE_NAME, o.exists);
  o.write(path, o.text);
  return path;
}

export interface ProfileNoteDeps {
  dir: string;
  /** Одноразовый текст из миграции 3→4 и открывать ли его. */
  pending(): { text?: string; open: boolean };
  /** Стереть текст переноса: файл записан, второй запуск его не повторит. */
  clear(): void;
  notes: { state(): { path: string | null }; open(path: string): { ok: boolean }; remember(path: string): void };
  exists(path: string): boolean;
  write(path: string, text: string): void;
}

/**
 * После запуска и восстановления конспекта: профиль кандидата ложится файлом «Обо мне». Открывается, если программа была в
 * «Собеседовании» или конспекта нет; иначе — в недавние, и окно один раз скажет об этом. Сбой записи бросает, текст остаётся.
 */
export function placeProfileNote(deps: ProfileNoteDeps): 'opened' | 'remembered' | null {
  const { text, open } = deps.pending();
  if (text === undefined || text.trim() === '') return null;
  const path = writeProfileNote({ dir: deps.dir, text, exists: deps.exists, write: deps.write });
  deps.clear();
  if ((open || deps.notes.state().path === null) && deps.notes.open(path).ok) return 'opened';
  deps.notes.remember(path);
  return 'remembered';
}
