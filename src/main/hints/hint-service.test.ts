import { describe, expect, it } from 'vitest';
import { SCREEN_DEFAULT_QUESTION } from '../../shared/llm';
import { SCREEN_ABSENT_NOTE, SCREEN_MISSING_NOTE } from './context';
import { createHintService, ScreenError, type HintDeps } from './hint-service';
import type { HintScreen } from '../../shared/ipc';
import { LlmError, type LlmProvider, type LlmRequest } from './llm-provider';

interface Call {
  req: LlmRequest;
  signal: AbortSignal;
  emit(text: string): void;
  finish(truncated?: boolean): void;
  fail(error: unknown): void;
}

function setup(overrides: Partial<HintDeps> = {}) {
  const calls: Call[] = [];
  const log: string[] = [];
  const screens: HintScreen[] = [];
  const captures = { count: 0 };
  const provider: LlmProvider = {
    stream: (req, signal, onText) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        calls.push({ req, signal, emit: onText, finish: (truncated = false) => resolve({ truncated }), fail: reject });
      }),
  };
  const service = createHintService({
    provider,
    getApiKey: () => 'key',
    capture: async () => {
      captures.count++;
      return { jpegBase64: 'IMG', width: 1600, height: 900 };
    },
    options: () => ({ model: 'm', systemPrompt: 'sys' }),
    warningSeen: () => true,
    events: {
      started: (h) => log.push(`started:${h.hintId}`),
      screen: (r) => screens.push(r),
      chunk: (c) => log.push(`chunk:${c.hintId}:${c.text}`),
      done: (d) => log.push(`done:${d.hintId}:${d.cancelled ? 'cancelled' : 'ok'}`),
      error: (f) => log.push(`error:${f.hintId}:${f.error.code}`),
    },
    ...overrides,
  });
  return { service, calls, log, screens, captures };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('HintService', () => {
  it('вопрос: started, куски, done; запись в истории', async () => {
    const { service, calls, log } = setup();
    const id = service.request({ question: '  что такое?  ' });
    await settle();
    calls[0]?.emit('От');
    calls[0]?.emit('вет');
    calls[0]?.finish();
    await settle();
    expect(log).toEqual([`started:${id}`, `chunk:${id}:От`, `chunk:${id}:вет`, `done:${id}:ok`]);
    expect(service.history()).toEqual([{ hintId: id, question: 'что такое?', withScreen: true, text: 'Ответ', status: 'done', truncated: false, context: { notesChars: 0, replicas: 0, earlierAnswers: 0 }, startedAt: expect.any(Number) }]);
    expect(calls[0]?.req.apiKey).toBe('key');
    expect(calls[0]?.req.system).toBe('sys');
  });

  it('у записи есть время вопроса: по нему строится экспорт урока', async () => {
    const { service } = setup();
    const before = Date.now();
    service.request({ question: 'когда?' });
    const [record] = service.history();
    expect(record?.startedAt).toBeGreaterThanOrEqual(before);
    expect(record?.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it('пустое поле и нет вопроса ученика: запрос уходит со снимком и просьбой разобрать экран', async () => {
    const { service, calls } = setup();
    const id = service.request({ question: '   ' });
    expect(id).toBe('h1');
    await settle();
    expect(calls[0]?.req.messages).toEqual([{ role: 'user', text: SCREEN_DEFAULT_QUESTION, imageJpegBase64: 'IMG' }]);
    expect(service.history()[0]).toMatchObject({ question: SCREEN_DEFAULT_QUESTION, withScreen: true });
    expect(service.history()[0]?.origin).toBeUndefined();
  });

  it('отмена рвёт поток, полученный текст остаётся, поздний текст не дописывается', async () => {
    const { service, calls, log } = setup();
    const id = service.request({ question: 'q' }) as string;
    await settle();
    calls[0]?.emit('часть');
    service.cancel(id);
    expect(calls[0]?.signal.aborted).toBe(true);
    calls[0]?.emit(' поздно');
    await settle();
    expect(service.history()[0]).toMatchObject({ text: 'часть', status: 'cancelled' });
    expect(log.filter((l) => l.startsWith('done'))).toEqual([`done:${id}:cancelled`]);
    expect(log.filter((l) => l.startsWith('error'))).toEqual([]);
  });

  it('новый вопрос отменяет прежний: активен один запрос', async () => {
    const { service, calls, log } = setup();
    const first = service.request({ question: 'a' });
    await settle();
    calls[0]?.emit('x');
    const second = service.request({ question: 'b' });
    await settle();
    expect(calls[0]?.signal.aborted).toBe(true);
    expect(calls[1]?.signal.aborted).toBe(false);
    expect(log).toContain(`done:${first}:cancelled`);
    calls[1]?.emit('y');
    calls[1]?.finish();
    await settle();
    expect(service.history().map((h) => h.status)).toEqual(['cancelled', 'done']);
    expect(second).not.toBe(first);
  });

  it('уточнение уходит с прошлыми сообщениями; отменённая часть тоже считается', async () => {
    const { service, calls } = setup();
    service.request({ question: 'a' });
    await settle();
    calls[0]?.emit('ответ');
    calls[0]?.finish();
    await settle();
    service.request({ question: 'b' });
    await settle();
    expect(calls[1]?.req.messages.map((m) => m.text)).toEqual(['a\n[к этому вопросу был приложен снимок экрана, сейчас его нет]', 'ответ', 'b']);
  });

  it('снимок: только в своём сообщении, пустой вопрос получает просьбу разобрать экран', async () => {
    const { service, calls } = setup();
    service.request({});
    await settle();
    expect(calls[0]?.req.messages).toEqual([{ role: 'user', text: SCREEN_DEFAULT_QUESTION, imageJpegBase64: 'IMG' }]);
    calls[0]?.emit('вижу');
    calls[0]?.finish();
    await settle();
    service.request({ question: 'ещё' });
    await settle();
    expect(calls[1]?.req.messages.map((m) => m.imageJpegBase64), 'старый снимок заново не уходит, новый только в своём').toEqual([undefined, undefined, 'IMG']);
    expect(JSON.stringify(service.history())).not.toContain('IMG');
  });

  it('вопрос, отменённый во время снимка, до провайдера не доходит', async () => {
    let release = () => undefined as void;
    const { service, calls } = setup({
      capture: () =>
        new Promise((resolve) => {
          release = () => resolve({ jpegBase64: 'IMG', width: 1, height: 1 });
        }),
    });
    const id = service.request({ question: 'q' }) as string;
    await settle();
    service.cancel(id);
    release();
    await settle();
    expect(calls).toHaveLength(0);
  });

  it('нет ключа: ошибка no-key, снимок не делается, запрос не уходит', async () => {
    const { service, calls, log, captures } = setup({ getApiKey: () => null });
    const id = service.request({ question: 'q' });
    const empty = service.request({});
    await settle();
    expect(log).toContain(`error:${id}:no-key`);
    expect(log).toContain(`error:${empty}:no-key`);
    expect(captures.count).toBe(0);
    expect(calls).toHaveLength(0);
  });

  describe('снимок не удался: ответ всё равно приходит', () => {
    it.each(['no-screen-permission', 'screen-failed'] as const)('%s: запрос без снимка, withScreen ложь, причина в записи', async (code) => {
      const { service, calls, screens, log } = setup({ capture: () => Promise.reject(new ScreenError(code)) });
      const id = service.request({ question: 'q' }) as string;
      await settle();
      expect(calls[0]?.req.messages, 'снимка просили, его нет: модель об этом знает').toEqual([{ role: 'user', text: `q\n${SCREEN_ABSENT_NOTE}` }]);
      calls[0]?.emit('ответ');
      calls[0]?.finish();
      await settle();
      expect(log.at(-1)).toBe(`done:${id}:ok`);
      expect(screens).toEqual([{ hintId: id, withScreen: false, screenSkipped: code }]);
      expect(service.history()[0]).toMatchObject({ withScreen: false, screenSkipped: code, text: 'ответ', status: 'done' });
    });

    it('незнакомая ошибка захвата считается сбоем снимка, а не сбоем ответа', async () => {
      const { service, calls } = setup({ capture: () => Promise.reject(new Error('секрет')) });
      service.request({ question: 'q' });
      await settle();
      expect(calls).toHaveLength(1);
      expect(service.history()[0]?.screenSkipped).toBe('screen-failed');
    });

    it('следующий ответ не врёт, что к ходу без снимка был приложен снимок', async () => {
      const { service, calls } = setup({ capture: () => Promise.reject(new ScreenError('screen-failed')) });
      service.request({ question: 'a' });
      await settle();
      calls[0]?.emit('о');
      calls[0]?.finish();
      await settle();
      service.request({ question: 'b' });
      await settle();
      expect(calls[1]?.req.messages.map((m) => m.text), 'в память пометка не идёт').toEqual(['a', 'о', `b\n${SCREEN_ABSENT_NOTE}`]);
      expect(service.history()[1]?.question).toBe('b');
    });

    it('пустое поле без снимка: разбирать нечего, модель об этом знает; в запись пометка не идёт', async () => {
      const { service, calls } = setup({ capture: () => Promise.reject(new ScreenError('no-screen-permission')) });
      service.request({});
      await settle();
      expect(calls[0]?.req.messages).toEqual([{ role: 'user', text: `${SCREEN_DEFAULT_QUESTION}\n${SCREEN_MISSING_NOTE}` }]);
      expect(service.history()[0]?.question).toBe(SCREEN_DEFAULT_QUESTION);
    });

    it('отмена во время сбоя захвата: запрос не уходит, причина не приходит', async () => {
      let fail: (error: Error) => void = () => undefined;
      const { service, calls, screens } = setup({ capture: () => new Promise((_resolve, reject) => (fail = reject)) });
      const id = service.request({ question: 'q' }) as string;
      await settle();
      service.cancel(id);
      fail(new ScreenError('screen-failed'));
      await settle();
      expect(calls).toHaveLength(0);
      expect(screens).toEqual([]);
      expect(service.history()[0]).toMatchObject({ status: 'cancelled', withScreen: false });
    });
  });

  describe('предупреждение о снимке не закрыто', () => {
    it('ручной запрос не выполняется: нет снимка, хода и запроса; идущий не трогается', async () => {
      let seen = false;
      const { service, calls, captures, log } = setup({ warningSeen: () => seen, studentQuestion: () => 'Почему?' });
      expect(service.request({ question: 'q' })).toBeNull();
      expect(service.request({})).toBeNull();
      await settle();
      expect(captures.count).toBe(0);
      expect(calls).toHaveLength(0);
      expect(log).toEqual([]);
      expect(service.history()).toEqual([]);
      seen = true;
      expect(service.request({ question: 'q' })).toBe('h1');
      await settle();
      expect(captures.count).toBe(1);
      expect(calls).toHaveLength(1);
    });
  });

  describe('второе нажатие с пустым полем', () => {
    it('пока идёт ход, возвращает его же: нового хода, захвата и отмены нет; вопрос не теряется', async () => {
      const { service, calls, captures } = setup({ studentQuestion: () => 'чужой' });
      const id = service.request({ question: 'мой' });
      expect(service.request({ question: '  ' }), 'пока идёт снимок').toBe(id);
      await settle();
      expect(service.request({}), 'пока идёт ответ').toBe(id);
      await settle();
      expect(service.history().map((h) => h.question)).toEqual(['мой']);
      expect(captures.count).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.signal.aborted).toBe(false);
    });

    it.each(['done', 'cancelled', 'error'])('после хода (%s) новое нажатие снова запускает запрос', async (end) => {
      const { service, calls } = setup();
      const id = service.request({ question: 'мой' }) as string;
      await settle();
      if (end === 'done') {
        calls[0]?.emit('о');
        calls[0]?.finish();
      } else if (end === 'error') calls[0]?.fail(new LlmError('network'));
      else service.cancel(id);
      await settle();
      const next = service.request({});
      expect(next).not.toBe(id);
      await settle();
      expect(calls).toHaveLength(2);
    });

    it('текст в поле по-прежнему заменяет идущий ход', async () => {
      const { service, calls } = setup();
      const id = service.request({ question: 'a' });
      await settle();
      expect(service.request({ question: 'b' })).not.toBe(id);
      expect(calls[0]?.signal.aborted).toBe(true);
    });

    it('идущая автоподсказка пустое нажатие не глотает: преподаватель просил ответ со снимком', async () => {
      const { service, calls } = setup({ studentQuestion: () => 'Почему?' });
      const auto = service.requestAuto('Почему?');
      await settle();
      const manual = service.request({});
      expect(manual).not.toBe(auto);
      await settle();
      expect(calls[0]?.signal.aborted).toBe(true);
      expect(calls[1]?.req.messages.at(-1)?.imageJpegBase64).toBe('IMG');
    });
  });

  it('удачный снимок: withScreen истина только после захвата, событие приходит раньше ответа', async () => {
    let release: () => void = () => undefined;
    const { service, calls, screens } = setup({ capture: () => new Promise((resolve) => (release = () => resolve({ jpegBase64: 'IMG', width: 1, height: 1 }))) });
    const id = service.request({ question: 'q' }) as string;
    expect(service.history()[0]?.withScreen, 'пока снимка нет, истиной быть не может').toBe(false);
    await settle();
    release();
    await settle();
    expect(screens).toEqual([{ hintId: id, withScreen: true }]);
    expect(service.history()[0]?.withScreen).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('ошибка провайдера: текст остаётся, срок повтора передан; неизвестная ошибка не раскрывает сообщение', async () => {
    const events: unknown[] = [];
    const { service, calls } = setup({
      events: { started: () => undefined, screen: () => undefined, chunk: () => undefined, done: () => undefined, error: (f) => events.push(f) },
    });
    const a = service.request({ question: 'q' });
    await settle();
    calls[0]?.emit('часть');
    calls[0]?.fail(new LlmError('rate-limited', 30));
    await settle();
    expect(events[0]).toEqual({ hintId: a, error: { code: 'rate-limited', retryAfterSec: 30 } });
    expect(service.history()[0]).toMatchObject({ text: 'часть', status: 'error' });

    const b = service.request({ question: 'q2' });
    await settle();
    calls[1]?.fail(new Error('секрет в сообщении'));
    await settle();
    expect(events[1]).toEqual({ hintId: b, error: { code: 'server' } });
  });

  it.each([
    ['max_tokens', true],
    ['end_turn', false],
  ])('завершение без текста (%s): своя ошибка, а не «Готово»; повтор заменяет попытку', async (_stop, truncated) => {
    const { service, calls, log } = setup();
    const id = service.request({ question: 'q' }) as string;
    await settle();
    calls[0]?.finish(truncated);
    await settle();
    expect(log).toEqual([`started:${id}`, `error:${id}:empty-response`]);
    expect(service.history()[0]).toMatchObject({ status: 'error', text: '', error: { code: 'empty-response' } });
    const retried = service.request({ question: 'q' });
    expect(service.history().map((h) => h.hintId)).toEqual([retried]);
  });

  it('неудачная попытка без текста заменяется повтором и не копится', async () => {
    const { service, calls } = setup();
    service.request({ question: 'q' });
    await settle();
    calls[0]?.fail(new LlmError('network'));
    await settle();
    expect(service.history()).toHaveLength(1);
    const retried = service.request({ question: 'q' });
    expect(service.history().map((h) => h.hintId)).toEqual([retried]);
  });

  it('«Завершить сессию» отменяет активный запрос и очищает всё', async () => {
    const { service, calls } = setup();
    service.request({ question: 'a' });
    await settle();
    calls[0]?.emit('x');
    calls[0]?.finish();
    await settle();
    service.request({ question: 'b' });
    await settle();
    service.endSession();
    expect(calls[1]?.signal.aborted).toBe(true);
    expect(service.history()).toEqual([]);
    service.request({ question: 'c' });
    await settle();
    expect(calls[2]?.req.messages.map((m) => m.text)).toEqual(['c']);
  });

  describe('контекст', () => {
    const context = () => ({ notesExcerpt: 'КОНСПЕКТ', replicas: [{ speaker: 'student' as const, text: 'реплика' }] });

    it('конспект и реплики уходят в запрос, запись ответа честно говорит, что в него вошло', async () => {
      const started: unknown[] = [];
      const { service, calls } = setup({
        context,
        events: { started: (h) => started.push(h), screen: () => undefined, chunk: () => undefined, done: () => undefined, error: () => undefined },
      });
      service.request({ question: 'q' });
      await settle();
      expect(calls[0]?.req.notes).toContain('КОНСПЕКТ');
      expect(calls[0]?.req.messages.at(-1)?.text).toContain('реплика');
      expect(started[0]).toMatchObject({ context: { notesChars: 8, replicas: 1, earlierAnswers: 0 } });
    });

    it('нет конспекта и расшифровки: запрос уходит, но запись не притворяется ответом по контексту', () => {
      const { service } = setup({ context: () => ({ notesExcerpt: '', replicas: [] }) });
      service.request({ question: 'q' });
      expect(service.history()[0]?.context).toEqual({ notesChars: 0, replicas: 0, earlierAnswers: 0 });
    });

    it('контекст не собрался: запрос без него не уходит, а падает видимой ошибкой', async () => {
      const { service, calls, log } = setup({
        context: () => {
          throw new Error('сбой');
        },
      });
      service.request({ question: 'q' });
      await settle();
      expect(calls).toHaveLength(0);
      expect(log.at(-1)).toBe('error:h1:context-failed');
    });

    it('пустое поле: последний вопрос ученика, со снимком', async () => {
      const { service, calls } = setup({ studentQuestion: () => 'Почему так?' });
      expect(service.request({ question: '   ' })).toBe('h1');
      await settle();
      expect(calls[0]?.req.messages.at(-1)).toEqual({ role: 'user', text: 'Почему так?', imageJpegBase64: 'IMG' });
      expect(service.history()[0]).toMatchObject({ origin: 'student', withScreen: true });
    });

    it('текст в поле важнее вопроса ученика', async () => {
      const { service, calls } = setup({ studentQuestion: () => 'Почему так?' });
      service.request({ question: 'своё' });
      await settle();
      expect(calls[0]?.req.messages.at(-1)?.text).toBe('своё');
    });
  });

  describe('снимок и автоподсказка', () => {
    it('снимок отменённого запроса не попадает в следующий', async () => {
      const releases: ((shot: { jpegBase64: string; width: number; height: number }) => void)[] = [];
      const { service, calls } = setup({ capture: () => new Promise((resolve) => releases.push(resolve)) });
      service.request({ question: 'первый' });
      await settle();
      service.request({ question: 'второй' });
      await settle();
      releases[0]?.({ jpegBase64: 'SECRET', width: 1, height: 1 });
      await settle();
      expect(calls, 'отменённый до провайдера не дошёл').toHaveLength(0);
      releases[1]?.({ jpegBase64: 'IMG2', width: 1, height: 1 });
      await settle();
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0]?.req)).not.toContain('SECRET');
      expect(calls[0]?.req.messages.at(-1)?.imageJpegBase64).toBe('IMG2');
    });

    it('автоподсказка: снимка нет; идущий запрос преподавателя не отменяется', async () => {
      const { service, calls, log, captures, screens } = setup();
      service.request({ question: 'мой' });
      await settle();
      expect(captures.count).toBe(1);
      expect(service.requestAuto('Почему?')).toBeNull();
      expect(calls[0]?.signal.aborted).toBe(false);
      calls[0]?.emit('о');
      calls[0]?.finish();
      await settle();
      expect(service.requestAuto('Почему?')).toBe('h2');
      await settle();
      expect(calls[1]?.req.messages.every((m) => m.imageJpegBase64 === undefined)).toBe(true);
      expect(calls[1]?.req.messages.at(-1)?.text, 'снимка не просили: пометки о нём нет').toBe('Почему?');
      expect(service.history()[1]).toMatchObject({ origin: 'auto', withScreen: false });
      expect(service.history()[1]?.screenSkipped, 'снимка не просили: и причины нет').toBeUndefined();
      expect(captures.count, 'автоподсказка экран не снимает').toBe(1);
      expect(screens.map((r) => r.hintId)).toEqual(['h1']);
      expect(log).toContain('started:h2');
    });

    it('автоподсказка без ключа не создаёт запись и не обращается к серверу', async () => {
      const { service, calls } = setup({ getApiKey: () => null });
      expect(service.requestAuto('Почему?')).toBeNull();
      await settle();
      expect(calls).toHaveLength(0);
      expect(service.history()).toEqual([]);
    });

    it('запрос преподавателя отменяет идущую автоподсказку', async () => {
      const { service, calls } = setup();
      service.requestAuto('Почему?');
      await settle();
      service.request({ question: 'мой' });
      await settle();
      expect(calls[0]?.signal.aborted).toBe(true);
      expect(calls).toHaveLength(2);
    });
  });

  it('расход считается и у отменённого запроса: usage приходит с моделью', async () => {
    const used: [string, number][] = [];
    const provider: LlmProvider = {
      stream: async (_req, _signal, _onText, onUsage) => {
        onUsage?.({ inputTokens: 5, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 2 });
        return { truncated: false };
      },
    };
    const { service } = setup({ provider, onUsage: (model, usage) => used.push([model, usage.inputTokens]) });
    service.request({ question: 'q' });
    await settle();
    expect(used).toEqual([['m', 5]]);
  });

  it('длина из профиля доходит до запроса', async () => {
    const { service, calls } = setup({ options: () => ({ model: 'm', systemPrompt: 's', maxTokens: 400 }) });
    service.request({ question: 'q' });
    await settle();
    expect(calls[0]?.req.maxTokens).toBe(400);
  });
});
