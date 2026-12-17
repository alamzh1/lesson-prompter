import { describe, expect, it } from 'vitest';
import {
  defaultInterviewSettings,
  INSUFFICIENT_MARKER,
  INTERVIEW_LENGTH_RULES,
  interviewMaxTokens,
  longerLength,
  parseAnswer,
  sanitizeInterviewSettings,
  SESSION_SYSTEM_PROMPT,
  sessionSystemPrompt,
  shorterLength,
} from './interview';
import { MAX_SYSTEM_PROMPT_LENGTH } from './llm';

describe('настройки ответа по умолчанию', () => {
  it('пауза 900, длина обычная; снимка (он теперь на верхнем уровне), автоответа, режима и профиля нет', () => {
    const s = sanitizeInterviewSettings(undefined);
    expect(s).toEqual({ length: 'normal', endPauseMs: 900 });
    expect(defaultInterviewSettings()).toEqual(s);
  });

  it('мусор не роняет: каждое поле приводится к умолчанию; прежние autoAnswer, useNotes, interviewerSource отбрасываются', () => {
    const s = sanitizeInterviewSettings({ length: 'huge', autoAnswer: true, withScreen: 1, useNotes: false, endPauseMs: 'быстро', interviewerSource: 'teacher', context: 42, candidate: 'Иван' });
    expect(s).toEqual(defaultInterviewSettings());
    expect(() => sanitizeInterviewSettings(null)).not.toThrow();
    expect(() => sanitizeInterviewSettings([1, 2])).not.toThrow();
  });

  it('пауза зажимается в 500–3000 мс', () => {
    expect(sanitizeInterviewSettings({ endPauseMs: 100 }).endPauseMs).toBe(500);
    expect(sanitizeInterviewSettings({ endPauseMs: 99_999 }).endPauseMs).toBe(3000);
    expect(sanitizeInterviewSettings({ endPauseMs: 1234.6 }).endPauseMs).toBe(1235);
    expect(sanitizeInterviewSettings({ endPauseMs: Number.NaN }).endPauseMs).toBe(900);
  });

  it('лишние поля прежнего собеседования отбрасываются: они перенесены миграцией 3→4', () => {
    expect(sanitizeInterviewSettings({ length: 'long', withScreen: true, endPauseMs: 1500, context: 'DERUFA', systemPrompt: 'Свой', candidate: { name: 'Иван' } })).toEqual({ length: 'long', endPauseMs: 1500 });
  });
});

describe('промпт сеанса', () => {
  it('фраза от первого лица, формат «Опоры:» с 2–3 пунктами, без markdown', () => {
    for (const phrase of ['готовую фразу от первого лица', 'строка «Опоры:» и 2–3 пункта', '«- »', 'без markdown']) expect(SESSION_SYSTEM_PROMPT).toContain(phrase);
  });

  it('факты о себе только из конспекта и разговора, маркер нехватки, язык вопроса, роли «Я/Собеседник»', () => {
    expect(INSUFFICIENT_MARKER).toBe('[мало данных]');
    expect(SESSION_SYSTEM_PROMPT).toContain(INSUFFICIENT_MARKER);
    expect(SESSION_SYSTEM_PROMPT).toMatch(/только из конспекта и сказанного в разговоре/);
    expect(SESSION_SYSTEM_PROMPT).toMatch(/Язык ответа — язык вопроса/);
    expect(SESSION_SYSTEM_PROMPT).toContain('«Я» — сам человек, «Собеседник»');
    for (const tag of ['<notes>', '<dialogue>', '<earlier_answers>', '<question>', '<answer_length>', '<user_instructions>']) expect(SESSION_SYSTEM_PROMPT).toContain(tag);
  });

  it('не знает ни преподавателя, ни кандидата: режима нет', () => {
    expect(SESSION_SYSTEM_PROMPT).not.toMatch(/преподавател|ученик|кандидат|интервьюер/i);
    expect(SESSION_SYSTEM_PROMPT.length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_LENGTH);
  });

  it('«Как отвечать» — блоком после встроенного, не вместо него; пустое ничего не добавляет', () => {
    expect(sessionSystemPrompt('')).toBe(SESSION_SYSTEM_PROMPT);
    expect(sessionSystemPrompt('  \n ')).toBe(SESSION_SYSTEM_PROMPT);
    expect(sessionSystemPrompt('  Отвечай по-деловому ')).toBe(`${SESSION_SYSTEM_PROMPT}\n\n<user_instructions>\nОтвечай по-деловому\n</user_instructions>`);
  });
});

describe('parseAnswer: фраза и опоры', () => {
  it('«фраза, пустая строка, Опоры: и пункты» — фраза и список пунктов', () => {
    expect(parseAnswer('Я три года вёл бэклог платформы.\n\nОпоры:\n- а\n- б')).toEqual({ phrase: 'Я три года вёл бэклог платформы.', supports: ['а', 'б'] });
  });

  it('без «Опоры:» — только фраза', () => {
    expect(parseAnswer('  Я вёл бэклог.\nИ согласовывал приоритеты.  ')).toEqual({ phrase: 'Я вёл бэклог.\nИ согласовывал приоритеты.', supports: [] });
    expect(parseAnswer('')).toEqual({ phrase: '', supports: [] });
  });

  it('пункты с «•», «*», «1.» и без знака; пустые строки выпадают; регистр и жирный заголовок не мешают', () => {
    expect(parseAnswer('Фраза.\n\n**Опоры:**\n• SQL\n\n* Kafka\n1. 2021 год\nбез знака')).toEqual({ phrase: 'Фраза.', supports: ['SQL', 'Kafka', '2021 год', 'без знака'] });
    expect(parseAnswer('Фраза.\nопоры: метрика роста')).toEqual({ phrase: 'Фраза.', supports: ['метрика роста'] });
  });

  it('поток оборвался на заголовке — фраза есть, опор ещё нет', () => {
    expect(parseAnswer('Фраза.\n\nОпоры:')).toEqual({ phrase: 'Фраза.', supports: [] });
  });

  it('слово «опоры» внутри фразы — не заголовок', () => {
    expect(parseAnswer('Мы меняли опоры моста за два месяца.')).toEqual({ phrase: 'Мы меняли опоры моста за два месяца.', supports: [] });
  });
});

describe('длина ответа и лимит токенов', () => {
  it('правило длины: предложения и секунды речи', () => {
    expect(INTERVIEW_LENGTH_RULES.short).toMatch(/1–2 предложения.*10–15 секунд речи/);
    expect(INTERVIEW_LENGTH_RULES.normal).toMatch(/2–4 предложения.*20–35 секунд/);
    expect(INTERVIEW_LENGTH_RULES.long).toMatch(/4–7 предложений.*40–60 секунд/);
  });

  it('400/800/1400 без думания, +2000 на моделях с думанием', () => {
    expect(['short', 'normal', 'long'].map((l) => interviewMaxTokens(l as 'short', 'claude-haiku-5-5'))).toEqual([400, 800, 1400]);
    expect(interviewMaxTokens('short', 'claude-sonnet-5-5')).toBe(2400);
    expect(interviewMaxTokens('long', 'claude-opus-5-5')).toBe(3400);
  });

  it('соседняя длина; на краях null', () => {
    expect(shorterLength('long')).toBe('normal');
    expect(shorterLength('short')).toBeNull();
    expect(longerLength('normal')).toBe('long');
    expect(longerLength('long')).toBeNull();
  });
});
