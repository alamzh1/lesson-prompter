import { describe, expect, it } from 'vitest';
import type { InterviewAnswer } from '../shared/ipc';
import type { SttEvent } from '../shared/stt';
import { exportFileName, formatLesson, type ExportLabels } from './export-format';

const labels: ExportLabels = {
  title: 'Урок',
  exportedAt: 'Экспорт',
  notes: 'Конспект',
  counts: (replicas, answers) => `Реплик: ${replicas}, ответов: ${answers}`,
  timeline: 'Ход разговора',
  teacher: 'Я',
  student: 'Собеседник',
  answer: 'Ответ',
  supports: 'Опоры',
  withScreen: 'со снимком экрана',
  insufficient: 'мало данных в конспекте',
  truncated: 'ответ оборван на пределе длины',
  empty: 'В уроке нет ни расшифровки, ни ответов.',
};
const at = (h: number, m: number, s: number) => new Date(2026, 10, 3, h, m, s).getTime();
const say = (id: string, speaker: SttEvent['speaker'], text: string, ts: number): SttEvent => ({ id, speaker, text, ts });
const answer = (over: Partial<InterviewAnswer>): InterviewAnswer => ({
  answerId: 'a1', questionId: null, question: 'q', length: 'normal', origin: 'manual', text: 'a', status: 'done', insufficient: false, meta: false, unsupportedNumbers: [], truncated: false, withScreen: false,
  timings: { endDetectMs: null, sttMs: null, classifyMs: null, firstTokenMs: null, totalMs: null }, startedAt: at(15, 0, 0), ...over,
});

describe('формат экспорта урока', () => {
  it('реплики «Я/Собеседник» и ответы идут по времени; у ответа вопрос, фраза и опоры', () => {
    const md = formatLesson({
      transcript: [say('2', 'student', 'Как вы делите дроби?', at(15, 31, 20)), say('1', 'teacher', 'Начнём с дробей.', at(15, 31, 2))],
      answers: [answer({ startedAt: at(15, 31, 25), question: 'Как вы делите дроби?', text: 'Я умножаю на обратную дробь.\n\nОпоры:\n- перевернуть делитель\n- сократить' })],
      notesName: 'fractions.md',
      exportedAt: at(15, 42, 0),
      labels,
    });
    const lines = md.split('\n');
    const first = lines.findIndex((l) => l.includes('[15:31:02]'));
    const second = lines.findIndex((l) => l.includes('[15:31:20]'));
    const third = lines.findIndex((l) => l.includes('[15:31:25]'));
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
    expect(md).toContain('- **[15:31:02] Я:** Начнём с дробей.');
    expect(md).toContain('- **[15:31:20] Собеседник:** Как вы делите дроби?');
    expect(md).toContain('### [15:31:25] Ответ\n');
    expect(md).toContain('> Как вы делите дроби?');
    expect(md).toContain('Я умножаю на обратную дробь.\n\nОпоры:\n- перевернуть делитель\n- сократить');
    expect(md).toContain('Конспект: fractions.md');
    expect(md).toContain('Реплик: 2, ответов: 1');
    expect(md.startsWith('# Урок — 03.11.2026 15:42')).toBe(true);
  });

  it('пометки «со снимком», «мало данных», обрезка; без опор — только фраза; меток урока нет', () => {
    const md = formatLesson({
      transcript: [],
      answers: [answer({ answerId: 'a', startedAt: at(16, 0, 3), truncated: true, withScreen: true, insufficient: true, text: 'Честно, с этим я не работал.' })],
      notesName: null,
      exportedAt: at(16, 5, 0),
      labels,
    });
    expect(md).toContain('### [16:00:03] Ответ · со снимком экрана · мало данных в конспекте');
    expect(md).toContain('ответ оборван на пределе длины');
    expect(md).toContain('Честно, с этим я не работал.');
    expect(md).not.toContain('Опоры');
    expect(md).not.toMatch(/автоподсказк|Подсказка|Преподаватель|Ученик/);
    expect(md).not.toContain('Конспект:');
  });

  it('пустой урок: сказано прямо, а не пустой файл', () => {
    expect(formatLesson({ transcript: [], answers: [], notesName: null, exportedAt: at(10, 0, 0), labels })).toContain('В уроке нет ни расшифровки, ни ответов.');
  });

  it('перевод строки в реплике не разрывает список', () => {
    const md = formatLesson({ transcript: [say('1', 'teacher', 'строка один\nстрока два', at(9, 0, 0))], answers: [], notesName: null, exportedAt: at(9, 1, 0), labels });
    expect(md).toContain('- **[09:00:00] Я:** строка один строка два');
  });

  it('имя файла — по времени экспорта, без символов, опасных для файловых систем', () => {
    expect(exportFileName(at(15, 42, 7))).toBe('lesson-2026-11-03-1542.md');
    expect(exportFileName(at(9, 5, 0))).toMatch(/^[\w.-]+$/);
  });
});
