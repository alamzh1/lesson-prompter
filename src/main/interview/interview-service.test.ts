import { afterEach, describe, expect, it } from 'vitest';
import { defaultInterviewSettings, INSUFFICIENT_MARKER, SESSION_SYSTEM_PROMPT, type InterviewSettings } from '../../shared/interview';
import type { InterviewChunk, InterviewRole, InterviewState, InterviewUtterance } from '../../shared/ipc';
import type { AnswerSource } from '../../shared/answer-source';
import type { AnswerRouter } from '../answer-router';
import { ScreenError } from '../screen-service';
import { LlmError, type LlmCredential, type LlmProvider, type LlmRequest, type LlmResult } from '../hints/llm-provider';
import { installJournal, type Journal } from '../journal';
import type { CompletedUtterance, DialogueManager } from './dialogue-manager';
import { META_RETRY_NOTE } from './interview-context';
import { createInterviewService, type InterviewDeps } from './interview-service';

interface Call {
  req: LlmRequest;
  cred: LlmCredential;
  signal: AbortSignal;
  emit(text: string): void;
  finish(truncated?: boolean): void;
  /** Модель не приняла картинку. */
  rejectImage(): void;
  fail(error: unknown): void;
}

/** Менеджер диалога под управлением теста: реплики и события задаются руками. */
function fakeDialogue() {
  let history: InterviewUtterance[] = [];
  let pending: InterviewUtterance | null = null;
  const complete = new Set<(c: CompletedUtterance) => void>();
  const change = new Set<() => void>();
  const resets = { count: 0 };
  const dialogue: DialogueManager = {
    onFinal: () => undefined,
    onVoice: () => undefined,
    history: () => history,
    lastQuestion: () => [...history].reverse().find((u) => u.question) ?? null,
    pending: () => pending,
    onComplete: (cb) => {
      complete.add(cb);
      return () => complete.delete(cb);
    },
    onChange: (cb) => {
      change.add(cb);
      return () => change.delete(cb);
    },
    setRole: (id, role) => {
      const u = history.find((h) => h.id === id);
      if (!u) return false;
      history = history.map((h) => (h.id === id ? { ...h, role, question: role === 'interviewer' && h.text.endsWith('?') } : h));
      change.forEach((cb) => cb());
      return true;
    },
    reset: () => {
      resets.count++;
      history = [];
      pending = null;
      change.forEach((cb) => cb());
    },
    dispose: () => undefined,
  };
  let seq = 0;
  /** Законченная реплика: в историю и подписчикам, как делает настоящий менеджер. */
  const say = (text: string, opts: { role?: InterviewRole; question?: boolean; startedAt?: number; endedAt?: number; timings?: CompletedUtterance['timings']; id?: string } = {}): InterviewUtterance => {
    const u: InterviewUtterance = { id: opts.id ?? `u${++seq}`, role: opts.role ?? 'interviewer', text, startedAt: opts.startedAt ?? clock.now, endedAt: opts.endedAt ?? clock.now, complete: true, question: opts.question ?? (opts.role ?? 'interviewer') === 'interviewer' };
    pending = null;
    history = [...history, u];
    const timings = opts.timings ?? { endDetectMs: 900, sttMs: 300, classifyMs: 1 };
    complete.forEach((cb) => cb({ utterance: u, timings }));
    change.forEach((cb) => cb());
    return u;
  };
  const speak = (text = '') => {
    pending = { id: `p${++seq}`, role: 'interviewer', text, startedAt: clock.now, endedAt: null, complete: false, question: false };
    change.forEach((cb) => cb());
  };
  /** Открытая реплика пропала без финала (шум, «угу»): менеджер её выбрасывает. */
  const quiet = () => {
    pending = null;
    change.forEach((cb) => cb());
  };
  return { dialogue, say, speak, quiet, resets };
}

const clock = { now: 1_000_000 };

// Факты о человеке теперь в конспекте: зарплата, переезд, место работы.
const NOTES = 'Анна, тимлид в DERUFA (2021–2024), вела команду из 6 человек. Зарплатные ожидания: от 250 000 рублей. Готова к релокации в Казань.';

