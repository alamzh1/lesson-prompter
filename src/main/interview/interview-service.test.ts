import { afterEach, describe, expect, it } from 'vitest';
import { AUTO_ANSWER_SESSION_LIMIT, defaultInterviewSettings, INSUFFICIENT_MARKER, type AppMode, type InterviewSettings } from '../../shared/interview';
import type { InterviewChunk, InterviewRole, InterviewState, InterviewUtterance } from '../../shared/ipc';
import { LlmError, type LlmProvider, type LlmRequest } from '../hints/llm-provider';
import { installJournal, type Journal } from '../journal';
import type { CompletedUtterance, DialogueManager } from './dialogue-manager';
import { META_RETRY_NOTE } from './interview-context';
import { createInterviewService, type InterviewDeps } from './interview-service';

interface Call {
  req: LlmRequest;
  signal: AbortSignal;
  emit(text: string): void;
  finish(truncated?: boolean): void;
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

function setup(opts: { mode?: AppMode; interview?: Partial<InterviewSettings>; key?: string | null; warningSeen?: boolean; listening?: boolean; model?: string; capture?: InterviewDeps['capture'] } = {}) {
  clock.now = 1_000_000;
  const calls: Call[] = [];
  const states: InterviewState[] = [];
  const chunks: InterviewChunk[] = [];
  const clipboard: string[] = [];
  const captures = { count: 0 };
  const interview: InterviewSettings = { ...defaultInterviewSettings(), ...opts.interview };
  interview.candidate = {
    ...interview.candidate,
    name: 'Анна',
    salary: 'от 250 000 рублей',
    relocation: 'готова к релокации в Казань',
    experience: [{ company: 'DERUFA', role: 'Тимлид', period: '2021–2024', duties: 'вела команду из 6 человек', results: 'сократила релизный цикл вдвое' }],
  };
  const live = { mode: opts.mode ?? 'interview', interview, model: opts.model ?? 'claude-haiku-5-5', listening: opts.listening ?? true, key: opts.key === undefined ? 'key' : opts.key };
  const provider: LlmProvider = {
    stream: (req, signal, onText) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        calls.push({ req, signal, emit: onText, finish: (truncated = false) => resolve({ truncated }), fail: reject });
      }),
  };
  const fake = fakeDialogue();
  const service = createInterviewService({
    provider,
    getApiKey: () => live.key,
    now: () => clock.now,
    settings: () => ({ mode: live.mode, interview: live.interview, model: live.model }),
    notesExcerpt: () => 'Конспект: Анна руководила командой из 20 человек',
    warningSeen: () => opts.warningSeen ?? true,
    capture:
      opts.capture ??
      (async () => {
        captures.count++;
        return { jpegBase64: 'IMG' };
      }),
    listening: () => live.listening,
    dialogue: fake.dialogue,
    writeClipboard: (text) => clipboard.push(text),
    events: { state: (s) => states.push(s), chunk: (c) => chunks.push(c) },
  });
  return { service, calls, states, chunks, clipboard, captures, live, ...fake };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const userText = (req: LlmRequest) => req.messages[0]!.text;
const latest = (req: LlmRequest) => /<latest_question>\n([\s\S]*?)\n<\/latest_question>/.exec(userText(req))?.[1];
const answerId = (r: ReturnType<ReturnType<typeof setup>['service']['generate']>) => ('answerId' in r ? r.answerId : `refused:${r.refused}`);

afterEach(() => installJournal(null));

