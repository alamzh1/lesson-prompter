import { describe, expect, it } from 'vitest';
import {
  defaultInterviewSettings,
  emptyCandidate,
  formatCandidateBlock,
  INSUFFICIENT_MARKER,
  INTERVIEW_LENGTH_RULES,
  INTERVIEW_SYSTEM_PROMPT,
  interviewMaxTokens,
  interviewSystemPrompt,
  longerLength,
  MAX_CONTEXT_LENGTH,
  MAX_FIELD_LENGTH,
  MAX_RESUME_LENGTH,
  MAX_WORK_ENTRIES,
  sanitizeInterviewSettings,
  shorterLength,
  type CandidateProfile,
  type InterviewSettings,
} from './interview';
import { DEFAULT_SYSTEM_PROMPT, MAX_SYSTEM_PROMPT_LENGTH } from './llm';

const fullCandidate = (): CandidateProfile => ({
  name: 'Иван Петров',
  targetRole: 'Продакт-менеджер',
  education: 'МГУ, экономика',
  skills: 'Приоритизация, A/B-тесты',
  experience: [
    { company: 'DERUFA', role: 'Менеджер продукта', period: '2021–2024', duties: 'Вёл бэклог платформы', results: 'Запустил новый онбординг' },
    { company: 'Яндекс', role: 'Аналитик', period: '2019–2021', duties: 'Отчёты по воронке', results: '' },
  ],
  projects: 'Платформа рассылок',
  techStack: 'SQL, Python, Amplitude',
  salary: 'от 300 000 ₽',
  relocation: 'Готов к релокации в Белград',
  unconfirmed: 'Не уверен в сроках проекта рассылок',
  resumeText: 'Резюме: работал в DERUFA и Яндексе.',
});

const withCandidate = (candidate: CandidateProfile, extra: Partial<InterviewSettings> = {}): InterviewSettings => ({ ...defaultInterviewSettings(), candidate, ...extra });