function setup(opts: { interview?: Partial<InterviewSettings>; withScreen?: boolean; key?: string | null; source?: AnswerSource; warningSeen?: boolean; model?: string; instructions?: string; notes?: () => string | null; capture?: InterviewDeps['capture'] } = {}) {
  clock.now = 1_000_000;
  const calls: Call[] = [];
  const states: InterviewState[] = [];
  const chunks: InterviewChunk[] = [];
  const clipboard: string[] = [];
  const captures = { count: 0 };
  const interview: InterviewSettings = { ...defaultInterviewSettings(), ...opts.interview };
  const live = { interview, withScreen: opts.withScreen ?? false, model: opts.model ?? 'claude-haiku-5-5', instructions: opts.instructions ?? '', key: opts.key === undefined ? 'key' : opts.key, source: opts.source ?? ('anthropic' as AnswerSource) };
  const usages: string[] = [];
  const authFailures: AnswerSource[] = [];
  const provider: LlmProvider = {
    stream: (req, cred, signal, onText, onUsage) =>
      new Promise<LlmResult>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        onUsage?.({ inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1 });
        calls.push({ req, cred, signal, emit: onText, finish: (truncated = false) => resolve({ truncated }), rejectImage: () => resolve({ truncated: false, imageRejected: true }), fail: reject });
      }),
  };
  // Роутер под управлением теста: ключ есть — учётка api-key; нет — no-key (или signed-out у подписки).
  const router: AnswerRouter = {
    view: () => ({ source: live.source, ready: live.key !== null, model: live.model, modelLabel: live.model }),
    resolve: async () => {
      if (live.key === null) throw new LlmError(live.source === 'chatgpt' ? 'signed-out' : 'no-key');
      return { provider, cred: { kind: live.source === 'chatgpt' ? 'bearer' : 'api-key', value: live.key }, model: live.model, maxTokensAllowed: live.source !== 'chatgpt', source: live.source };
    },
    chatgptView: () => ({ state: 'signed-out' }),
    onAuthFailure: (source) => authFailures.push(source),
    openaiModels: async () => ({ models: [], defaultModel: '' }),
  };
  const fake = fakeDialogue();
  const service = createInterviewService({
    router,
    now: () => clock.now,
    onUsage: (model) => usages.push(model),
    settings: () => ({ interview: live.interview, withScreen: live.withScreen, instructions: live.instructions }),
    notesExcerpt: opts.notes ?? (() => NOTES),
    warningSeen: () => opts.warningSeen ?? true,
    capture:
      opts.capture ??
      (async () => {
        captures.count++;
        return { jpegBase64: 'IMG' };
      }),
    dialogue: fake.dialogue,
    writeClipboard: (text) => clipboard.push(text),
    events: { state: (s) => states.push(s), chunk: (c) => chunks.push(c) },
  });
  return { service, calls, states, chunks, clipboard, captures, live, usages, authFailures, ...fake };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const userText = (req: LlmRequest) => req.messages[0]!.text;
const latest = (req: LlmRequest) => /<question>\n([\s\S]*?)\n<\/question>/.exec(userText(req))?.[1];
const answerId = (r: ReturnType<ReturnType<typeof setup>['service']['generate']>) => ('answerId' in r ? r.answerId : `refused:${r.refused}`);

afterEach(() => installJournal(null));

describe('InterviewService: только по нажатию (R04)', () => {
  it('законченный вопрос собеседника сам запроса не делает — ни сразу, ни потом', async () => {
    const { service, calls, say, speak } = setup();
    speak('Расскажите о своём опыте');
    say('Расскажите о своём опыте работы в команде');
    await settle();
    await settle();
    expect(calls).toHaveLength(0);
    expect(service.state()).toMatchObject({ phase: 'waiting', answer: null });
  });
});