describe('InterviewService: ручная генерация', () => {
  // Сценарий брифа 1.
  it('вопрос HR об опыте: последний вопрос интервьюера, ответ потоком, фаза «Готово»', async () => {
    const { service, calls, chunks, say } = setup();
    say('Расскажите о своём профессиональном опыте');
    const result = service.generate({});
    expect('answerId' in result).toBe(true);
    expect(service.state().phase).toBe('generating');
    await settle();
    expect(calls).toHaveLength(1);
    expect(latest(calls[0]!.req)).toBe('Расскажите о своём профессиональном опыте');
    expect(calls[0]!.req.notes).toContain('DERUFA');
    calls[0]!.emit('Я три года ');
    calls[0]!.emit('вела команду в DERUFA.');
    calls[0]!.finish();
    await settle();
    expect(chunks.map((c) => c.text)).toEqual(['Я три года ', 'вела команду в DERUFA.']);
    const state = service.state();
    expect(state.phase).toBe('ready');
    expect(state.answer).toMatchObject({ text: 'Я три года вела команду в DERUFA.', status: 'done', origin: 'manual', length: 'normal', question: 'Расскажите о своём профессиональном опыте', withScreen: false });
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

  it('отказы: нет вопроса, нет ключа, не закрыто предупреждение, режим урока', () => {
    expect(setup().service.generate({})).toEqual({ refused: 'no-question' });
    const noKey = setup({ key: null });
    noKey.say('Расскажите о себе');
    expect(noKey.service.generate({})).toEqual({ refused: 'no-key' });
    expect(setup({ warningSeen: false }).service.generate({ question: 'Кто вы?' })).toEqual({ refused: 'welcome' });
    // Сценарий брифа 15: в режиме урока сервис собеседования не отвечает.
    expect(setup({ mode: 'lesson' }).service.generate({ question: 'Кто вы?' })).toEqual({ refused: 'mode' });
  });

  it('работает без прослушивания и без сеанса', async () => {
    const { service, calls } = setup({ listening: false });
    service.generate({ question: 'Кто вы?' });
    await settle();
    expect(calls).toHaveLength(1);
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
    const { service, calls, captures } = setup({ interview: { withScreen: true } });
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

  it('сбой снимка — ответ без снимка, withScreen ложь', async () => {
    const { service, calls } = setup({ interview: { withScreen: true }, capture: () => Promise.reject(new Error('нет разрешения')) });
    service.generate({ question: 'Что на слайде?' });
    await settle();
    await settle();
    expect(calls[0]!.req.messages[0]!.imageJpegBase64).toBeUndefined();
    calls[0]!.emit('Тут');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer!.withScreen).toBe(false);
  });

  it('автоответ — без снимка даже при включённом переключателе', async () => {
    const { service, calls, captures, say } = setup({ interview: { withScreen: true, autoAnswer: true } });
    say('Расскажите о своём опыте работы');
    await settle();
    expect(calls).toHaveLength(1);
    expect(captures.count).toBe(0);
    expect(service.state().answer!.origin).toBe('auto');
  });
});

describe('InterviewService: автоответ', () => {
  // Сценарии брифа 6 (вопрос без знаков, с ошибками распознавания) и 19.
  it('законченный вопрос интервьюера — запрос сам', async () => {
    const { calls, say } = setup({ interview: { autoAnswer: true } });
    say('расскажите про работу в деруфе');
    await settle();
    expect(calls).toHaveLength(1);
    expect(latest(calls[0]!.req)).toBe('расскажите про работу в деруфе');
  });

  it('не срабатывает: выключено, режим урока, нет прослушивания, не вопрос, реплика кандидата, мало слов, старое', async () => {
    const cases: { name: string; run: (s: ReturnType<typeof setup>) => void; opts?: Parameters<typeof setup>[0] }[] = [
      { name: 'выключено', run: (s) => s.say('Расскажите о своём опыте'), opts: { interview: { autoAnswer: false } } },
      { name: 'урок', run: (s) => s.say('Расскажите о своём опыте'), opts: { mode: 'lesson', interview: { autoAnswer: true } } },
      { name: 'не слушаем', run: (s) => s.say('Расскажите о своём опыте'), opts: { listening: false, interview: { autoAnswer: true } } },
      // Сценарий брифа 7: неполный вопрос менеджер закрывает с question: false.
      { name: 'неполный', run: (s) => s.say('Расскажите как вы', { question: false }), opts: { interview: { autoAnswer: true } } },
      { name: 'кандидат', run: (s) => s.say('Расскажите о своём опыте', { role: 'candidate', question: false }), opts: { interview: { autoAnswer: true } } },
      { name: 'два слова', run: (s) => s.say('Почему DERUFA?'), opts: { interview: { autoAnswer: true } } },
      { name: 'старое', run: (s) => s.say('Расскажите о своём опыте', { startedAt: clock.now - 70_000, endedAt: clock.now - 61_000 }), opts: { interview: { autoAnswer: true } } },
    ];
    for (const c of cases) {
      const s = setup(c.opts);
      c.run(s);
      await settle();
      expect(s.calls, c.name).toHaveLength(0);
    }
  });

  it('один вопрос — одна автогенерация: тот же id и тот же текст не повторяются', async () => {
    const { calls, say } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте', { id: 'q1' });
    await settle();
    calls[0]!.emit('Я');
    calls[0]!.finish();
    await settle();
    say('Расскажите о своём опыте', { id: 'q1' });
    say('расскажите, о своём опыте!', { id: 'q2' });
    await settle();
    expect(calls).toHaveLength(1);
  });

  it(`не больше ${AUTO_ANSWER_SESSION_LIMIT} за сеанс, дальше autoLimitReached; reset снимает предел`, async () => {
    const { service, calls, say } = setup({ interview: { autoAnswer: true } });
    for (let i = 0; i < AUTO_ANSWER_SESSION_LIMIT + 2; i++) {
      say(`Расскажите о проекте номер ${i}`);
      await settle();
      calls.at(-1)!.emit('Ответ');
      calls.at(-1)!.finish();
      await settle();
    }
    expect(calls).toHaveLength(AUTO_ANSWER_SESSION_LIMIT);
    expect(service.state().autoLimitReached).toBe(true);
    service.reset();
    expect(service.state().autoLimitReached).toBe(false);
  });

  it('ошибка автоответа — фаза «Ошибка», повтора по кругу нет', async () => {
    const { service, calls, say } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте');
    await settle();
    calls[0]!.fail(new LlmError('overloaded'));
    await settle();
    await settle();
    expect(service.state().phase).toBe('error');
    expect(service.state().answer).toMatchObject({ status: 'error', error: 'overloaded' });
    expect(calls).toHaveLength(1);
  });

  it('нет ключа — автоответ показывает ошибку, а не молчит', async () => {
    const { service, calls, say } = setup({ key: null, interview: { autoAnswer: true } });
    say('Расскажите о своём опыте');
    await settle();
    expect(calls).toHaveLength(0);
    expect(service.state()).toMatchObject({ phase: 'error', answer: { status: 'error', error: 'no-key' } });
  });

  // Сценарий брифа 8.
  it('несколько вопросов подряд: ответ на последний, прежний автозапрос отменён', async () => {
    const { service, calls, chunks, say } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте');
    await settle();
    calls[0]!.emit('Старое ');
    say('А почему вы ушли из DERUFA?');
    await settle();
    expect(calls[0]!.signal.aborted).toBe(true);
    calls[0]!.emit('позднее');
    calls[1]!.emit('Я ушла из DERUFA ради роста.');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ question: 'А почему вы ушли из DERUFA?', text: 'Я ушла из DERUFA ради роста.' });
    expect(chunks.map((c) => c.text)).not.toContain('позднее');
  });

  // Сценарий брифа 9: интервьюер продолжил говорить во время автоответа.
  it('продолжение речи интервьюера отменяет автоответ; ручной ответ оно не трогает', async () => {
    const auto = setup({ interview: { autoAnswer: true } });
    auto.say('Расскажите о своём опыте');
    await settle();
    auto.speak('и ещё');
    expect(auto.calls[0]!.signal.aborted).toBe(true);
    expect(auto.service.state().phase).toBe('listening');

    const manual = setup();
    manual.service.generate({ question: 'Расскажите о себе' });
    await settle();
    manual.speak('и ещё');
    expect(manual.calls[0]!.signal.aborted).toBe(false);
  });
});

describe('InterviewService: продолжение и шум во время автоответа', () => {
  it('речь интервьюера без финала (шум, «угу») автоответ не отменяет, ответ остаётся', async () => {
    const { service, calls, say, speak, quiet } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте');
    await settle();
    speak();
    expect(calls[0]!.signal.aborted).toBe(false);
    quiet();
    calls[0]!.emit('Я три года вела команду.');
    calls[0]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ status: 'done', text: 'Я три года вела команду.', question: 'Расскажите о своём опыте' });
    expect(calls).toHaveLength(1);
  });

  it('продолжение с текстом отменяет автоответ; после его конца — новый запрос на «вопрос + продолжение»', async () => {
    const { service, calls, say, speak } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте', { id: 'q1' });
    await settle();
    speak('ну кратко');
    expect(calls[0]!.signal.aborted).toBe(true);
    say('ну кратко про последний опыт', { id: 'c1', question: false });
    await settle();
    expect(calls).toHaveLength(2);
    expect(latest(calls[1]!.req)).toBe('Расскажите о своём опыте ну кратко про последний опыт');
    expect(service.state().answer).toMatchObject({ origin: 'auto', questionId: 'c1' });
    // Обе части — в вопросе, а не в истории.
    expect(userText(calls[1]!.req)).not.toContain('Интервьюер: Расскажите о своём опыте');
  });

  it('продолжение — новый законченный вопрос: ответ только на него', async () => {
    const { calls, say, speak } = setup({ interview: { autoAnswer: true } });
    say('Расскажите о своём опыте');
    await settle();
    speak('А почему');
    say('А почему вы ушли из DERUFA?');
    await settle();
    expect(calls).toHaveLength(2);
    expect(latest(calls[1]!.req)).toBe('А почему вы ушли из DERUFA?');
  });

  it('возраст автоответа — от конца реплики: речь HR длиннее минуты ответ получает', async () => {
    const { calls, say } = setup({ interview: { autoAnswer: true } });
    say('Расскажите подробно о своём опыте в DERUFA', { startedAt: clock.now - 90_000, endedAt: clock.now });
    await settle();
    expect(calls).toHaveLength(1);
  });
});

