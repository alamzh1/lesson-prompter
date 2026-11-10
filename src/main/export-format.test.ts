import { describe, expect, it } from 'vitest';
import type { HintRecord } from '../shared/ipc';
import type { SttEvent } from '../shared/stt';
import { exportFileName, formatLesson, type ExportLabels } from './export-format';

const labels: ExportLabels = {
  title: 'Урок',
  exportedAt: 'Экспорт',
  notes: 'Конспект',
  counts: (replicas, hints) => `Реплик: ${replicas}, подсказок: ${hints}`,
  timeline: 'Ход урока',
  teacher: 'Преподаватель',
  student: 'Ученик',
  hint: 'Подсказка',
  fromStudent: 'вопрос ученика',
  auto: 'автоподсказка',
  withScreen: 'со снимком экрана',
  cancelled: 'ответ отменён',
  truncated: 'ответ оборван на пределе длины',
  failed: 'ответа нет: запрос не удался',
  empty: 'В уроке нет ни расшифровки, ни подсказок.',
};
const at = (h: number, m: number, s: number) => new Date(2026, 10, 3, h, m, s).getTime();
const say = (id: string, speaker: SttEvent['speaker'], text: string, ts: number): SttEvent => ({ id, speaker, text, ts });
const hint = (over: Partial<HintRecord>): HintRecord => ({ hintId: 'h1', question: 'q', withScreen: false, text: 'a', status: 'done', truncated: false, startedAt: at(15, 0, 0), ...over });

describe('формат экспорта урока', () => {
  it('реплики и подсказки идут по времени, у каждой отметка ЧЧ:ММ:СС', () => {
    const md = formatLesson({
      transcript: [say('2', 'student', 'Как делить дроби?', at(15, 31, 20)), say('1', 'teacher', 'Начнём с дробей.', at(15, 31, 2))],
      hints: [hint({ startedAt: at(15, 31, 25), question: 'Как делить дроби?', text: 'Умножить на **обратную**.', origin: 'student' })],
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
    expect(md).toContain('- **[15:31:02] Преподаватель:** Начнём с дробей.');
    expect(md).toContain('- **[15:31:20] Ученик:** Как делить дроби?');
    expect(md).toContain('### [15:31:25] Подсказка · вопрос ученика');
    expect(md).toContain('> Как делить дроби?');
    expect(md).toContain('Умножить на **обратную**.');
    expect(md).toContain('Конспект: fractions.md');
    expect(md).toContain('Реплик: 2, подсказок: 1');
    expect(md.startsWith('# Урок — 03.11.2026 15:42')).toBe(true);
  });

  it('статусы подсказки названы словами, а не молчанием', () => {
    const md = formatLesson({
      transcript: [],
      hints: [
        hint({ hintId: 'a', startedAt: at(16, 0, 1), status: 'cancelled', text: 'начало' }),
        hint({ hintId: 'b', startedAt: at(16, 0, 2), status: 'error', text: '', error: { code: 'network' } }),
        hint({ hintId: 'c', startedAt: at(16, 0, 3), truncated: true, withScreen: true, origin: 'auto' }),
      ],
      notesName: null,
      exportedAt: at(16, 5, 0),
      labels,
    });
    expect(md).toContain('ответ отменён');
    expect(md).toContain('ответа нет: запрос не удался');
    expect(md).toContain('ответ оборван на пределе длины');
    expect(md).toContain('### [16:00:03] Подсказка · автоподсказка · со снимком экрана');
    expect(md).not.toContain('Конспект:');
  });

  it('пустой урок: сказано прямо, а не пустой файл', () => {
    expect(formatLesson({ transcript: [], hints: [], notesName: null, exportedAt: at(10, 0, 0), labels })).toContain('В уроке нет ни расшифровки, ни подсказок.');
  });

  it('перевод строки в реплике не разрывает список', () => {
    const md = formatLesson({ transcript: [say('1', 'teacher', 'строка один\nстрока два', at(9, 0, 0))], hints: [], notesName: null, exportedAt: at(9, 1, 0), labels });
    expect(md).toContain('- **[09:00:00] Преподаватель:** строка один строка два');
  });

  it('имя файла — по времени экспорта, без символов, опасных для файловых систем', () => {
    expect(exportFileName(at(15, 42, 7))).toBe('lesson-2026-11-03-1542.md');
    expect(exportFileName(at(9, 5, 0))).toMatch(/^[\w.-]+$/);
  });
});