describe('InterviewService: ручная генерация', () => {
  it('вопрос собеседника: последний его вопрос, ответ потоком, фаза «Готово», конспект и встроенный промпт в запросе', async () => {
    const { service, calls, chunks, say } = setup();
    say('Расскажите о своём профессиональном опыте');
    const result = service.generate({});
    expect('answerId' in result).toBe(true);
    expect(service.state().phase).toBe('generating');
    await settle();
    expect(calls).toHaveLength(1);
    expect(latest(calls[0]!.req)).toBe('Расскажите о своём профессиональном опыте');
    expect(calls[0]!.req.notes).toBe(`<notes>\n${NOTES}\n</notes>`);
    expect(calls[0]!.req.system).toBe(SESSION_SYSTEM_PROMPT);
    calls[0]!.emit('Я три года ');
    calls[0]!.emit('вела команду в DERUFA.');
    calls[0]!.finish();
    await settle();
    expect(chunks.map((c) => c.text)).toEqual(['Я три года ', 'вела команду в DERUFA.']);
    const state = service.state();
    expect(state.phase).toBe('ready');
    expect(state.answer).toMatchObject({ text: 'Я три года вела команду в DERUFA.', status: 'done', origin: 'manual', length: 'normal', question: 'Расскажите о своём профессиональном опыте', withScreen: false, startedAt: 1_000_000 });
  });

  it('«Как отвечать» — блоком после встроенного промпта', async () => {
    const { service, calls } = setup({ instructions: 'Отвечай по-деловому' });
    service.generate({ question: 'Кто вы?' });
    await settle();
    expect(calls[0]!.req.system).toBe(`${SESSION_SYSTEM_PROMPT}\n\n<user_instructions>\nОтвечай по-деловому\n</user_instructions>`);
  });

  it('разговор в запросе подписан «Я/Собеседник»', async () => {
    const { service, calls, say } = setup();
    say('Здравствуйте', { question: false });
    say('Добрый день', { role: 'candidate', question: false });
    say('Расскажите о себе');
    service.generate({});
    await settle();
    expect(userText(calls[0]!.req)).toMatch(/<dialogue>\nСобеседник: Здравствуйте\nЯ: Добрый день\n<\/dialogue>/);
    expect(latest(calls[0]!.req)).toBe('Расскажите о себе');
  });

  it('текст из поля важнее последнего вопроса; тайминги менеджера у такого ответа пустые', async () => {
    const { service, calls, say } = setup();
    say('Расскажите о себе');
    service.generate({ question: '  Как вы управляете командой?  ' });
    await settle();
    // Сценарий брифа 3.
    expect(latest(calls[0]!.req)).toBe('Как вы управляете командой?');
    clock.now += 400;
    calls[0]!.emit('Я');
    clock.now += 600;
    calls[0]!.finish();
    await settle();
    expect(service.state().answer!.questionId).toBeNull();
    expect(service.state().answer!.timings).toEqual({ endDetectMs: null, sttMs: null, classifyMs: null, firstTokenMs: 400, totalMs: 1000 });
  });

  it('ответ на реплику из истории берёт её тайминги от менеджера', async () => {
    const { service, calls, say } = setup();
    const u = say('Почему вы ушли из прошлой компании?', { timings: { endDetectMs: 910, sttMs: 250, classifyMs: 0.4 } });
    service.generate({});
    await settle();
    calls[0]!.emit('Потому что');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ questionId: u.id, timings: { endDetectMs: 910, sttMs: 250, classifyMs: 0.4 } });
  });

  it('отказы: пустая лента и пустое поле, нет ключа, не закрыто предупреждение', () => {
    expect(setup().service.generate({})).toEqual({ refused: 'no-question' });
    // Реплики только свои: собеседнику ещё нечего отвечать.
    const own = setup();
    own.say('Я готов начать', { role: 'candidate', question: false });
    expect(own.service.generate({})).toEqual({ refused: 'no-question' });
    const noKey = setup({ key: null });
    noKey.say('Расскажите о себе');
    expect(noKey.service.generate({})).toEqual({ refused: 'no-key' });
    const signedOut = setup({ key: null, source: 'chatgpt' });
    expect(signedOut.service.generate({ question: 'Кто вы?' })).toEqual({ refused: 'signed-out' });
    expect(signedOut.calls).toHaveLength(0);
    expect(setup({ warningSeen: false }).service.generate({ question: 'Кто вы?' })).toEqual({ refused: 'welcome' });
  });

  it('вопроса не было — ответ на последнюю законченную реплику собеседника', async () => {
    const { service, calls, say } = setup();
    say('Мы делаем платёжный сервис', { question: false });
    say('У нас какие-то сервисы на go', { id: 'n2', question: false });
    service.generate({});
    await settle();
    expect(latest(calls[0]!.req)).toBe('У нас какие-то сервисы на go');
    expect(service.state().answer?.questionId).toBe('n2');
  });

  it('повторное нажатие на тот же вопрос — новый запрос', async () => {
    const { service, calls, say } = setup();
    say('Расскажите о себе');
    service.generate({});
    await settle();
    calls[0]!.emit('Я');
    calls[0]!.finish();
    await settle();
    service.generate({});
    await settle();
    expect(calls).toHaveLength(2);
  });
});