describe('настройки собеседования по умолчанию', () => {
  it('авто и снимок выключены, пауза 900, интервьюер — системный звук, конспект включён, длина обычная', () => {
    const s = sanitizeInterviewSettings(undefined);
    expect(s).toMatchObject({ autoAnswer: false, withScreen: false, endPauseMs: 900, interviewerSource: 'student', useNotes: true, length: 'normal', context: '' });
    expect(s.systemPrompt).toBeUndefined();
    expect(s.candidate).toEqual(emptyCandidate());
    expect(defaultInterviewSettings()).toEqual(s);
  });

  it('мусор не роняет: каждое поле приводится к умолчанию', () => {
    const s = sanitizeInterviewSettings({ length: 'huge', autoAnswer: 'да', withScreen: 1, useNotes: 'нет', endPauseMs: 'быстро', interviewerSource: 'zoom', context: 42, candidate: 'Иван' });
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

  it('верные значения сохраняются', () => {
    const s = sanitizeInterviewSettings({ length: 'long', autoAnswer: true, withScreen: true, useNotes: false, endPauseMs: 1500, interviewerSource: 'teacher', context: 'DERUFA, продакт', systemPrompt: 'Свой промпт', candidate: fullCandidate() });
    expect(s).toEqual({ length: 'long', autoAnswer: true, withScreen: true, useNotes: false, endPauseMs: 1500, interviewerSource: 'teacher', context: 'DERUFA, продакт', systemPrompt: 'Свой промпт', candidate: fullCandidate() });
  });

  it('строки обрезаются по пределам, мест работы не больше 20', () => {
    const long = 'я'.repeat(50_000);
    const work = { company: long, role: long, period: long, duties: long, results: long };
    const s = sanitizeInterviewSettings({ context: long, systemPrompt: long, candidate: { ...fullCandidate(), name: long, unconfirmed: long, resumeText: long, experience: Array.from({ length: 30 }, () => work) } });
    expect(s.context).toHaveLength(MAX_CONTEXT_LENGTH);
    expect(s.systemPrompt).toHaveLength(MAX_SYSTEM_PROMPT_LENGTH);
    expect(s.candidate.name).toHaveLength(MAX_FIELD_LENGTH);
    expect(s.candidate.unconfirmed).toHaveLength(MAX_FIELD_LENGTH);
    expect(s.candidate.resumeText).toHaveLength(MAX_RESUME_LENGTH);
    expect(s.candidate.experience).toHaveLength(MAX_WORK_ENTRIES);
    expect(s.candidate.experience[0]?.duties).toHaveLength(MAX_FIELD_LENGTH);
    expect([MAX_FIELD_LENGTH, MAX_RESUME_LENGTH, MAX_CONTEXT_LENGTH, MAX_WORK_ENTRIES]).toEqual([2000, 20_000, 4000, 20]);
  });

  it('место работы: мусорные записи выпадают, недостающие поля пустые', () => {
    const s = sanitizeInterviewSettings({ candidate: { experience: ['DERUFA', null, { company: 'DERUFA', role: 5 }] } });
    expect(s.candidate.experience).toEqual([{ company: 'DERUFA', role: '', period: '', duties: '', results: '' }]);
  });

  it('пустой промпт и промпт, равный встроенному, не хранятся', () => {
    expect(sanitizeInterviewSettings({ systemPrompt: '   ' }).systemPrompt).toBeUndefined();
    expect(sanitizeInterviewSettings({ systemPrompt: INTERVIEW_SYSTEM_PROMPT }).systemPrompt).toBeUndefined();
  });
});

describe('промпт суфлёра', () => {
  it('все положения §5 брифа', () => {
    for (const phrase of [
      'ИИ-суфлёр кандидата во время собеседования',
      'готовые ответы от первого лица на вопросы интервьюера',
      'Используй профиль кандидата и историю разговора',
      'естественно, кратко и конкретно',
      'Не анализируй экран, транскрипцию или правильность вопроса',
      'Не давай советов вместо ответа',
      '«Можно ответить так», «Рекомендую», «Подготовка к ответу»',
      'Не придумывай профессиональный опыт, результаты, бюджеты и достижения',
      'Если вопрос касается конкретной компании, отвечай о ней',
      'Если данных недостаточно, не выдумывай факты',
      'Выводи только готовую реплику кандидата',
    ]) {
      expect(INTERVIEW_SYSTEM_PROMPT).toContain(phrase);
    }
  });

  it('маркер нехватки, приоритет подтверждённого, без markdown и списков, расшифровка с ошибками', () => {
    expect(INSUFFICIENT_MARKER).toBe('[мало данных]');
    expect(INTERVIEW_SYSTEM_PROMPT).toContain(INSUFFICIENT_MARKER);
    expect(INTERVIEW_SYSTEM_PROMPT).toMatch(/приоритет явно подтверждённым данным структурированного профиля/);
    expect(INTERVIEW_SYSTEM_PROMPT).toMatch(/Не превращай предположения .* в подтверждённые факты/);
    expect(INTERVIEW_SYSTEM_PROMPT).toMatch(/без markdown, списков/);
    expect(INTERVIEW_SYSTEM_PROMPT).toMatch(/нет знаков препинания и бывают ошибки распознавания/);
    for (const tag of ['<candidate_profile>', '<resume_unconfirmed>', '<lesson_notes_unconfirmed>', '<interview_context>']) expect(INTERVIEW_SYSTEM_PROMPT).toContain(tag);
  });

  it('не содержит промпта урока: ни целиком, ни по фразам', () => {
    expect(INTERVIEW_SYSTEM_PROMPT).not.toContain(DEFAULT_SYSTEM_PROMPT);
    for (const sentence of DEFAULT_SYSTEM_PROMPT.split(/(?<=[.:])\s+/)) {
      if (sentence.length > 20) expect(INTERVIEW_SYSTEM_PROMPT).not.toContain(sentence);
    }
    expect(INTERVIEW_SYSTEM_PROMPT).not.toMatch(/преподавател|ученик/i);
    expect(INTERVIEW_SYSTEM_PROMPT.length).toBeLessThanOrEqual(MAX_SYSTEM_PROMPT_LENGTH);
  });

  it('свой промпт или встроенный; длина ответа на него не влияет', () => {
    expect(interviewSystemPrompt(defaultInterviewSettings())).toBe(INTERVIEW_SYSTEM_PROMPT);
    expect(interviewSystemPrompt({ ...defaultInterviewSettings(), systemPrompt: 'Мой' })).toBe('Мой');
    const prompts = (['short', 'normal', 'long'] as const).map((length) => interviewSystemPrompt({ ...defaultInterviewSettings(), length }));
    expect(new Set(prompts).size).toBe(1);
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
    expect(shorterLength('normal')).toBe('short');
    expect(shorterLength('short')).toBeNull();
    expect(longerLength('short')).toBe('normal');
    expect(longerLength('normal')).toBe('long');
    expect(longerLength('long')).toBeNull();
  });
});

describe('блок профиля кандидата', () => {
  it('все 15 пунктов профиля, включая каждое место работы', () => {
    const block = formatCandidateBlock(withCandidate(fullCandidate()), null);
    for (const text of [
      'Иван Петров', 'Продакт-менеджер', 'МГУ, экономика', 'Приоритизация, A/B-тесты',
      'DERUFA', 'Менеджер продукта', '2021–2024', 'Вёл бэклог платформы', 'Запустил новый онбординг',
      'Яндекс', 'Аналитик', '2019–2021', 'Отчёты по воронке',
      'Платформа рассылок', 'SQL, Python, Amplitude', 'от 300 000 ₽', 'Готов к релокации в Белград', 'Не уверен в сроках проекта рассылок',
    ]) {
      expect(block).toContain(text);
    }
    for (const label of ['Имя', 'Целевая должность', 'Образование', 'Навыки', 'Опыт работы', 'Компания', 'Должность', 'Период работы', 'Обязанности', 'Подтверждённые результаты', 'Проекты', 'Технический стек', 'Зарплатные ожидания', 'Условия релокации', 'Ограничения и неподтверждённые сведения']) {
      expect(block).toContain(`${label}`);
    }
  });

  it('подтверждённое выше неподтверждённого: профиль, контекст, резюме, конспект — в разных блоках', () => {
    const block = formatCandidateBlock(withCandidate(fullCandidate(), { context: 'Собеседование в DERUFA' }), 'Конспект: метрики роста');
    const order = ['<candidate_profile>', '</candidate_profile>', '<interview_context>', 'Собеседование в DERUFA', '</interview_context>', '<resume_unconfirmed>', 'Резюме: работал', '</resume_unconfirmed>', '<lesson_notes_unconfirmed>', 'Конспект: метрики роста', '</lesson_notes_unconfirmed>'].map((t) => block.indexOf(t));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(block.indexOf('Резюме: работал')).toBeGreaterThan(block.indexOf('</candidate_profile>'));
  });

  it('пустые поля опускаются; пустое место работы не выводится', () => {
    const candidate = { ...emptyCandidate(), name: 'Иван', experience: [{ company: '', role: '', period: '', duties: '', results: '' }, { company: 'DERUFA', role: '', period: '', duties: '', results: '' }] };
    const block = formatCandidateBlock(withCandidate(candidate), null);
    expect(block).toContain('Иван');
    expect(block).toContain('DERUFA');
    for (const label of ['Образование', 'Навыки', 'Должность', 'Проекты', 'Зарплатные ожидания']) expect(block).not.toContain(label);
    expect(block).not.toContain('<interview_context>');
    expect(block).not.toContain('<resume_unconfirmed>');
    expect(block).not.toContain('<lesson_notes_unconfirmed>');
  });

  it('пустой профиль назван пустым: модели нечем подменить факты', () => {
    const block = formatCandidateBlock(defaultInterviewSettings(), '   ');
    expect(block).toMatch(/<candidate_profile>[\s\S]*не заполнен[\s\S]*<\/candidate_profile>/);
    expect(block).not.toContain('<lesson_notes_unconfirmed>');
  });

  it('детерминирован: тот же вход — та же строка', () => {
    const s = withCandidate(fullCandidate(), { context: 'x' });
    expect(formatCandidateBlock(s, 'n')).toBe(formatCandidateBlock(structuredClone(s), 'n'));
  });
});