describe('InterviewService: ручной ответ на новую реплику', () => {
  it('пустое поле и открытая реплика интервьюера с текстом — ответ на неё, а не на прошлый вопрос', async () => {
    const { calls, say, speak, service } = setup();
    say('Расскажите о своём опыте');
    speak('а теперь про зарплату');
    expect(answerId(service.generate({}))).toMatch(/^a/);
    await settle();
    expect(latest(calls[0]!.req)).toBe('а теперь про зарплату');
  });

  it('пустое поле и законченная реплика интервьюера новее последнего вопроса — ответ на неё', async () => {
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

  it('ответ вручную на открытую реплику: когда она закончится, автоответ его не подменяет', async () => {
    const { calls, say, speak, service } = setup({ interview: { autoAnswer: true } });
    speak('Расскажите о своём опыте');
    service.generate({});
    await settle();
    say('Расскажите о своём опыте в DERUFA', { id: 'p1' });
    await settle();
    expect(calls).toHaveLength(1);
    expect(latest(calls[0]!.req)).toBe('Расскажите о своём опыте');
    expect(calls[0]!.signal.aborted).toBe(false);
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
    const historyOf = (req: LlmRequest) => /<interview_history>[\s\S]*?<\/interview_history>/.exec(userText(req))![0];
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

  // Сценарий брифа 2 и 6: компания в вопросе русскими буквами, в ответе её нет.
  it('компания из вопроса не названа в ответе — пометка; мета-ответ помечен', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'чем вы занимались в деруфе' });
    await settle();
    calls[0]!.emit('На экране открыт ChatGPT. Ошибок в вопросе нет.');
    calls[0]!.finish();
    await settle();
    calls[1]!.emit('На экране всё ещё ChatGPT.');
    calls[1]!.finish();
    await settle();
    expect(service.state().answer).toMatchObject({ missingCompany: 'DERUFA', meta: true });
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

  // Сценарии брифа 4 и 5: зарплата и релокация из профиля.
  it('числа не из профиля помечены, из профиля — нет; зарплата и релокация идут в запрос', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Какие у вас зарплатные ожидания и готовы ли к переезду?' });
    await settle();
    expect(calls[0]!.req.notes).toContain('от 250 000 рублей');
    expect(calls[0]!.req.notes).toContain('готова к релокации в Казань');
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
  it('скопировать — текст реплики в буфер; без реплики — false', async () => {
    const { service, calls, clipboard } = setup();
    expect(service.copy()).toBe(false);
    service.generate({ question: 'Расскажите о себе' });
    await settle();
    calls[0]!.emit('«Я Анна.»');
    calls[0]!.finish();
    await settle();
    expect(service.copy()).toBe(true);
    expect(clipboard).toEqual(['Я Анна.']);
  });

  it('прежние ответы уходят в следующий запрос', async () => {
    const { service, calls } = setup();
    service.generate({ question: 'Кто вы по профессии?' });
    await settle();
    calls[0]!.emit('Я тимлид.');
    calls[0]!.finish();
    await settle();
    service.generate({ question: 'Сколько лет опыта?' });
    await settle();
    expect(userText(calls[1]!.req)).toMatch(/<earlier_suggestions>[\s\S]*Кто вы по профессии\?[\s\S]*Я тимлид\.[\s\S]*<\/earlier_suggestions>/);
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

  it('setRole — через менеджер диалога, состояние уходит в окно', () => {
    const { service, states, say } = setup();
    const u = say('Как вы оцениваете свой опыт?', { role: 'candidate', question: false });
    const before = states.length;
    expect(service.setRole(u.id, 'interviewer')).toBe(true);
    expect(states.length).toBeGreaterThan(before);
    expect(service.state().question?.id).toBe(u.id);
    expect(service.setRole('нет', 'interviewer')).toBe(false);
  });

  it('журнал: только коды, ни слова из вопроса, ответа и профиля', async () => {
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