describe('InterviewService: снимок', () => {
  // Сценарий брифа 14.
  it('по умолчанию снимка нет: захват не зовётся, картинки в запросе нет', async () => {
    const { service, calls, captures } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    expect(captures.count).toBe(0);
    expect(calls[0]!.req.messages[0]!.imageJpegBase64).toBeUndefined();
  });

  it('включён «Снимок к ответу» — ручной запрос со снимком', async () => {
    const { service, calls, captures } = setup({ withScreen: true });
    service.generate({ question: 'Что на слайде?' });
    await settle();
    await settle();
    expect(captures.count).toBe(1);
    expect(calls[0]!.req.messages[0]!.imageJpegBase64).toBe('IMG');
    calls[0]!.emit('Тут');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer!.withScreen).toBe(true);
  });

  it('сбой снимка — ответ без снимка, withScreen ложь, причина в ответе и журнале', async () => {
    const lines: string[] = [];
    installJournal({ log: (level, module, code) => lines.push(`${level} ${module} ${code}`), flush: async () => undefined, flushSync: () => undefined, read: async () => '', pending: () => 0, dir: '' });
    const { service, calls } = setup({ withScreen: true, capture: () => Promise.reject(new ScreenError('no-screen-permission')) });
    service.generate({ question: 'Что на слайде?' });
    await settle();
    await settle();
    expect(calls[0]!.req.messages[0]!.imageJpegBase64).toBeUndefined();
    calls[0]!.emit('Тут');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ withScreen: false, screenSkipped: 'no-screen-permission' });
    expect(lines).toContain('warn screen no-screen-permission');
  });

  it('незнакомый сбой захвата — screen-failed', async () => {
    const { service, calls } = setup({ withScreen: true, capture: () => Promise.reject(new Error('что-то')) });
    service.generate({ question: 'Что на слайде?' });
    await settle();
    await settle();
    calls[0]!.finish();
    await settle();
    expect(service.state().answer!.screenSkipped).toBe('screen-failed');
  });

  it('модель не приняла картинку — повтор без неё, пометка image-rejected', async () => {
    const lines: string[] = [];
    installJournal({ log: (level, module, code) => lines.push(`${level} ${module} ${code}`), flush: async () => undefined, flushSync: () => undefined, read: async () => '', pending: () => 0, dir: '' });
    const { service, calls } = setup({ withScreen: true });
    service.generate({ question: 'Что на слайде?' });
    await settle();
    await settle();
    expect(calls[0]!.req.messages[0]!.imageJpegBase64).toBe('IMG');
    calls[0]!.rejectImage();
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.messages[0]!.imageJpegBase64).toBeUndefined();
    calls[1]!.emit('Без картинки');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ text: 'Без картинки', status: 'done', withScreen: false, screenSkipped: 'image-rejected' });
    expect(lines).toContain('warn screen image-rejected');
  });
});

describe('InterviewService: источник ответа', () => {
  it('учётка и модель — от роутера; стоимость считается по модели', async () => {
    const { service, calls, usages } = setup({ source: 'openai', model: 'gpt-4o' });
    service.generate({ question: 'Кто вы?' });
    await settle();
    expect(calls[0]!.cred).toEqual({ kind: 'api-key', value: 'key' });
    expect(calls[0]!.req.model).toBe('gpt-4o');
    expect(usages).toEqual(['gpt-4o']);
  });

  it('подписка: стоимость не считается; signed-out от API сообщает роутеру', async () => {
    const { service, calls, usages, authFailures } = setup({ source: 'chatgpt', model: 'gpt-6.1-sol' });
    service.generate({ question: 'Кто вы?' });
    await settle();
    expect(calls[0]!.cred.kind).toBe('bearer');
    expect(usages).toEqual([]);
    calls[0]!.fail(new LlmError('signed-out'));
    await settle();
    expect(service.state().answer).toMatchObject({ status: 'error', error: 'signed-out' });
    expect(authFailures).toEqual(['chatgpt']);
  });
});

