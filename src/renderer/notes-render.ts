import DOMPurify from 'dompurify';
import type { NotesKind } from '../shared/ipc';
import { renderMarkdownWithLines } from './markdown';
import { plainTextToHtml } from './notes-format';
import { strings } from './strings';

// Ключ отметки хранится в настройках: длинному пункту хватит начала.
const MARK_KEY_TEXT_LENGTH = 300;

/** Текст пункта без вложенных списков: отметка не должна зависеть от подпунктов. */
function itemText(item: Element): string {
  const clone = item.cloneNode(true) as Element;
  clone.querySelectorAll('ul, ol').forEach((nested) => nested.remove());
  return (clone.textContent ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * HTML конспекта: всё проходит очистку, затем к каждому пункту добавляется отметка. Ключ отметки — текст пункта
 * и номер среди одинаковых, а не позиция: правка выше по файлу не сдвигает отметки на чужие пункты.
 */
export function renderNotes(text: string, kind: NotesKind): string {
  const clean = kind === 'markdown' ? renderMarkdownWithLines(text) : DOMPurify.sanitize(plainTextToHtml(text), { ALLOWED_TAGS: ['p', 'ul', 'li'], ALLOWED_ATTR: ['class', 'data-line'] });
  const doc = new DOMParser().parseFromString(clean, 'text/html');
  const seen = new Map<string, number>();
  doc.querySelectorAll('li').forEach((item) => {
    const label = itemText(item);
    const keyText = label.slice(0, MARK_KEY_TEXT_LENGTH);
    const occurrence = seen.get(keyText) ?? 0;
    seen.set(keyText, occurrence + 1);
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.className = 'md-mark';
    box.setAttribute('data-mark', `${keyText}#${occurrence}`);
    box.setAttribute('aria-label', strings.notes.markLabel(label));
    const first = item.firstElementChild;
    (first?.tagName === 'P' ? first : item).prepend(box);
  });
  return doc.body.innerHTML;
}
