import { describe, expect, it } from 'vitest';
import { composeSystemPrompt, DEFAULT_MODEL, DEFAULT_SYSTEM_PROMPT, isKnownModel, maxTokensFor, MODELS } from '../../shared/llm';
import { toAnthropicBody } from './anthropic-provider';
import { buildRequest, type SessionTurn } from './context';

const base = { apiKey: 'k', model: DEFAULT_MODEL, system: DEFAULT_SYSTEM_PROMPT };
const turns = (n: number): SessionTurn[] => Array.from({ length: n }, (_, i) => ({ question: `в${i}`, answer: `о${i}` }));

describe('buildRequest', () => {
  it('max_tokens 800, системный промпт с cache_control, поток включён', () => {
    const body = toAnthropicBody(buildRequest({ ...base, session: [], question: 'q' }));
    expect(body.max_tokens).toBe(800);
    expect(body.stream).toBe(true);
    expect(body.system).toEqual([{ type: 'text', text: DEFAULT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(body.messages).toEqual([{ role: 'user', content: 'q' }]);
  });

  it('длинная сессия: не больше 20 сообщений, последние, начинаются с вопроса, заканчиваются новым вопросом', () => {
    const { messages } = buildRequest({ ...base, session: turns(15), question: 'новый' });
    expect(messages.length).toBeLessThanOrEqual(20);
    expect(messages[0]?.role).toBe('user');
    expect(messages.at(-1)).toEqual({ role: 'user', text: 'новый' });
    expect(messages.at(-2)).toEqual({ role: 'assistant', text: 'о14' });
    // 31 сообщение; 20 с конца начинаются с «о5» (индекс 11) — это ответ, он отбрасывается.
    expect(messages).toHaveLength(19);
    expect(messages[0]?.text).toBe('в6');
  });

  it('ровно 20 при чётной раскладке: уточнение идёт с предыдущими сообщениями', () => {
    const { messages } = buildRequest({ ...base, session: turns(2), question: 'уточни' });
    expect(messages.map((m) => m.text)).toEqual(['в0', 'о0', 'в1', 'о1', 'уточни']);
  });

  it('старый снимок заново не отправляется: в истории только пометка', () => {
    const session: SessionTurn[] = [{ question: 'a', answer: 'b' }, { question: 'c', answer: 'd', withScreen: true }, { question: 'e', answer: 'f' }];
    const body = toAnthropicBody(buildRequest({ ...base, session, question: 'g' }));
    const messages = body.messages as { role: string; content: unknown }[];
    expect(messages.filter((m) => Array.isArray(m.content))).toHaveLength(0);
    expect(messages[2]?.content).toContain('c');
    expect(messages[2]?.content).toContain('снимок');
    expect(messages.at(-1)?.content).toBe('g');
  });

  it('новый снимок идёт в новом вопросе', () => {
    const { messages } = buildRequest({ ...base, session: turns(1), question: 'q', imageJpegBase64: 'NEW' });
    expect(messages[0]?.imageJpegBase64).toBeUndefined();
    expect(messages.at(-1)?.imageJpegBase64).toBe('NEW');
  });

  it('вопрос без ответа в контекст не попадает: две реплики подряд от одного лица не нужны', () => {
    const { messages } = buildRequest({ ...base, session: [{ question: 'x', answer: '  ' }, { question: 'a', answer: 'частичный ' }], question: 'q' });
    expect(messages.map((m) => m.text)).toEqual(['a', 'частичный', 'q']);
  });
});

describe('контекст ответа', () => {
  const replicas = (n: number) => Array.from({ length: n }, (_, i) => ({ speaker: i % 2 ? ('teacher' as const) : ('student' as const), text: `реплика-${i}` }));
  const NOTES = 'РАЗДЕЛ-КОНСПЕКТА';

  it('порядок: промпт, затем конспект с cache_control; реплики и вопрос после точки кэша', () => {
    const body = toAnthropicBody(buildRequest({ ...base, session: turns(1), question: 'вопрос-учителя', notesExcerpt: NOTES, replicas: replicas(2) }));
    const system = body.system as { text: string; cache_control?: unknown }[];
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({ type: 'text', text: DEFAULT_SYSTEM_PROMPT });
    expect(system[1]?.text).toContain(NOTES);
    expect(system[1]?.cache_control).toEqual({ type: 'ephemeral' });
    const stable = JSON.stringify(body.system);
    expect(stable).not.toContain('реплика-');
    expect(stable).not.toContain('вопрос-учителя');
    const last = (body.messages as { content: string }[]).at(-1)?.content ?? '';
    expect(last).toContain('Ученик: реплика-0');
    expect(last).toContain('Преподаватель: реплика-1');
    expect(last.indexOf('реплика-1')).toBeLessThan(last.indexOf('вопрос-учителя'));
  });

  it('новые реплики и вопрос не меняют кэшируемую часть ни на байт', () => {
    const one = toAnthropicBody(buildRequest({ ...base, session: [], question: 'первый', notesExcerpt: NOTES, replicas: replicas(1) }));
    const two = toAnthropicBody(buildRequest({ ...base, session: turns(1), question: 'второй', notesExcerpt: NOTES, replicas: replicas(5) }));
    expect(JSON.stringify(two.system)).toBe(JSON.stringify(one.system));
  });

  it('прошлые реплики не оседают в истории: прошлые сообщения не меняются от запроса к запросу', () => {
    const { messages } = buildRequest({ ...base, session: [{ question: 'старый', answer: 'ответ' }], question: 'новый', replicas: replicas(3) });
    expect(messages[0]?.text).toBe('старый');
    expect(messages[1]?.text).toBe('ответ');
  });

  it('нет конспекта: кэш на промпте; пустой конспект не шлётся', () => {
    const body = toAnthropicBody(buildRequest({ ...base, session: [], question: 'q', notesExcerpt: '  \n ', replicas: [] }));
    expect(body.system).toEqual([{ type: 'text', text: DEFAULT_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
    expect(body.messages).toEqual([{ role: 'user', content: 'q' }]);
  });

  it('снимок: только в текущем сообщении, изображение до текста, конспект приоритетнее', () => {
    const body = toAnthropicBody(buildRequest({ ...base, session: turns(1), question: 'q', notesExcerpt: NOTES, imageJpegBase64: 'NEW' }));
    const messages = body.messages as { content: { type: string; text?: string }[] | string }[];
    expect(messages.filter((m) => Array.isArray(m.content))).toHaveLength(1);
    const content = messages.at(-1)?.content as { type: string; text?: string }[];
    expect(content[0]?.type).toBe('image');
    expect(content[1]?.text).toContain('конспект');
    const withoutNotes = buildRequest({ ...base, session: [], question: 'q', imageJpegBase64: 'NEW' });
    expect(withoutNotes.messages.at(-1)?.text).toBe('q');
  });

  it('длина ответа задаётся профилем', () => {
    expect(buildRequest({ ...base, maxTokens: 1600, session: [], question: 'q' }).maxTokens).toBe(1600);
    expect(buildRequest({ ...base, session: [], question: 'q' }).maxTokens).toBe(800);
  });
});

describe('модели', () => {
  it('по умолчанию самая быстрая из актуальных; список выверен по документации', () => {
    expect(DEFAULT_MODEL).toBe('claude-haiku-5-5');
    expect(MODELS.map((m) => m.id)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(isKnownModel('claude-3-opus')).toBe(false);
  });

  it('профиль: формат дописывается к промпту, длина — в токены; «как в промпте» не меняет текст', () => {
    expect(composeSystemPrompt({ id: 'a', name: 'A', prompt: 'P', length: 'normal', format: 'auto' })).toBe('P');
    const steps = composeSystemPrompt({ id: 'a', name: 'A', prompt: 'P', length: 'normal', format: 'steps' });
    expect(steps.startsWith('P\n')).toBe(true);
    expect(steps).toContain('шаг');
    expect([maxTokensFor('short'), maxTokensFor('normal'), maxTokensFor('long')]).toEqual([400, 800, 1600]);
  });

  it('системный промпт: живая речь вместо обязательных пунктов, честность о неуверенности', () => {
    expect(DEFAULT_SYSTEM_PROMPT).not.toContain('2–4 пунктах');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('как живой человек');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('за 10 секунд');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('ошибки распознавания');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('не уверен');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('не готовая реплика');
  });
});