describe('InterviewService: ручной ответ на новую реплику', () => {
  it('пустое поле и открытая реплика собеседника с текстом — ответ на неё, а не на прошлый вопрос', async () => {
    const { calls, say, speak, service } = setup();
    say('Расскажите о своём опыте');
    speak('а теперь про зарплату');
    expect(answerId(service.generate({}))).toMatch(/^a/);
    await settle();
    expect(latest(calls[0]!.req)).toBe('а теперь про зарплату');
  });

  it('пустое поле и законченная реплика собеседника новее последнего вопроса — ответ на неё', async () => {
    const { calls, say, service } = setup();
    say('Расскажите о своём опыте');
    say('Это понятно', { role: 'candidate', question: false });
    say('а теперь про зарплату', { id: 'n1', question: false });
    service.generate({});
    await settle();
    expect(latest(calls[0]!.req)).toBe('а теперь про зарплату');
    expect(service.state().answer?.questionId).toBe('n1');
  });

  it('открытая реплика без текста ручной ответ не перехватывает — ответ на последний вопрос', async () => {
    const { calls, say, speak, service } = setup();
    say('Расскажите о своём опыте');
    speak();
    service.generate({});
    await settle();
    expect(latest(calls[0]!.req)).toBe('Расскажите о своём опыте');
  });
});

describe('InterviewService: отмена и варианты', () => {
  // Сценарий брифа 13.
  it('новая генерация отменяет идущую; куски отменённой в ответ не попадают', async () => {
    const { service, calls, chunks } = setup();
    const first = answerId(service.generate({ question: 'Расскажите о себе' }));
    await settle();
    calls[0]!.emit('Первый ');
    const second = answerId(service.generate({ question: 'Почему мы?' }));
    await settle();
    expect(calls[0]!.signal.aborted).toBe(true);
    calls[0]!.emit('поздний кусок');
    calls[1]!.emit('Второй');
    calls[1]!.finish();
    await settle();
    expect(second).not.toBe(first);
    expect(chunks.filter((c) => c.answerId === first).map((c) => c.text)).toEqual(['Первый ']);
    expect(service.state().answer).toMatchObject({ answerId: second, text: 'Второй', status: 'done' });
  });

  it('cancel — ответ отменён, фаза уходит из «Пишу ответ»', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    service.cancel();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(service.state().answer!.status).toBe('cancelled');
    expect(service.state().phase).not.toBe('generating');
  });

  // Сценарий брифа 12.
  it('«Короче» и «Подробнее» — тот же вопрос и та же история, соседняя длина; на краю отказ', async () => {
    const { service, calls, say } = setup();
    say('Расскажите о своём опыте');
    service.generate({});
    await settle();
    calls[0]!.emit('Ответ');
    calls[0]!.finish();
    await settle();
    // Новая реплика после ответа не должна менять историю варианта.
    say('кхм', { role: 'candidate', question: false });
    service.generate({ variant: 'shorter' });
    await settle();
    expect(latest(calls[1]!.req)).toBe('Расскажите о своём опыте');
    expect(calls[1]!.req.maxTokens).toBe(400);
    expect(calls[0]!.req.maxTokens).toBe(800);
    const historyOf = (req: LlmRequest) => /<dialogue>[\s\S]*?<\/dialogue>/.exec(userText(req))![0];
    expect(historyOf(calls[1]!.req)).toBe(historyOf(calls[0]!.req));
    calls[1]!.emit('Коротко');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ origin: 'shorter', length: 'short' });
    expect(service.generate({ variant: 'shorter' })).toEqual({ refused: 'edge' });
    service.generate({ variant: 'longer' });
    await settle();
    expect(calls[2]!.req.maxTokens).toBe(800);
    calls[2]!.emit('Обычно');
    calls[2]!.finish();
    await settle();
    service.generate({ variant: 'longer' });
    await settle();
    expect(calls[3]!.req.maxTokens).toBe(1400);
    calls[3]!.emit('Подробно');
    calls[3]!.finish();
    await settle();
    expect(service.generate({ variant: 'longer' })).toEqual({ refused: 'edge' });
    service.generate({ variant: 'retry' });
    await settle();
    expect(calls[4]!.req.maxTokens).toBe(1400);
    expect(service.state().answer).toMatchObject({ origin: 'retry', length: 'long' });
  });

  it('вариант без прежнего ответа — нет вопроса', () => {
    expect(setup().service.generate({ variant: 'retry' })).toEqual({ refused: 'no-question' });
  });
});

