import { describe, expect, it } from 'vitest';
import { DEFAULT_EXCERPT_LIMIT, excerptNotes } from './notes-excerpt';

const section = (title: string, length: number, fill = 'x') => `# ${title}\n${fill.repeat(length)}\n`;

describe('excerptNotes', () => {
  it('короткий конспект отдаёт целиком', () => {
    expect(excerptNotes('# А\nтекст\n', { limit: 100, line: 0 })).toBe('# А\nтекст\n');
  });

  it('предел по умолчанию около 8000 символов', () => {
    expect(DEFAULT_EXCERPT_LIMIT).toBe(8000);
    expect(excerptNotes('z'.repeat(20000)).length).toBeLessThanOrEqual(8000);
  });

  it('раздел у позиции попадает целиком, дальний — нет', () => {
    const text = section('Первый', 500, 'a') + section('Второй', 500, 'b') + section('Третий', 500, 'c') + section('Четвёртый', 500, 'd');
    // Строка 4 — заголовок «Третий»: у него по две строки в разделе.
    const result = excerptNotes(text, { limit: 700, line: 4 });
    expect(result.length).toBeLessThanOrEqual(700);
    expect(result).toContain(section('Третий', 500, 'c'));
    expect(result).not.toContain('# Первый');
  });

  it('позиция в конце: отдаётся конец, а не начало файла', () => {
    const text = section('Начало', 900, 'a') + section('Конец', 100, 'b');
    const result = excerptNotes(text, { limit: 300, line: 2 });
    expect(result).toContain(section('Конец', 100, 'b'));
    expect(result).not.toContain('# Начало');
    expect(result.length).toBeLessThanOrEqual(300);
  });

  it('заголовок внутри блока кода разделом не считается', () => {
    const text = `# Раз\n${'a'.repeat(50)}\n\`\`\`\n# не заголовок\n\`\`\`\n${'b'.repeat(50)}\n# Два\n${'c'.repeat(500)}\n`;
    const result = excerptNotes(text, { limit: 200, line: 3 });
    expect(result).toContain('# Раз');
    expect(result).toContain('# не заголовок');
    expect(result).toContain('b'.repeat(50));
    expect(result).not.toContain('c'.repeat(500));
  });

  it('раздел длиннее предела: окно вокруг позиции', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `строка-${i}`).join('\n');
    const result = excerptNotes(lines, { limit: 500, line: 700 });
    expect(result.length).toBeLessThanOrEqual(500);
    expect(result).toContain('строка-700');
    expect(result).not.toContain('строка-10\n');
  });

  it('обрыв показан и не режет суррогатную пару', () => {
    const result = excerptNotes('😀'.repeat(1000), { limit: 101, line: 0 });
    expect(result).toContain('[…]');
    expect(result.replace(/\n\[…\]\n/g, '')).toMatch(/^(😀)+$/u);
  });
});
