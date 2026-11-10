// Выдержка конспекта для подсказок: раздел у текущей позиции важнее остального. Чистая логика, без Electron.

export const DEFAULT_EXCERPT_LIMIT = 8000;
const GAP = '\n[…]\n';

interface Section {
  start: number;
  end: number;
  startLine: number;
}

const FENCE = /^ {0,3}(```|~~~)/;
const ATX_HEADING = /^ {0,3}#{1,6}(\s|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)\s*$/;

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}

function splitSections(text: string, starts: number[]): Section[] {
  const lines = text.split('\n');
  const headingLines: number[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch?.[1]) {
      if (fence === null) fence = fenceMatch[1];
      else if (fence === fenceMatch[1]) fence = null;
      return;
    }
    if (fence !== null) return;
    if (ATX_HEADING.test(line)) headingLines.push(index);
    else if (index > 0 && lines[index - 1]?.trim() && SETEXT_UNDERLINE.test(line)) {
      if (headingLines.at(-1) !== index - 1) headingLines.push(index - 1);
    }
  });
  const firstLines = headingLines[0] === 0 ? headingLines : [0, ...headingLines];
  return firstLines.map((startLine, i) => {
    const nextLine = firstLines[i + 1];
    return { startLine, start: starts[startLine] ?? 0, end: nextLine === undefined ? text.length : (starts[nextLine] ?? text.length) };
  });
}

/** Граница среза не должна попасть внутрь суррогатной пары. */
function safeBoundary(text: string, index: number, direction: 1 | -1): number {
  const code = text.charCodeAt(index);
  const insidePair = index > 0 && index < text.length && code >= 0xdc00 && code <= 0xdfff;
  return insidePair ? index + direction : index;
}

function cut(text: string, from: number, to: number): string {
  const start = safeBoundary(text, from, 1);
  const end = safeBoundary(text, to, -1);
  return `${start > 0 ? GAP : ''}${text.slice(start, end)}${end < text.length ? GAP : ''}`;
}

/**
 * Текст не длиннее limit: раздел со строкой line целиком, затем соседние разделы — сначала следующий,
 * потому что урок идёт вперёд. Слишком длинный раздел — окно вокруг самой строки.
 */
export function excerptNotes(text: string, options: { limit?: number; line?: number } = {}): string {
  const limit = options.limit ?? DEFAULT_EXCERPT_LIMIT;
  if (text.length <= limit) return text;
  const budget = Math.max(0, limit - 2 * GAP.length);
  const line = Math.max(0, options.line ?? 0);
  const starts = lineStarts(text);
  const sections = splitSections(text, starts);

  let index = 0;
  sections.forEach((section, i) => {
    if (section.startLine <= line) index = i;
  });
  const current = sections[index] ?? { start: 0, end: text.length, startLine: 0 };

  if (current.end - current.start >= budget) {
    const anchor = starts[Math.min(line, starts.length - 1)] ?? current.start;
    const from = Math.max(current.start, Math.min(anchor - Math.floor(budget / 4), current.end - budget));
    return cut(text, from, from + budget);
  }

  let from = current.start;
  let to = current.end;
  let previous = index - 1;
  let next = index + 1;
  for (;;) {
    const after = sections[next];
    const before = sections[previous];
    if (after && after.end - from <= budget) {
      to = after.end;
      next++;
    } else if (before && to - before.start <= budget) {
      from = before.start;
      previous--;
    } else break;
  }
  const left = budget - (to - from);
  if (sections[next]) to += left;
  else if (sections[previous]) from -= left;
  return cut(text, from, to);
}
