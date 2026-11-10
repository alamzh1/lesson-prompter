import { describe, expect, it } from 'vitest';
import { defaultInterviewSettings, INTERVIEW_LENGTH_RULES, INTERVIEW_SYSTEM_PROMPT, type InterviewSettings } from '../../shared/interview';
import type { InterviewUtterance } from '../../shared/ipc';
import { DEFAULT_SYSTEM_PROMPT } from '../../shared/llm';
import { toAnthropicBody } from '../hints/anthropic-provider';
import { SCREEN_ABSENT_NOTE, SCREEN_MISSING_NOTE } from '../hints/context';
import { buildInterviewRequest, META_RETRY_NOTE, type InterviewRequestInput } from './interview-context';

const utterance = (i: number, role: InterviewUtterance['role'], text: string): InterviewUtterance => ({ id: `u${i}`, role, text, startedAt: i, endedAt: i + 1, complete: true, question: false });

function settings(patch: Partial<InterviewSettings> = {}): InterviewSettings {
  const s = defaultInterviewSettings();
  s.candidate.name = 'Анна';
  s.candidate.experience = [{ company: 'DERUFA', role: 'Тимлид', period: '2021–2024', duties: 'вела команду из 6 человек', results: 'сократила релизный цикл вдвое' }];
  return { ...s, ...patch };
}

function input(patch: Partial<InterviewRequestInput> = {}): InterviewRequestInput {
  return { apiKey: 'k', model: 'claude-haiku-5-5', settings: settings(), notesExcerpt: null, history: [], earlierAnswers: [], question: 'Расскажите о своём опыте', length: 'normal', ...patch };
}

type Body = { system: { text: string; cache_control?: unknown }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
const body = (patch: Partial<InterviewRequestInput> = {}) => toAnthropicBody(buildInterviewRequest(input(patch))) as unknown as Body;
const userText = (b: Body): string => {
  const content = b.messages[0]!.content;
  if (typeof content === 'string') return content;
  return (content as { type: string; text?: string }[]).find((p) => p.type === 'text')!.text!;
};

describe('buildInterviewRequest', () => {
  it('system — промпт собеседования, ни слова из промпта урока; второй блок с точкой кэша — профиль', () => {
    const b = body();
    expect(b.system[0]!.text).toBe(INTERVIEW_SYSTEM_PROMPT);
    expect(b.system[0]!.text).not.toContain(DEFAULT_SYSTEM_PROMPT.slice(0, 30));
    expect(b.system[1]!.text).toContain('<candidate_profile>');
    expect(b.system[1]!.text).toContain('DERUFA');
    expect(b.system[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(b.system).toHaveLength(2);
  });

  it('свой промпт заменяет встроенный', () => {
    expect(body({ settings: settings({ systemPrompt: 'Мой промпт' }) }).system[0]!.text).toBe('Мой промпт');
  });

  it('одно сообщение пользователя: история с метками, прежние ответы, вопрос, длина, язык', () => {
    const b = body({
      history: [utterance(1, 'interviewer', 'Здравствуйте'), utterance(2, 'candidate', 'Добрый день')],
      earlierAnswers: [{ question: 'Кто вы', text: 'Я Анна, тимлид.' }],
    });
    expect(b.messages).toHaveLength(1);
    expect(b.messages[0]!.role).toBe('user');
    const text = userText(b);
    expect(text).toMatch(/<interview_history>\nИнтервьюер: Здравствуйте\nКандидат: Добрый день\n<\/interview_history>/);
    expect(text).toMatch(/<earlier_suggestions>[\s\S]*Кто вы[\s\S]*Я Анна, тимлид\.[\s\S]*<\/earlier_suggestions>/);
    expect(text).toMatch(/<latest_question>\nРасскажите о своём опыте\n<\/latest_question>/);
    expect(text).toContain(`<answer_length>\n${INTERVIEW_LENGTH_RULES.normal}\n</answer_length>`);
    expect(text).toContain('<language>ru</language>');
    expect(text).not.toContain('Преподаватель');
    expect(text).not.toContain('Ученик');
  });

  it('вопрос латиницей — ответ по-английски', () => {
    expect(userText(body({ question: 'Tell me about your experience' }))).toContain('<language>en</language>');
  });

  it('история — последние 12 реплик, прежних ответов — не больше 6', () => {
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

  it('без снимка — без картинки и без пометок про экран', () => {
    const b = body();
    expect(typeof b.messages[0]!.content).toBe('string');
    expect(JSON.stringify(b)).not.toContain('image');
    expect(userText(b)).not.toContain(SCREEN_ABSENT_NOTE);
    expect(userText(b)).not.toContain(SCREEN_MISSING_NOTE);
  });

  it('снимок, если его дали, идёт картинкой в том же сообщении', () => {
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
    const short = body({ length: 'short' });
    const long = body({ length: 'long' });
    expect(short.system).toEqual(long.system);
    expect(userText(short)).toContain(INTERVIEW_LENGTH_RULES.short);
    expect(userText(long)).toContain(INTERVIEW_LENGTH_RULES.long);
  });

  // Сценарий брифа 11: противоречие конспекта и профиля.
  it('конспект — ниже профиля и помечен неподтверждённым; в промпте приоритет профиля', () => {
    const b = body({ notesExcerpt: 'Анна руководила командой из 20 человек' });
    const block = b.system[1]!.text;
    expect(block.indexOf('<candidate_profile>')).toBeLessThan(block.indexOf('<lesson_notes_unconfirmed>'));
    expect(block).toContain('команду из 6');
    expect(block).toContain('20 человек');
    expect(b.system[0]!.text).toMatch(/приоритет явно подтверждённым данным/);
  });

  it('«Использовать конспект» выключено — конспекта в запросе нет', () => {
    const b = body({ notesExcerpt: 'секрет конспекта', settings: settings({ useNotes: false }) });
    expect(JSON.stringify(b)).not.toContain('секрет конспекта');
  });

  // Сценарий брифа 10: пустой профиль.
  it('пустой профиль — блок говорит, что подтверждённых данных нет', () => {
    const b = body({ settings: defaultInterviewSettings() });
    expect(b.system[1]!.text).toContain('не заполнен');
  });
  // Уточнение 45 и история 29: повтор после мета-ответа.
  it('повтор после комментария — напоминание в конце сообщения пользователя, system и кэшируемый блок те же', () => {
    const plain = body();
    const again = body({ metaRetry: true });
    expect(META_RETRY_NOTE).toBe('Прошлый ответ был комментарием, а не репликой. Дай только реплику кандидата от первого лица.');
    expect(userText(plain)).not.toContain(META_RETRY_NOTE);
    expect(userText(again).endsWith(META_RETRY_NOTE)).toBe(true);
    expect(userText(again).startsWith(userText(plain))).toBe(true);
    expect(again.system).toEqual(plain.system);
    expect(again.max_tokens).toBe(plain.max_tokens);
  });
});
