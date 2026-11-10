// Урок → текст Markdown. Чистая функция: время, подписи и данные приходят параметрами.
import type { HintRecord } from '../shared/ipc';
import type { SttEvent } from '../shared/stt';

export interface ExportLabels {
  title: string;
  exportedAt: string;
  notes: string;
  counts(replicas: number, hints: number): string;
  timeline: string;
  teacher: string;
  student: string;
  hint: string;
  fromStudent: string;
  auto: string;
  withScreen: string;
  cancelled: string;
  truncated: string;
  failed: string;
  empty: string;
}

export interface LessonExport {
  transcript: SttEvent[];
  hints: HintRecord[];
  notesName: string | null;
  exportedAt: number;
  labels: ExportLabels;
}

const two = (n: number) => String(n).padStart(2, '0');
const clock = (ts: number) => {
  const d = new Date(ts);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};
const dateTime = (ts: number) => {
  const d = new Date(ts);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}`;
};
const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ').trim();

type Item = { ts: number; order: number; lines: string[] };

export function formatLesson({ transcript, hints, notesName, exportedAt, labels }: LessonExport): string {
  const items: Item[] = [];
  transcript.forEach((event, index) => {
    const who = event.speaker === 'teacher' ? labels.teacher : labels.student;
    items.push({ ts: event.ts, order: index, lines: [`- **[${clock(event.ts)}] ${who}:** ${oneLine(event.text)}`] });
  });
  hints.forEach((hint, index) => {
    const tags = [labels.hint, ...(hint.origin === 'student' ? [labels.fromStudent] : []), ...(hint.origin === 'auto' ? [labels.auto] : []), ...(hint.withScreen ? [labels.withScreen] : [])];
    const lines = ['', `### [${clock(hint.startedAt)}] ${tags.join(' · ')}`, '', ...hint.question.split('\n').map((line) => `> ${line}`), ''];
    if (hint.text.trim() !== '') lines.push(hint.text.trim(), '');
    if (hint.status === 'cancelled') lines.push(`*${labels.cancelled}*`, '');
    if (hint.status === 'error' && hint.text.trim() === '') lines.push(`*${labels.failed}*`, '');
    if (hint.truncated) lines.push(`*${labels.truncated}*`, '');
    lines.push('---', '');
    // После реплик с тем же временем: подсказка отвечает на то, что только что прозвучало.
    items.push({ ts: hint.startedAt, order: transcript.length + index, lines });
  });
  items.sort((a, b) => a.ts - b.ts || a.order - b.order);

  const head = [`# ${labels.title} — ${dateTime(exportedAt)}`, ''];
  const meta = [`${labels.exportedAt}: ${dateTime(exportedAt)}`, ...(notesName ? [`${labels.notes}: ${notesName}`] : []), labels.counts(transcript.length, hints.length)];
  head.push(...meta.map((line) => `${line}  `), '');
  if (items.length === 0) return [...head, labels.empty, ''].join('\n');
  return [...head, `## ${labels.timeline}`, '', ...items.flatMap((item) => item.lines), ''].join('\n');
}

/** Только латиница, цифры и дефис: имя годится для любой файловой системы. */
export function exportFileName(ts: number): string {
  const d = new Date(ts);
  return `lesson-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}.md`;
}
