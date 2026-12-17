import { describe, expect, it } from 'vitest';
import { INTERVIEW_LENGTH_RULES, SESSION_SYSTEM_PROMPT } from '../../shared/interview';
import type { InterviewUtterance } from '../../shared/ipc';
import { toAnthropicBody } from '../hints/anthropic-provider';
import { buildInterviewRequest, META_RETRY_NOTE, type InterviewRequestInput } from './interview-context';

const utterance = (i: number, role: InterviewUtterance['role'], text: string): InterviewUtterance => ({ id: `u${i}`, role, text, startedAt: i, endedAt: i + 1, complete: true, question: false });

function input(patch: Partial<InterviewRequestInput> = {}): InterviewRequestInput {
  return { model: 'claude-haiku-5-5', instructions: '', notesExcerpt: null, history: [], earlierAnswers: [], question: 'Расскажите о своём опыте', length: 'normal', ...patch };
}

type Body = { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
const body = (patch: Partial<InterviewRequestInput> = {}) => toAnthropicBody(buildInterviewRequest(input(patch))) as unknown as Body;
const userText = (b: Body): string => {
  const content = b.messages[0]!.content;
  if (typeof content === 'string') return content;
  return (content as { type: string; text?: string }[]).find((p) => p.type === 'text')!.text!;
};

describe('buildInterviewRequest', () => {
  it('system — встроенный промпт сеанса; второй блок с точкой кэша — конспект в <notes>', () => {
    const b = body({ notesExcerpt: 'Анна, тимлид в DERUFA с 2021 года' });
    expect(b.system[0]!.text).toBe(SESSION_SYSTEM_PROMPT);
    expect(b.system[1]!.text).toBe('<notes>\nАнна, тимлид в DERUFA с 2021 года\n</notes>');
    expect(b.system[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(b.system).toHaveLength(2);
  });

  it('конспекта нет — блок говорит, что фактов нет: модели нечем подменить пробел', () => {
    expect(body().system[1]!.text).toMatch(/^<notes>\n.*не открыт.*\n<\/notes>$/);
    expect(body({ notesExcerpt: '   ' }).system[1]!.text).toMatch(/не открыт/);
  });

  it('«Как отвечать» — блоком <user_instructions> после встроенного промпта, не вместо него', () => {
    const system = body({ instructions: 'Отвечай коротко и по-деловому' }).system[0]!.text;
    expect(system.startsWith(SESSION_SYSTEM_PROMPT)).toBe(true);
    expect(system).toContain('<user_instructions>\nОтвечай коротко и по-деловому\n</user_instructions>');
  });

  it('одно сообщение пользователя: разговор с подписями «Я/Собеседник», прежние ответы, вопрос, длина', () => {
    const b = body({
      history: [utterance(1, 'interviewer', 'Здравствуйте'), utterance(2, 'candidate', 'Добрый день')],
      earlierAnswers: [{ question: 'Кто вы', text: 'Я Анна, тимлид.' }],
    });
    expect(b.messages).toHaveLength(1);
    expect(b.messages[0]!.role).toBe('user');
    const text = userText(b);
    expect(text).toMatch(/<dialogue>\nСобеседник: Здравствуйте\nЯ: Добрый день\n<\/dialogue>/);
    expect(text).toMatch(/<earlier_answers>[\s\S]*Кто вы[\s\S]*Я Анна, тимлид\.[\s\S]*<\/earlier_answers>/);
    expect(text).toMatch(/<question>\nРасскажите о своём опыте\n<\/question>/);
    expect(text).toContain(`<answer_length>\n${INTERVIEW_LENGTH_RULES.normal}\n</answer_length>`);
    for (const old of ['Интервьюер', 'Кандидат', 'Преподаватель', 'Ученик']) expect(text).not.toContain(old);
  });

  it('разговор — последние 12 реплик, прежних ответов — не больше 6', () => {
    const history = Array.from({ length: 20 }, (_, i) => utterance(i, 'interviewer', `реплика ${i}`));
    const earlierAnswers = Array.from({ length: 9 }, (_, i) => ({ question: `вопрос ${i}`, text: `ответ ${i}` }));
    const text = userText(body({ history, earlierAnswers }));
    expect(text).not.toContain('реплика 7\n');
    expect(text).toContain('реплика 8\n');
    expect(text).toContain('реплика 19\n');
    expect(text).not.toContain('ответ 2');
    expect(text).toContain('ответ 3');
    expect(text).toContain('ответ 8');
  });

  it('без снимка — без картинки; снимок, если его дали, идёт картинкой в том же сообщении', () => {
    const plain = body();
    expect(typeof plain.messages[0]!.content).toBe('string');
    expect(JSON.stringify(plain)).not.toContain('image');
    const content = body({ imageJpegBase64: 'IMG' }).messages[0]!.content as { type: string }[];
    expect(content.map((p) => p.type)).toEqual(['image', 'text']);
  });

  it('max_tokens по длине и модели: Haiku без думания, Sonnet с запасом', () => {
    expect(body({ length: 'short' }).max_tokens).toBe(400);
    expect(body({ length: 'normal' }).max_tokens).toBe(800);
    expect(body({ length: 'long' }).max_tokens).toBe(1400);
    expect(body({ length: 'short', model: 'claude-sonnet-5-5' }).max_tokens).toBe(2400);
  });

  it('длина меняет только сообщение пользователя: кэшируемая часть та же', () => {
    const short = body({ length: 'short', notesExcerpt: 'конспект' });
    const long = body({ length: 'long', notesExcerpt: 'конспект' });
    expect(short.system).toEqual(long.system);
    expect(userText(short)).toContain(INTERVIEW_LENGTH_RULES.short);
    expect(userText(long)).toContain(INTERVIEW_LENGTH_RULES.long);
  });

  it('повтор после комментария — напоминание в конце сообщения пользователя, system тот же', () => {
    const plain = body();
    const again = body({ metaRetry: true });
    expect(META_RETRY_NOTE).toMatch(/готовую фразу от первого лица/);
    expect(userText(plain)).not.toContain(META_RETRY_NOTE);
    expect(userText(again).endsWith(META_RETRY_NOTE)).toBe(true);
    expect(userText(again).startsWith(userText(plain))).toBe(true);
    expect(again.system).toEqual(plain.system);
    expect(again.max_tokens).toBe(plain.max_tokens);
  });
});
