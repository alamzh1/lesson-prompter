import { afterEach, describe, expect, it } from 'vitest';
import type { InterviewAnswer, InterviewState } from '../shared/ipc';
import {
  applyInterviewChunk, formatLatency, lengthControls, mergeInterviewState, phaseText, refusedText, shownReply, stripPreview, timingRows,
} from './interview-view';
import { setLanguage, strings } from './strings';

const timings = { endDetectMs: null, sttMs: null, classifyMs: null, firstTokenMs: null, totalMs: null };
const answer = (patch: Partial<InterviewAnswer> = {}): InterviewAnswer => ({
  answerId: 'a1', questionId: 'q1', question: 'Расскажите о себе', length: 'normal', origin: 'manual', text: '', status: 'done',
  insufficient: false, meta: false, unsupportedNumbers: [], truncated: false, withScreen: false, timings, startedAt: 0, ...patch,
});
const state = (patch: Partial<InterviewState> = {}): InterviewState => ({ phase: 'waiting', question: null, pending: null, answer: null, history: [], ...patch });
const utterance = (text: string) => ({ id: 'u1', role: 'interviewer' as const, text, startedAt: 0, endedAt: null, complete: false, question: false });

afterEach(() => setLanguage('ru'));

describe('задержки', () => {
  it('нет замера — прочерк, а не ноль', () => {
    expect(formatLatency(null)).toBe('—');
    expect(formatLatency(0)).toBe('0 мс');
  });
  it('до секунды — миллисекунды, дальше секунды с запятой', () => {
    expect(formatLatency(850)).toBe('850 мс');
    expect(formatLatency(1234)).toBe('1,2 с');
  });
  it('на английском точка и "s"', () => {
    setLanguage('en');
    expect(formatLatency(1234)).toBe('1.2 s');
    expect(formatLatency(null)).toBe('-');
  });
  it('пять строк в порядке цепочки, незамеренное — прочерк', () => {
    const rows = timingRows({ ...timings, endDetectMs: 900, totalMs: 4000 });
    expect(rows.map((r) => r.key)).toEqual(['endDetectMs', 'sttMs', 'classifyMs', 'firstTokenMs', 'totalMs']);
    expect(rows.map((r) => r.value)).toEqual(['900 мс', '—', '—', '—', '4,0 с']);
  });
});

describe('состояния и отказы', () => {
  it('каждая из шести фаз называется своими словами', () => {
    const phases = ['waiting', 'listening', 'generating', 'ready', 'error', 'insufficient'] as const;
    expect(phases.map(phaseText)).toEqual(['Жду вопрос', 'Слушаю', 'Пишу ответ', 'Готово', 'Ошибка', 'Мало данных']);
  });
  it('отказ main объясняется человеческим текстом', () => {
    expect(refusedText('no-question')).toBe('Пока нечего отвечать: собеседник ещё ничего не сказал. Впишите вопрос в поле.');
    expect(refusedText('edge')).toMatch(/длину/);
    expect(refusedText('no-key')).toMatch(/ключ/i);
  });
});

describe('кнопки длины', () => {
  it('без ответа недоступны все', () => {
    expect(lengthControls(null)).toEqual({ shorter: false, longer: false, retry: false });
  });
  it('на краях недоступна соответствующая сторона', () => {
    expect(lengthControls(answer({ length: 'short' }))).toEqual({ shorter: false, longer: true, retry: true });
    expect(lengthControls(answer({ length: 'normal' }))).toEqual({ shorter: true, longer: true, retry: true });
    expect(lengthControls(answer({ length: 'long' }))).toEqual({ shorter: true, longer: false, retry: true });
  });
  it('пока ответ пишется, перегенерация недоступна', () => {
    expect(lengthControls(answer({ status: 'streaming' }))).toEqual({ shorter: false, longer: false, retry: false });
  });
});

describe('поток ответа', () => {
  it('чанк дописывается только к своему ответу', () => {
    const s = state({ phase: 'generating', answer: answer({ status: 'streaming', text: 'Я ' }) });
    expect(applyInterviewChunk(s, { answerId: 'a1', text: 'работаю' })?.answer?.text).toBe('Я работаю');
    expect(applyInterviewChunk(s, { answerId: 'другой', text: 'x' })).toBe(s);
    expect(applyInterviewChunk(null, { answerId: 'a1', text: 'x' })).toBeNull();
  });
  it('состояние без текста посреди потока не стирает накопленное', () => {
    const prev = state({ answer: answer({ status: 'streaming', text: 'Я работаю' }) });
    const next = state({ phase: 'generating', answer: answer({ status: 'streaming', text: '' }) });
    expect(mergeInterviewState(prev, next).answer?.text).toBe('Я работаю');
  });
  it('итоговое состояние приносит свой текст и побеждает', () => {
    const prev = state({ answer: answer({ status: 'streaming', text: 'Я рабо' }) });
    const done = state({ phase: 'ready', answer: answer({ status: 'done', text: 'Я работаю тестировщиком.' }) });
    expect(mergeInterviewState(prev, done).answer?.text).toBe('Я работаю тестировщиком.');
  });
  it('новый ответ не наследует текст прежнего', () => {
    const prev = state({ answer: answer({ answerId: 'a1', text: 'старый' }) });
    const next = state({ phase: 'generating', answer: answer({ answerId: 'a2', status: 'streaming', text: '' }) });
    expect(mergeInterviewState(prev, next).answer?.text).toBe('');
  });
});