describe('InterviewService: проверка ответа', () => {
  it('упёрся в max_tokens — один повтор с удвоенным лимитом, показан итог', async () => {
    const { service, calls, states } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('Обрез');
    calls[0]!.finish(true);
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.req.maxTokens).toBe(calls[0]!.req.maxTokens * 2);
    expect(states.at(-1)!.answer!.text).toBe('');
    calls[1]!.emit('Полный ответ.');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ text: 'Полный ответ.', truncated: false, status: 'done' });
  });

  it('и повтор обрезан — показ с пометкой', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('Обрез');
    calls[0]!.finish(true);
    await settle();
    calls[1]!.emit('Снова обрез');
    calls[1]!.finish(true);
    await settle();
    expect(calls).toHaveLength(2);
    expect(service.state().answer).toMatchObject({ text: 'Снова обрез', truncated: true, status: 'done' });
  });

  // Сценарий брифа 10.
  it('маркер нехватки без реплики — фаза «Недостаточно данных», текст пустой', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Какой у вас опыт с Kubernetes?' });
    await settle();
    calls[0]!.emit(INSUFFICIENT_MARKER);
    calls[0]!.finish();
    await settle();
    expect(service.state().phase).toBe('insufficient');
    expect(service.state().answer).toMatchObject({ insufficient: true, text: '', status: 'done' });
  });

  it('маркер с осторожной репликой — маркер вырезан', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Какой у вас опыт с Kubernetes?' });
    await settle();
    calls[0]!.emit(`${INSUFFICIENT_MARKER} С этим я работала меньше, чем хотелось бы.`);
    calls[0]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ insufficient: true, text: 'С этим я работала меньше, чем хотелось бы.' });
  });

  // История 29, уточнение 45: комментарий вместо реплики — один повтор с напоминанием.
  it('мета-ответ — один повтор под новым id с напоминанием; system и кэшируемый блок те же; показан итог', async () => {
    const { service, calls, states } = setup();
    const first = answerId(service.generate({ question: 'Расскажите о себе' }));
    await settle();
    calls[0]!.emit('На экране открыт ChatGPT.');
    calls[0]!.finish();
    await settle();
    expect(calls).toHaveLength(2);
    expect(userText(calls[0]!.req)).not.toContain(META_RETRY_NOTE);
    expect(userText(calls[1]!.req).endsWith(META_RETRY_NOTE)).toBe(true);
    expect(calls[1]!.req.system).toBe(calls[0]!.req.system);
    expect(calls[1]!.req.notes).toBe(calls[0]!.req.notes);
    expect(calls[1]!.req.maxTokens).toBe(calls[0]!.req.maxTokens);
    const retry = states.at(-1)!.answer!;
    expect(retry.answerId).not.toBe(first);
    expect(retry).toMatchObject({ text: '', status: 'streaming', meta: false });
    expect(service.state().phase).toBe('generating');
    calls[1]!.emit('Я Анна, тимлид.');
    calls[1]!.finish();
    await settle();
    expect(calls).toHaveLength(2);
    expect(service.state().answer).toMatchObject({ answerId: retry.answerId, text: 'Я Анна, тимлид.', meta: false, status: 'done' });
    expect(service.state().phase).toBe('ready');
  });

  it('и повтор — комментарий: третьего запроса нет, ответ помечен, скопировать нечего, в прежние ответы не идёт', async () => {
    const { service, calls, clipboard } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('На экране открыт ChatGPT.');
    calls[0]!.finish();
    await settle();
    calls[1]!.emit('Подготовка к ответу: кандидату стоит рассказать о себе.');
    calls[1]!.finish();
    await settle();
    expect(calls).toHaveLength(2);
    expect(service.state().answer).toMatchObject({ meta: true, status: 'done', text: 'Подготовка к ответу: кандидату стоит рассказать о себе.' });
    expect(service.copy()).toBe(false);
    expect(clipboard).toEqual([]);
    service.generate({ question: 'Сколько лет опыта?' });
    await settle();
    expect(userText(calls[2]!.req)).not.toContain('Подготовка к ответу');
    expect(userText(calls[2]!.req)).not.toContain(META_RETRY_NOTE);
  });

  it('мета-ответ с маркером нехватки — без повтора', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Какой у вас опыт с Kubernetes?' });
    await settle();
    calls[0]!.emit(`${INSUFFICIENT_MARKER} Кандидату стоит честно сказать, что опыта мало.`);
    calls[0]!.finish();
    await settle();
    expect(calls).toHaveLength(1);
    expect(service.state().answer).toMatchObject({ insufficient: true, meta: true, status: 'done' });
  });

  it('ошибка при повторе — обычная фаза «Ошибка»', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('На экране открыт ChatGPT.');
    calls[0]!.finish();
    await settle();
    calls[1]!.fail(new LlmError('network'));
    await settle();
    expect(calls).toHaveLength(2);
    expect(service.state().phase).toBe('error');
    expect(service.state().answer).toMatchObject({ status: 'error', error: 'network' });
  });

  it('числа не из конспекта и разговора помечены, из конспекта — нет', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Какие у вас зарплатные ожидания и готовы ли к переезду?' });
    await settle();
    expect(calls[0]!.req.notes).toContain('от 250 000 рублей');
    expect(calls[0]!.req.notes).toContain('Готова к релокации в Казань');
    calls[0]!.emit('Рассчитываю от 250 000 рублей, на прошлом месте рост был 40%. Переезд в Казань подходит.');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer!.unsupportedNumbers).toEqual(['40%']);
  });

  it('пустой ответ без маркера — ошибка empty-response', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ status: 'error', error: 'empty-response' });
  });
});

