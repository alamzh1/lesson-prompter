import { describe, expect, it } from 'vitest';
import { emptyCandidate, type CandidateProfile } from './interview';
import { checkReply, META_PATTERNS, transliterate } from './interview-quality';

const derufa = (): CandidateProfile => ({
  ...emptyCandidate(),
  experience: [{ company: 'DERUFA', role: 'Менеджер продукта', period: '2021–2024', duties: 'бэклог', results: 'рост конверсии на 12%' }],
});
const question = 'расскажите как вы согласовывали приоритеты в деруфе';
const check = (raw: string, q = question, candidate = derufa(), sources = '') => checkReply(raw, q, candidate, sources);

describe('transliterate', () => {
  it('кириллица в латиницу, нижний регистр', () => {
    expect(transliterate('Деруфа')).toBe('derufa');
    expect(transliterate('DERUFA')).toBe('derufa');
    expect(transliterate('Щука и ёж')).toBe('schuka i ezh');
  });
});

describe('checkReply: обычный ответ', () => {
  it('реплика без замечаний проходит как есть', () => {
    const r = check('В DERUFA я собирал запросы команд и раз в две недели согласовывал бэклог с руководителем.');
    expect(r).toEqual({ text: 'В DERUFA я собирал запросы команд и раз в две недели согласовывал бэклог с руководителем.', insufficient: false, meta: false, missingCompany: null, unsupportedNumbers: [] });
  });

  it('кавычки вокруг ответа снимаются', () => {
    expect(check('«В DERUFA я вёл бэклог.»').text).toBe('В DERUFA я вёл бэклог.');
    expect(check('  "В DERUFA я вёл бэклог."  ').text).toBe('В DERUFA я вёл бэклог.');
    expect(check('В «DERUFA» я вёл бэклог.').text).toBe('В «DERUFA» я вёл бэклог.');
  });
});

describe('checkReply: маркер нехватки данных', () => {
  it('маркер вырезается, остаток — нейтральная реплика', () => {
    const r = check('[мало данных] Честно скажу, этим я напрямую не занимался, но могу рассказать про бэклог.');
    expect(r.insufficient).toBe(true);
    expect(r.text).toBe('Честно скажу, этим я напрямую не занимался, но могу рассказать про бэклог.');
  });

  it('маркер без текста — insufficient и пустой текст', () => {
    expect(check('[мало данных]')).toMatchObject({ insufficient: true, text: '' });
    expect(check('  «[Мало данных]»  ')).toMatchObject({ insufficient: true, text: '' });
  });
});

describe('checkReply: мета-комментарии вместо реплики', () => {
  it.each([
    'На экране открыт ChatGPT. Ошибок в интерфейсе нет.',
    'Ошибок в вопросе нет, вопрос понятен.',
    'Ошибок в самом вопросе нет.',
    'Подготовка к ответу по конспекту: опирайтесь на опыт.',
    'Опирайтесь на проект платформы рассылок.',
    'Можно ответить так: я вёл бэклог.',
    'Рекомендую рассказать про бэклог.',
    'Вопрос HR касается приоритизации.',
    'Кандидату стоит упомянуть DERUFA.',
    'Готовая реплика: я вёл бэклог.',
  ])('«%s» — meta', (raw) => {
    expect(check(raw).meta).toBe(true);
  });

  it('обычная реплика со словом «экран» внутри не мета', () => {
    expect(check('В DERUFA я переделывал экран оплаты и согласовывал это с командой.').meta).toBe(false);
  });

  it('мета ищется только в начале ответа', () => {
    expect(check(`В DERUFA я вёл бэклог. ${'Дальше обычный рассказ. '.repeat(12)}Рекомендую всем так делать.`).meta).toBe(false);
  });

  it('образцы — список регулярных выражений', () => {
    expect(META_PATTERNS.length).toBeGreaterThanOrEqual(9);
  });
});

describe('checkReply: компания из вопроса', () => {
  it('вопрос про «деруфе», ответ без DERUFA — missingCompany', () => {
    expect(check('Я собирал запросы команд и согласовывал бэклог.').missingCompany).toBe('DERUFA');
  });

  it('«деруфа» в ответе русскими буквами совпадает с DERUFA', () => {
    expect(check('В Деруфе я собирал запросы команд.').missingCompany).toBeNull();
    expect(check('В деруфа я собирал запросы.').missingCompany).toBeNull();
  });

  it('вопрос не про компанию — без замечания', () => {
    expect(check('Я собирал запросы команд.', 'расскажите о себе').missingCompany).toBeNull();
  });
});

describe('checkReply: числа без источника', () => {
  it('«на 40%», которого нет ни в профиле, ни в источниках', () => {
    const r = check('В DERUFA я поднял конверсию на 40%.');
    expect(r.unsupportedNumbers).toEqual(['40%']);
  });

  it('число из профиля или из источников не флагуется', () => {
    expect(check('В DERUFA я поднял конверсию на 12%.').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA я работал с 2021 года.').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA бюджет был 1 500 000 рублей.', question, derufa(), 'Резюме: бюджет 1 500 000').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA бюджет был 2 000 000 рублей.').unsupportedNumbers).toEqual(['2 000 000']);
  });
});
