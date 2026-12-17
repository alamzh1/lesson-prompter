import { describe, expect, it } from 'vitest';
import { checkReply, META_PATTERNS } from './interview-quality';

// Профиля больше нет: факты лежат в конспекте, а он приходит в sources вместе с разговором.
const notes = 'DERUFA, менеджер продукта, 2021–2024: бэклог, рост конверсии на 12%';
const question = 'расскажите как вы согласовывали приоритеты в деруфе';
const check = (raw: string, q = question, sources = notes) => checkReply(raw, q, sources);

describe('checkReply: обычный ответ', () => {
  it('реплика без замечаний проходит как есть', () => {
    const r = check('В DERUFA я собирал запросы команд и раз в две недели согласовывал бэклог с руководителем.');
    expect(r).toEqual({ text: 'В DERUFA я собирал запросы команд и раз в две недели согласовывал бэклог с руководителем.', insufficient: false, meta: false, unsupportedNumbers: [] });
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
    'Как ИИ, я не знаю вашего опыта.',
    'Как языковая модель, я не могу этого знать.',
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

describe('checkReply: числа без источника', () => {
  it('«на 40%», которого нет ни в конспекте, ни в разговоре', () => {
    const r = check('В DERUFA я поднял конверсию на 40%.');
    expect(r.unsupportedNumbers).toEqual(['40%']);
  });

  it('число из конспекта, разговора или вопроса не флагуется', () => {
    expect(check('В DERUFA я поднял конверсию на 12%.').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA я работал с 2021 года.').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA бюджет был 1 500 000 рублей.', question, `${notes}\nСобеседник: бюджет 1 500 000`).unsupportedNumbers).toEqual([]);
    expect(check('Команда была из 7 человек.', 'у вас было 7 человек в команде').unsupportedNumbers).toEqual([]);
    expect(check('В DERUFA бюджет был 2 000 000 рублей.').unsupportedNumbers).toEqual(['2 000 000']);
  });
});