describe('InterviewService: прочее', () => {
  it('скопировать — только фраза, без опор; без ответа — false', async () => {
    const { service, calls, clipboard } = setup();
    expect(service.copy()).toBe(false);
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('«Я Анна.»');
    calls[0]!.finish();
    await settle();
    expect(service.copy()).toBe(true);
    service.generate({ question: 'Чем занимались?' });
    await settle();
    calls[1]!.emit('Я вела команду платформы.\n\nОпоры:\n- 6 человек\n- DERUFA');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer!.text).toBe('Я вела команду платформы.\n\nОпоры:\n- 6 человек\n- DERUFA');
    expect(service.copy()).toBe(true);
    expect(clipboard).toEqual(['Я Анна.', 'Я вела команду платформы.']);
  });

  it('прежние ответы уходят в следующий запрос — фразой, без опор', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Кто вы по профессии?' });
    await settle();
    calls[0]!.emit('Я тимлид.\n\nОпоры:\n- опора-секрет');
    calls[0]!.finish();
    await settle();
    service.generate({ question: 'Сколько лет опыта?' });
    await settle();
    expect(userText(calls[1]!.req)).toMatch(/<earlier_answers>[\s\S]*Кто вы по профессии\?[\s\S]*Я тимлид\.[\s\S]*<\/earlier_answers>/);
    expect(userText(calls[1]!.req)).not.toContain('опора-секрет');
  });

  it('конспект не собрался — ошибка context-failed, запроса нет', async () => {
    const { service, calls } = setup({
      notes: () => {
        throw new Error('сбой');
      },
    });
    service.generate({ question: 'Кто вы?' });
    await settle();
    expect(calls).toHaveLength(0);
    expect(service.state().answer).toMatchObject({ status: 'error', error: 'context-failed' });
  });

  it('reset — отменяет запрос, стирает ответ и диалог', async () => {
    const { service, calls, resets, say } = setup();
    say('Расскажите о себе');
    service.generate({});
    await settle();
    service.reset();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(resets.count).toBe(1);
    expect(service.state()).toMatchObject({ phase: 'waiting', answer: null, history: [] });
  });

  it('журнал: только коды, ни слова из вопроса, ответа и конспекта', async () => {
    const lines: string[] = [];
    const sink: Journal = { log: (level, module, code, message) => lines.push([level, module, code, message ?? ''].join(' ')), flush: async () => undefined, flushSync: () => undefined, read: async () => '', pending: () => 0, dir: '' };
    installJournal(sink);
    const { service, calls } = setup();
    service.generate({ question: 'Секретный вопрос про DERUFA' });
    await settle();
    calls[0]!.emit('Секретный ответ');
    calls[0]!.fail(new LlmError('network'));
    await settle();
    await settle();
    expect(lines).toEqual(['warn interview network ']);
    expect(lines.join('\n')).not.toMatch(/Секрет|DERUFA|Анна/);
  });
});