describe('фраза и опоры', () => {
  it('ответ «фраза + Опоры:» — фраза отдельно, опоры отдельным списком; в потоке тоже', () => {
    const text = 'Я три года вела команду.\n\nОпоры:\n- 6 человек\n- DERUFA';
    expect(shownReply(answer({ text }))).toMatchObject({ text: 'Я три года вела команду.', supports: ['6 человек', 'DERUFA'] });
    expect(shownReply(answer({ status: 'streaming', text: 'Я три года вела команду.\n\nОпоры:\n- 6 чел' }))).toMatchObject({ text: 'Я три года вела команду.', supports: ['6 чел'] });
    expect(shownReply(answer({ text: 'Только фраза.' }))).toMatchObject({ text: 'Только фраза.', supports: [] });
  });
  it('нехватка: фразы нет, а опоры есть — всё равно «мало данных» без пустого места', () => {
    expect(shownReply(answer({ insufficient: true, text: 'Опоры:\n- уточнить' }))).toMatchObject({ text: '', noData: true, supports: ['уточнить'] });
  });
  it('маркер в потоке не виден', () => {
    expect(shownReply(answer({ status: 'streaming', text: '[мало данных] Честно, не работал' })).text).toBe('Честно, не работал');
  });
  it('превью полоски — фраза без опор', () => {
    expect(stripPreview(state({ phase: 'ready', answer: answer({ text: 'Я тестировщик.\n\nОпоры:\n- QA' }) }))).toBe('Я тестировщик.');
  });
});

describe('реплика', () => {
  it('нехватка данных без реплики показывает noData', () => {
    expect(shownReply(answer({ insufficient: true, text: '' }))).toEqual({ text: '', supports: [], noData: true, writing: false, metaHidden: false });
  });
  it('нехватка с репликой показывает реплику', () => {
    expect(shownReply(answer({ insufficient: true, text: 'Уточните, пожалуйста' }))).toEqual({ text: 'Уточните, пожалуйста', supports: [], noData: false, writing: false, metaHidden: false });
  });
  it('пока пишется, пустой текст — не нехватка', () => {
    expect(shownReply(answer({ status: 'streaming', text: '' }))).toEqual({ text: '', supports: [], noData: false, writing: false, metaHidden: false });
  });
  // История 26: комментарий модели в области реплики не показывается.
  it('в потоке начало уже совпало с мета-шаблоном — текст скрыт, вместо него «Пишу ответ»', () => {
    expect(shownReply(answer({ status: 'streaming', text: 'На экране открыт' }))).toEqual({ text: '', supports: [], noData: false, writing: true, metaHidden: false });
    expect(shownReply(answer({ status: 'streaming', text: '«Подготовка к ответу' }))).toMatchObject({ text: '', writing: true });
    expect(shownReply(answer({ status: 'streaming', text: 'Я три года' }))).toMatchObject({ text: 'Я три года', writing: false });
  });
  it('итог-комментарий скрыт до «Показать всё равно»', () => {
    const meta = answer({ meta: true, text: 'На экране открыт ChatGPT.' });
    expect(shownReply(meta)).toEqual({ text: '', supports: [], noData: false, writing: false, metaHidden: true });
    expect(shownReply(meta, true)).toEqual({ text: 'На экране открыт ChatGPT.', supports: [], noData: false, writing: false, metaHidden: false });
  });
  it('комментарий с маркером нехватки не скрывается: его не повторяли', () => {
    expect(shownReply(answer({ meta: true, insufficient: true, text: 'Кандидату стоит уточнить.' }))).toMatchObject({ text: 'Кандидату стоит уточнить.', metaHidden: false });
  });
  it('без ответа пусто', () => {
    expect(shownReply(null)).toEqual({ text: '', supports: [], noData: false, writing: false, metaHidden: false });
  });
});

describe('превью полоски', () => {
  it('в ожидании — название фазы', () => {
    expect(stripPreview(state())).toBe('Жду вопрос');
    expect(stripPreview(null)).toBe('Жду вопрос');
  });
  it('пока говорит собеседник — начало его реплики', () => {
    expect(stripPreview(state({ phase: 'listening', pending: utterance('Расскажите про опыт') }))).toBe('Слушаю: Расскажите про опыт');
  });
  it('готовый ответ — сама реплика', () => {
    expect(stripPreview(state({ phase: 'ready', answer: answer({ text: 'Я тестировщик.' }) }))).toBe('Я тестировщик.');
  });
  it('комментарий в полоске не показывается: в потоке — фаза, итог — пометка', () => {
    expect(stripPreview(state({ phase: 'generating', answer: answer({ status: 'streaming', text: 'На экране открыт' }) }))).toBe('Пишу ответ');
    expect(stripPreview(state({ phase: 'ready', answer: answer({ meta: true, text: 'На экране открыт ChatGPT.' }) }))).toBe(strings.interview.metaHidden);
  });
  it('нехватка данных без реплики — текст noData', () => {
    expect(stripPreview(state({ phase: 'insufficient', answer: answer({ insufficient: true, text: '' }) }))).toMatch(/нет данных/);
  });
});
