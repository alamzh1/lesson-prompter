import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SttFailure } from './batch-provider';
import { createGigaamEngine, type GigaamChild } from './gigaam-engine';
import type { GigaamReply, GigaamRequest } from './gigaam-recognizer';

class FakeChild implements GigaamChild {
  pid = 777;
  sent: GigaamRequest[] = [];
  killed = false;
  private onMessage: (reply: GigaamReply) => void = () => undefined;
  private onExit: () => void = () => undefined;
  postMessage(message: GigaamRequest) {
    this.sent.push(message);
  }
  private onError: () => void = () => undefined;
  on(event: 'message' | 'exit' | 'error', cb: never) {
    if (event === 'message') this.onMessage = cb;
    else if (event === 'exit') this.onExit = cb;
    else this.onError = cb;
  }
  fatal() {
    this.onError();
  }
  kill() {
    this.killed = true;
    this.onExit();
  }
  reply(reply: GigaamReply) {
    this.onMessage(reply);
  }
  crash() {
    this.onExit();
  }
}

function setup() {
  const children: FakeChild[] = [];
  const engine = createGigaamEngine({
    spawn: () => {
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    modelDir: () => '/data/gigaam/model',
    idleMs: 3000,
    decodeTimeoutMs: 60_000,
    loadTimeoutMs: 30_000,
  });
  return { engine, children };
}
const pcm = new Int16Array(8);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('GigaAM: процесс движка', () => {
  it('до начала прослушивания процесса нет: простой не держит модель в памяти', () => {
    const { children, engine } = setup();
    expect(children).toHaveLength(0);
    expect(engine.running()).toBe(false);
  });

  it('два источника делят один процесс: модель в памяти одна', async () => {
    const { engine, children } = setup();
    const a = engine.acquire();
    const b = engine.acquire();
    expect(children).toHaveLength(1);
    expect(children[0]!.sent[0]).toEqual({ type: 'load', modelDir: '/data/gigaam/model', threads: 2 });
    children[0]!.reply({ type: 'ready' });
    await expect(Promise.all([a, b])).resolves.toBeDefined();
  });

  it('конец прослушивания выгружает модель; быстрый перезапуск источников не грузит её заново', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    engine.release();
    await vi.advanceTimersByTimeAsync(1000);
    await engine.acquire();
    expect(children).toHaveLength(1);
    engine.release();
    await vi.advanceTimersByTimeAsync(3000);
    expect(children[0]!.killed).toBe(true);
    expect(engine.running()).toBe(false);
  });

  it('ответы находят свои запросы, порядок ответа не важен', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    const one = engine.transcribe(pcm, '');
    const two = engine.transcribe(pcm, 'д р о б ь');
    const [first, second] = children[0]!.sent.slice(1) as Extract<GigaamRequest, { type: 'decode' }>[];
    expect(second!.hotwords).toBe('д р о б ь');
    children[0]!.reply({ type: 'result', id: second!.id, text: 'два' });
    children[0]!.reply({ type: 'result', id: first!.id, text: 'один' });
    await expect(one).resolves.toBe('один');
    await expect(two).resolves.toBe('два');
  });

  it('падение процесса: ждущие получают повторяемый сбой, следующий запуск поднимает новый процесс', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    const pending = engine.transcribe(pcm, '');
    children[0]!.crash();
    await expect(pending).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
    expect(engine.running()).toBe(false);
    const again = engine.acquire();
    expect(children).toHaveLength(2);
    children[1]!.reply({ type: 'ready' });
    await again;
  });

  it('падение между фразами: подписчик узнаёт сразу, а не со следующей фразой; плановая выгрузка падением не считается', async () => {
    const { engine, children } = setup();
    const crashes: string[] = [];
    const off = engine.onCrash(() => crashes.push('упал'));
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    children[0]!.crash();
    expect(crashes).toEqual(['упал']);
    const again = engine.acquire();
    children[1]!.reply({ type: 'ready' });
    await again;
    engine.release();
    engine.release();
    await vi.advanceTimersByTimeAsync(3000);
    expect(children[1]!.killed).toBe(true);
    expect(crashes).toEqual(['упал']);
    off();
  });

  it('падение при загрузке модели — тоже повторяемый сбой, а не вечное ожидание', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.crash();
    await expect(ready).rejects.toBeInstanceOf(SttFailure);
    await expect(ready).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
  });

  it('движок ответил отказом на загрузку: процесс снимается, сбой повторяемый', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'failed' });
    await expect(ready).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
    expect(children[0]!.killed).toBe(true);
  });

  it('движок завис: по времени процесс снимается, запрос получает сбой', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    const pending = engine.transcribe(pcm, '');
    const check = expect(pending).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
    await vi.advanceTimersByTimeAsync(60_000);
    await check;
    expect(children[0]!.killed).toBe(true);
  });

  it('зависла загрузка: тот же исход', async () => {
    const { engine, children } = setup();
    const check = expect(engine.acquire()).rejects.toMatchObject({ code: 'engine-failed' });
    await vi.advanceTimersByTimeAsync(30_000);
    await check;
    expect(children[0]!.killed).toBe(true);
  });

  it('запрос без процесса не висит', async () => {
    const { engine } = setup();
    await expect(engine.transcribe(pcm, '')).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
  });

  it('событие error процесса (неисправимая ошибка V8): сбой сразу, снятие процесса, exit после него второго сбоя не даёт', async () => {
    const { engine, children } = setup();
    const crashes: unknown[] = [];
    engine.onCrash((failure) => crashes.push(failure));
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    const pending = engine.transcribe(pcm, '');
    children[0]!.fatal();
    await expect(pending).rejects.toMatchObject({ code: 'engine-failed', fatal: false });
    expect(engine.running()).toBe(false);
    expect(children[0]!.killed).toBe(true);
    expect(crashes).toHaveLength(1);
    children[0]!.crash();
    expect(crashes).toHaveLength(1);
  });

  describe('предел сбоев подряд', () => {
    const failLoad = async (engine: ReturnType<typeof setup>['engine'], child: () => FakeChild) => {
      const ready = engine.acquire();
      child().crash();
      await ready.catch(() => undefined);
      engine.release();
    };

    it('модель не грузится: два раза повторяемый сбой, третий фатальный; новых процессов больше нет, в ожидании ничего не висит', async () => {
      const { engine, children } = setup();
      for (const fatal of [false, false, true]) {
        const ready = engine.acquire();
        children.at(-1)!.crash();
        await expect(ready).rejects.toMatchObject(fatal ? { code: 'model-damaged', fatal: true } : { code: 'engine-failed', fatal: false });
        engine.release();
      }
      expect(children).toHaveLength(3);
      expect(engine.failing()).toBe(true);
      await expect(engine.acquire()).rejects.toMatchObject({ code: 'model-damaged', fatal: true });
      expect(children).toHaveLength(3);
    });

    it('отказ движка и зависание загрузки считаются так же', async () => {
      const { engine, children } = setup();
      const first = engine.acquire();
      children[0]!.reply({ type: 'failed' });
      await first.catch(() => undefined);
      engine.release();
      const second = engine.acquire();
      const hung = second.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await hung;
      engine.release();
      const third = engine.acquire();
      children[2]!.crash();
      await expect(third).rejects.toMatchObject({ code: 'model-damaged' });
    });

    it('плановая выгрузка во время загрузки сбоем не считается', async () => {
      const { engine, children } = setup();
      for (let i = 0; i < 4; i++) {
        void engine.acquire().catch(() => undefined);
        engine.release();
        await vi.advanceTimersByTimeAsync(3000);
      }
      expect(children).toHaveLength(4);
      expect(engine.failing()).toBe(false);
    });

    it('упал после удачного распознавания: счёт с нуля, разовые падения урок не останавливают', async () => {
      const { engine, children } = setup();
      for (let i = 0; i < 5; i++) {
        const ready = engine.acquire();
        const child = children.at(-1)!;
        child.reply({ type: 'ready' });
        await ready;
        const said = engine.transcribe(pcm, '');
        child.reply({ type: 'result', id: (child.sent[1] as { id: number }).id, text: 'да' });
        await said;
        child.crash();
        engine.release();
      }
      expect(engine.failing()).toBe(false);
    });

    it('падает сразу после загрузки, не распознав ни фразы: это та же поломка, счёт идёт', async () => {
      const { engine, children } = setup();
      for (let i = 0; i < 2; i++) {
        const ready = engine.acquire();
        children.at(-1)!.reply({ type: 'ready' });
        await ready;
        children.at(-1)!.crash();
        engine.release();
      }
      const crashes: { code: string; fatal: boolean }[] = [];
      engine.onCrash((failure) => crashes.push(failure));
      const ready = engine.acquire();
      children.at(-1)!.reply({ type: 'ready' });
      await ready;
      children.at(-1)!.crash();
      expect(crashes[0]).toMatchObject({ code: 'model-damaged', fatal: true });
    });

    it('сброс после переустановки или нового «Слушать»: снова пробует', async () => {
      const { engine, children } = setup();
      for (let i = 0; i < 3; i++) await failLoad(engine, () => children.at(-1)!);
      engine.resetFailures();
      expect(engine.failing()).toBe(false);
      const ready = engine.acquire();
      expect(children).toHaveLength(4);
      children[3]!.reply({ type: 'ready' });
      await ready;
    });
  });

  it('dispose снимает процесс сразу', async () => {
    const { engine, children } = setup();
    const ready = engine.acquire();
    children[0]!.reply({ type: 'ready' });
    await ready;
    engine.dispose();
    expect(children[0]!.killed).toBe(true);
  });
});
