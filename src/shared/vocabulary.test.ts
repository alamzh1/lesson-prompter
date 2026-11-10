import { describe, expect, it } from 'vitest';
import { MAX_TERM_LENGTH, MAX_TERMS, parseVocabulary } from './vocabulary';

describe('parseVocabulary', () => {
  it('делит по строкам, запятым и точкам с запятой, обрезает пробелы', () => {
    expect(parseVocabulary('дробь, знаменатель;\n  Пифагор \n\n')).toEqual(['дробь', 'знаменатель', 'Пифагор']);
  });
  it('убирает повторы без учёта регистра, первый вариант остаётся', () => {
    expect(parseVocabulary('Пифагор\nпифагор\nПИФАГОР, дробь')).toEqual(['Пифагор', 'дробь']);
  });
  it('режет длинный термин и число терминов', () => {
    const many = Array.from({ length: MAX_TERMS + 10 }, (_, i) => `t${i}`).join('\n');
    expect(parseVocabulary(many)).toHaveLength(MAX_TERMS);
    expect(parseVocabulary('я'.repeat(MAX_TERM_LENGTH + 20))[0]).toHaveLength(MAX_TERM_LENGTH);
  });
  it('общий объём ограничен: лишние термины отбрасываются целиком', () => {
    const terms = parseVocabulary(Array.from({ length: MAX_TERMS }, () => 'x'.repeat(MAX_TERM_LENGTH)).map((t, i) => t + i).join('\n'));
    expect(terms.join('').length).toBeLessThanOrEqual(800);
    expect(terms.length).toBeLessThan(MAX_TERMS);
  });
});
