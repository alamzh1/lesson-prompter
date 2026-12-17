// Урок → текст Markdown. Чистая функция: время, подписи и данные приходят параметрами.
import { parseAnswer } from '../shared/interview';
import type { InterviewAnswer } from '../shared/ipc';
import type { SttEvent } from '../shared/stt';

export interface ExportLabels {
  title: string;
  exportedAt: string;
  notes: string;
  counts(replicas: number, answers: number): string;
  timeline: string;
  /** Микрофон: «Я». */
  teacher: string;
  /** Звук созвона: «Собеседник». */
  student: string;
  answer: string;
  supports: string;
  withScreen: string;
  insufficient: string;
  truncated: string;
  empty: string;
}

export interface LessonExport {
  transcript: SttEvent[];
  /** Только законченные ответы сеанса: недописанные и комментарии модели сюда не попадают. */
  answers: InterviewAnswer[];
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

export function formatLesson({ transcript, answers, notesName, exportedAt, labels }: LessonExport): string {
  const items: Item[] = [];
  transcript.forEach((event, index) => {
    const who = event.speaker === 'teacher' ? labels.teacher : labels.student;
    items.push({ ts: event.ts, order: index, lines: [`- **[${clock(event.ts)}] ${who}:** ${oneLine(event.text)}`] });
  });
  answers.forEach((answer, index) => {
    const tags = [labels.answer, ...(answer.withScreen ? [labels.withScreen] : []), ...(answer.insufficient ? [labels.insufficient] : [])];
    const lines = ['', `### [${clock(answer.startedAt)}] ${tags.join(' · ')}`, '', ...answer.question.split('\n').map((line) => `> ${line}`), ''];
    const { phrase, supports } = parseAnswer(answer.text);
    if (phrase !== '') lines.push(phrase, '');
    if (supports.length > 0) lines.push(`${labels.supports}:`, ...supports.map((item) => `- ${item}`), '');
    if (answer.truncated) lines.push(`*${labels.truncated}*`, '');
    lines.push('---', '');
    // После реплик с тем же временем: ответ на то, что только что прозвучало.
    items.push({ ts: answer.startedAt, order: transcript.length + index, lines });
  });
  items.sort((a, b) => a.ts - b.ts || a.order - b.order);

  const head = [`# ${labels.title} — ${dateTime(exportedAt)}`, ''];
  const meta = [`${labels.exportedAt}: ${dateTime(exportedAt)}`, ...(notesName ? [`${labels.notes}: ${notesName}`] : []), labels.counts(transcript.length, answers.length)];
  head.push(...meta.map((line) => `${line}  `), '');
  if (items.length === 0) return [...head, labels.empty, ''].join('\n');
  return [...head, `## ${labels.timeline}`, '', ...items.flatMap((item) => item.lines), ''].join('\n');
}

/** Только латиница, цифры и дефис: имя годится для любой файловой системы. */
export function exportFileName(ts: number): string {
  const d = new Date(ts);
  return `lesson-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}.md`;
}
