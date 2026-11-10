import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioSource } from '../../shared/audio';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import { sttDegraded, type SttEvent, type SttProviderName, type SttState } from '../../shared/stt';
import { BUFFER_SECONDS, createSttService, type SttServiceDeps } from './stt-service';
import type { SttCallbacks, SttConfig, SttFrame, SttProvider } from './stt-provider';

const KEY = 'sk-test-secret-value';
const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;
const FRAMES_PER_SEC = SAMPLE_RATE / FRAME_SAMPLES;

class FakeProvider implements SttProvider {
  config!: SttConfig;
  cb!: SttCallbacks;
  sent: SttFrame[] = [];
  finalizes = 0;
  stops = 0;
  accept = true;
  start(config: SttConfig, callbacks: SttCallbacks) {
    this.config = config;
    this.cb = callbacks;
  }
  send(frame: SttFrame) {
    if (!this.accept) return false;
    this.sent.push(frame);
    return true;
  }
  finalize() {
    this.finalizes++;
  }
  stop() {
    this.stops++;
    return Promise.resolve();
  }
  open() {
    this.cb.onState({ status: 'open' });
  }
  drop(error?: Parameters<SttCallbacks['onState']>[0] extends infer S ? (S extends { status: 'closed' } ? S : never) : never) {
    this.cb.onState(error ?? { status: 'closed' });
  }
  partial(id: string, text: string, ts = 1000) {
    this.cb.onPartial({ id, speaker: this.config.source, text, ts });
  }
  final(id: string, text: string, ts = 1000) {
    this.cb.onFinal({ id, speaker: this.config.source, text, ts });
  }
  numbers() {
    return this.sent.map((f) => f.pcm[0]);
  }
}

function setup(overrides: Partial<SttServiceDeps> = {}) {
  const providers: FakeProvider[] = [];
  const partials: SttEvent[] = [];
  const finals: SttEvent[] = [];
  const states: SttState[] = [];
  let key: string | null = KEY;
  const service = createSttService({
    createProvider: () => {
      const provider = new FakeProvider();
      providers.push(provider);
      return provider;
    },
    getKey: () => key,
    hasKey: () => key !== null,
    language: () => 'ru',
    ...overrides,
  });
  service.onPartial((e) => partials.push(e));
  service.onFinal((e) => finals.push(e));
  service.onState((s) => states.push(s));
  let n = 0;
  const speak = (source: AudioSource, frames = 1) => {
    for (let i = 0; i < frames; i++) {
      n++;
      service.push(source, { pcm: new Int16Array(FRAME_SAMPLES).fill(n % 30000), ts: Date.now() });
    }
  };
  return {
    service, providers, partials, finals, states, speak,
    setKey: (k: string | null) => (key = k),
    last: () => providers.at(-1)!,
    student: () => service.state().student,
  };
}

/** Секунды речи в кадрах: времени на часах не двигает. Кадр помечен своим номером, как в speak. */
const secToFrames = (sec: number) => Math.ceil(sec * FRAMES_PER_SEC);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('настройки на пути кадра', () => {
  it('кадры и state() не читают настройки: 0 чтений провайдера, языка и ключа на кадр', () => {
    const reads = { provider: 0, language: 0, hasKey: 0, getKey: 0 };
    const t = setup({
      provider: () => (reads.provider++, 'openai'),
      language: () => (reads.language++, 'ru'),
      hasKey: () => (reads.hasKey++, true),
      getKey: () => (reads.getKey++, KEY),
    });
    t.service.setSourceActive('student', true);
    t.last().open();
    const before = { ...reads };
    t.speak('student', 500);
    for (let i = 0; i < 100; i++) expect(t.service.state().provider).toBe('openai');
    expect(reads).toEqual(before);
    expect(t.last().sent.length).toBeGreaterThan(0);
  });

  it('смена провайдера и языка видна после keysChanged: без перезапуска и без чтения на кадр', () => {
    let provider: 'deepgram' | 'openai' = 'deepgram';
    let language: 'ru' | 'en' = 'ru';
    const t = setup({ provider: () => provider, language: () => language });
    t.service.setSourceActive('student', true);
    expect(t.service.state().provider).toBe('deepgram');
    expect(t.service.speechLanguage()).toBe('ru');
    provider = 'openai';
    language = 'en';
    expect(t.service.state().provider).toBe('deepgram');
    t.service.keysChanged();
    expect(t.service.state().provider).toBe('openai');
    expect(t.service.speechLanguage()).toBe('en');
    expect(t.states.at(-1)?.provider).toBe('openai');
  });

  it('язык меняется и без keysChanged: новое соединение берёт свежий, расчёт расходов идёт по нему', () => {
    let language: 'ru' | 'en' = 'ru';
    const t = setup({ language: () => language });
    language = 'en';
    t.service.setSourceActive('student', true);
    expect(t.last().config.language).toBe('en');
    expect(t.service.speechLanguage()).toBe('en');
  });
});

describe('соединения', () => {
  it('отдельное соединение на источник; ключ и язык из зависимостей; источник не активен — нет соединения', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    expect(t.providers).toHaveLength(1);
    t.service.setSourceActive('teacher', true);
    expect(t.providers.map((p) => p.config)).toEqual([
      { source: 'student', language: 'ru', apiKey: KEY },
      { source: 'teacher', language: 'ru', apiKey: KEY },
    ]);
    t.service.setSourceActive('teacher', true);
    expect(t.providers).toHaveLength(2);
  });

  it('метка говорящего — по источнику, что бы ни прислал провайдер', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().cb.onPartial({ id: 'x', speaker: 'teacher', text: 'привет', ts: 5 });
    t.last().cb.onFinal({ id: 'x', speaker: 'teacher', text: 'привет', ts: 5 });
    expect(t.partials[0]!.speaker).toBe('student');
    expect(t.finals[0]!.speaker).toBe('student');
  });

  it('нет ключа: понятное состояние, соединения нет, кадры не копятся; появился ключ — соединяется', () => {
    const t = setup();
    t.setKey(null);
    t.service.setSourceActive('student', true);
    t.speak('student', 100);
    expect(t.providers).toHaveLength(0);
    expect(t.student()).toMatchObject({ status: 'error', error: 'no-key', bufferedSec: 0, lostSec: 0 });
    expect(t.service.state().hasKey).toBe(false);
    t.setKey(KEY);
    t.service.keysChanged();
    expect(t.providers).toHaveLength(1);
    expect(t.service.state().hasKey).toBe(true);
    t.last().open();
    vi.advanceTimersByTime(1000);
    expect(t.last().sent).toHaveLength(0);
    expect(t.student().status).toBe('open');
  });

  it('смена ключа на ходу: старое соединение закрыто, новое с новым ключом, неподтверждённое уходит заново', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    const old = t.last();
    t.setKey('other-key-value');
    t.service.keysChanged();
    expect(old.stops).toBe(1);
    expect(t.last()).not.toBe(old);
    expect(t.last().config.apiKey).toBe('other-key-value');
    t.last().open();
    vi.advanceTimersByTime(100);
    expect(t.last().numbers()).toEqual(old.numbers());
    old.partial('stale', 'от старого соединения');
    expect(t.partials).toEqual([]);
  });
});

describe('обрыв', () => {
  it('повторы через 1, 2, 4, 8, потом снова 8 секунд; статус «переподключение»', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    vi.advanceTimersByTime(20_000);
    const delays = [1000, 2000, 4000, 8000, 8000, 8000];
    t.last().drop();
    for (const delay of delays) {
      const before = t.providers.length;
      expect(t.student()).toMatchObject({ status: 'retrying', retryInSec: delay / 1000 });
      expect(sttDegraded(t.service.state())).toBe(true);
      vi.advanceTimersByTime(delay - 1);
      expect(t.providers).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(t.providers).toHaveLength(before + 1);
      t.last().drop();
    }
  });

  it('сервер принимает и сразу закрывает: пауза между попытками не сбрасывается, иначе вышел бы частый опрос', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    vi.advanceTimersByTime(20_000);
    t.last().drop();
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(100);
    t.last().drop();
    expect(t.student().retryInSec).toBe(2);
    vi.advanceTimersByTime(2000);
    t.last().open();
    vi.advanceTimersByTime(100);
    t.last().drop();
    expect(t.student().retryInSec).toBe(4);
  });

  it('устойчивое соединение сбрасывает паузу: следующий обрыв снова с 1 секунды', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    vi.advanceTimersByTime(20_000);
    t.last().drop();
    vi.advanceTimersByTime(1000);
    t.last().drop();
    expect(t.student().retryInSec).toBe(2);
    vi.advanceTimersByTime(2000);
    t.last().open();
    vi.advanceTimersByTime(20_000);
    t.last().drop();
    expect(t.student().retryInSec).toBe(1);
  });

  it('кадры при обрыве копятся и уходят после восстановления, в том же порядке, ничего не потеряно', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 2);
    t.last().drop();
    t.speak('student', 5);
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(1000);
    t.speak('student', 1);
    // Сервер не подтвердил первые два кадра: они могли потеряться в полёте и уходят заново.
    expect(t.last().numbers()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(t.student()).toMatchObject({ status: 'open', lostSec: 0 });
    expect(sttDegraded(t.service.state())).toBe(false);
  });

  it('подтверждённое сервером заново не шлётся', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 4);
    t.last().cb.onConfirmed(FRAME_SAMPLES * 2);
    t.last().drop();
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(100);
    expect(t.last().numbers()).toEqual([3, 4]);
  });

  it('подтверждение отсчитывается от начала нового соединения', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 4);
    t.last().drop();
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(100);
    expect(t.last().numbers()).toEqual([1, 2, 3, 4]);
    t.last().cb.onConfirmed(FRAME_SAMPLES * 3);
    t.last().drop();
    vi.advanceTimersByTime(2000);
    t.last().open();
    vi.advanceTimersByTime(100);
    expect(t.last().numbers()).toEqual([4]);
  });

  it('бредовое подтверждение сверх отправленного не выбрасывает неотправленное', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 2);
    t.last().cb.onConfirmed(FRAME_SAMPLES * 500);
    t.last().drop();
    t.speak('student', 2);
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(100);
    expect(t.last().numbers()).toEqual([3, 4]);
  });

  it('буфер не больше 60 с: переполнение отбрасывает самое старое и сообщает, сколько потеряно', () => {
    const t = setup();
    expect(BUFFER_SECONDS).toBe(60);
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().drop();
    t.speak('student', secToFrames(60));
    expect(t.student().lostSec).toBe(0);
    t.speak('student', secToFrames(15));
    const state = t.student();
    expect(state.bufferedSec).toBeLessThanOrEqual(60);
    expect(state.lostSec).toBeGreaterThanOrEqual(15);
    expect(state.lostSec).toBeLessThanOrEqual(16);
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(60_000);
    const sent = t.last().numbers();
    const total = secToFrames(75);
    expect(sent.at(-1)).toBe(total);
    // Старое ушло, новое на месте и подряд.
    expect(sent[0]).toBe(total - sent.length + 1);
    expect(sent.length).toBeLessThanOrEqual(secToFrames(60));
    expect(sent.length).toBeGreaterThanOrEqual(secToFrames(60) - 1);
  });

  it('10 минут без связи: память не растёт дальше 60 с', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().drop();
    t.speak('student', secToFrames(600));
    expect(t.student().bufferedSec).toBeLessThanOrEqual(60);
    expect(t.student().lostSec).toBeGreaterThanOrEqual(539);
  });

  it('отправленное, но не подтверждённое, вытеснено и связь упала: это тоже считается потерей', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    for (let i = 0; i < secToFrames(70); i++) {
      t.speak('student', 1);
      vi.advanceTimersByTime(FRAME_MS);
    }
    // Соединение живо, всё отправлено: терять пока нечего.
    expect(t.student().lostSec).toBe(0);
    t.last().drop();
    expect(t.student().lostSec).toBeGreaterThanOrEqual(9);
    expect(t.student().lostSec).toBeLessThanOrEqual(11);
  });

  it('буфер уходит не быстрее 1,25 реального времени: быстрее сервис не принимает', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().drop();
    t.speak('student', secToFrames(30));
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(10_000);
    const seconds = (t.last().sent.length * FRAME_SAMPLES) / SAMPLE_RATE;
    expect(seconds).toBeGreaterThan(11);
    expect(seconds).toBeLessThanOrEqual(10 * 1.25 + 0.3);
    expect(sttDegraded(t.service.state())).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(t.last().sent).toHaveLength(secToFrames(30));
    expect(sttDegraded(t.service.state())).toBe(false);
  });

  it('живая речь идёт без задержки: кадр уходит сразу', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    for (let i = 0; i < 100; i++) {
      t.speak('student', 1);
      expect(t.last().sent).toHaveLength(i + 1);
      vi.advanceTimersByTime(FRAME_MS);
    }
  });

  it('сокет не принимает кадр: он остаётся в буфере и уйдёт позже, память ограничена теми же 60 с', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().accept = false;
    t.speak('student', 3);
    vi.advanceTimersByTime(200);
    expect(t.last().sent).toHaveLength(0);
    t.last().accept = true;
    vi.advanceTimersByTime(200);
    expect(t.last().numbers()).toEqual([1, 2, 3]);
    t.last().accept = false;
    t.speak('student', secToFrames(70));
    expect(t.student().bufferedSec).toBeLessThanOrEqual(60);
    expect(t.student().lostSec).toBeGreaterThanOrEqual(9);
  });
});

describe('ошибки сервиса', () => {
  it.each(['bad-key', 'no-funds', 'bad-request'] as const)('%s: повторов нет, буфер очищен, состояние ошибки', (error) => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.speak('student', 10);
    t.last().drop({ status: 'closed', error, fatal: true });
    expect(t.student()).toMatchObject({ status: 'error', error, bufferedSec: 0 });
    expect(sttDegraded(t.service.state())).toBe(false);
    t.speak('student', 10);
    vi.advanceTimersByTime(120_000);
    expect(t.providers).toHaveLength(1);
    expect(t.student().bufferedSec).toBe(0);
    // Преподаватель сменил ключ: работа продолжается.
    t.service.keysChanged();
    expect(t.providers).toHaveLength(2);
    expect(t.student().status).toBe('connecting');
  });

  it('429: сообщение и повторы, буфер держится', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().drop({ status: 'closed', error: 'rate-limited' });
    t.speak('student', 10);
    expect(t.student()).toMatchObject({ status: 'retrying', error: 'rate-limited', retryInSec: 1 });
    vi.advanceTimersByTime(1000);
    t.last().open();
    expect(t.student().error).toBeUndefined();
    vi.advanceTimersByTime(100);
    expect(t.last().sent).toHaveLength(10);
  });

  it('ошибка одного источника не трогает другой', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    const student = t.last();
    t.service.setSourceActive('teacher', true);
    const teacher = t.last();
    teacher.open();
    student.drop({ status: 'closed', error: 'bad-key', fatal: true });
    t.speak('teacher', 2);
    expect(teacher.sent).toHaveLength(2);
    expect(t.service.state().teacher.status).toBe('open');
  });

  it('сервис ничего не пишет в консоль с ключом ни на одном пути', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().drop({ status: 'closed', error: 'bad-key', fatal: true });
    t.service.keysChanged();
    t.last().drop({ status: 'closed', error: 'network' });
    vi.advanceTimersByTime(1000);
    const printed = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(printed).not.toContain(KEY);
    expect(JSON.stringify(t.states)).not.toContain(KEY);
    spies.forEach((s) => s.mockRestore());
  });
});

describe('реплика закрывается всегда', () => {
  it('пауза в речи: приложение просит сервер завершить; сервер ответил — закрыто его текстом', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 5);
    t.last().partial('a', 'привет');
    vi.advanceTimersByTime(250);
    expect(t.last().finalizes).toBe(0);
    vi.advanceTimersByTime(100);
    expect(t.last().finalizes).toBe(1);
    t.last().final('a', 'Привет.');
    vi.advanceTimersByTime(5000);
    expect(t.finals.map((f) => f.text)).toEqual(['Привет.']);
  });

  it('сервер не прислал final: не позже 2 с после конца речи реплика закрыта последним текстом', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 5);
    t.last().partial('a', 'привет как дела');
    vi.advanceTimersByTime(2000);
    expect(t.finals.map((f) => ({ id: f.id, text: f.text }))).toEqual([{ id: 'a', text: 'привет как дела' }]);
  });

  it('позднее слово сервера после такого закрытия заменяет текст той же реплики, а не создаёт дубль', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 5);
    t.last().partial('a', 'привет как');
    vi.advanceTimersByTime(2000);
    t.last().final('a', 'Привет, как дела?');
    expect(new Set(t.finals.map((f) => f.id)).size).toBe(1);
    expect(t.finals.at(-1)!.text).toBe('Привет, как дела?');
  });

  it('поздний partial без final тоже закрывается', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 5);
    t.last().partial('a', 'раз');
    vi.advanceTimersByTime(2000);
    t.last().partial('a', 'раз два');
    vi.advanceTimersByTime(2000);
    expect(t.finals.at(-1)!.text).toBe('раз два');
    expect(t.finals.every((f) => f.id === 'a')).toBe(true);
  });

  it('речь без единой паузы и без final: реплика всё равно закрывается по пределу длины', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 1);
    t.last().partial('a', 'длинная речь');
    for (let i = 0; i < secToFrames(35); i++) {
      t.speak('student', 1);
      vi.advanceTimersByTime(FRAME_MS);
    }
    expect(t.last().finalizes).toBeGreaterThan(0);
    expect(t.finals.map((f) => f.text)).toEqual(['длинная речь']);
  });

  it('новая речь до тайм-аута отменяет закрытие', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 1);
    t.last().partial('a', 'раз');
    vi.advanceTimersByTime(200);
    t.speak('student', 1);
    vi.advanceTimersByTime(200);
    t.speak('student', 1);
    vi.advanceTimersByTime(200);
    expect(t.finals).toEqual([]);
    expect(t.last().finalizes).toBe(0);
  });

  it('обрыв посреди реплики: та же реплика продолжается после восстановления, а не появляется дубль', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет как', 777);
    t.last().drop();
    vi.advanceTimersByTime(900);
    expect(t.finals).toEqual([]);
    vi.advanceTimersByTime(100);
    t.last().open();
    vi.advanceTimersByTime(50);
    t.last().partial('b', 'привет как дела', 888);
    t.last().final('b', 'Привет, как дела?', 888);
    expect(t.partials.map((p) => p.id)).toEqual(['a', 'a']);
    expect(t.finals).toEqual([{ id: 'a', speaker: 'student', text: 'Привет, как дела?', ts: 777 }]);
  });

  it('после восстановления сервер промолчал про повторённый звук: реплика закрыта последним текстом', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    t.last().drop();
    vi.advanceTimersByTime(1000);
    t.last().open();
    vi.advanceTimersByTime(2000);
    expect(t.finals.map((f) => f.text)).toEqual(['привет']);
  });

  it('связи нет долго: реплика закрыта за минуту, повторённый потом звук не даёт дубля', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    t.last().drop({ status: 'closed', error: 'network' });
    t.speak('student', 2);
    vi.advanceTimersByTime(60_000);
    expect(t.finals.map((f) => f.text)).toEqual(['привет']);
    const reconnected = t.providers.length;
    vi.advanceTimersByTime(10_000);
    expect(t.providers.length).toBeGreaterThan(reconnected - 1);
    t.last().open();
    vi.advanceTimersByTime(500);
    // Первые три кадра уже стали репликой: заново уходят только новые.
    expect(t.last().numbers()).toEqual([4, 5]);
  });

  it('ключ отклонён посреди реплики: реплика закрыта', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    t.last().drop({ status: 'closed', error: 'bad-key', fatal: true });
    expect(t.finals.map((f) => f.text)).toEqual(['привет']);
  });

  it('переполнение съело звук оборванной реплики: она закрывается сразу', () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    t.last().drop();
    t.speak('student', secToFrames(61));
    expect(t.finals.map((f) => f.text)).toEqual(['привет']);
  });
});

describe('остановка', () => {
  it('«Стоп»: соединение закрыто, открытая реплика закрыта, повторов нет, таймеры не работают', async () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    t.service.setSourceActive('student', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.last().stops).toBe(1);
    expect(t.finals.map((f) => f.text)).toEqual(['привет']);
    expect(t.student().status).toBe('off');
    vi.advanceTimersByTime(120_000);
    expect(t.providers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('final, пришедший во время закрытия, не теряется и не дублируется', async () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.speak('student', 3);
    t.last().partial('a', 'привет');
    const provider = t.last();
    provider.stop = () => {
      provider.final('a', 'Привет!');
      return Promise.resolve();
    };
    t.service.setSourceActive('student', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.finals.map((f) => f.text)).toEqual(['Привет!']);
  });

  it('«Стоп» при неотправленном буфере: потеря названа и остаётся до нового запуска', async () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.last().open();
    t.last().drop();
    t.speak('student', secToFrames(5));
    t.service.setSourceActive('student', false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.student()).toMatchObject({ status: 'off', bufferedSec: 0 });
    expect(t.student().lostSec).toBeGreaterThanOrEqual(5);
    t.service.setSourceActive('student', true);
    expect(t.student().lostSec).toBe(0);
  });

  it('dispose: всё закрыто, таймеров нет; кадры после него игнорируются', async () => {
    const t = setup();
    t.service.setSourceActive('student', true);
    t.service.setSourceActive('teacher', true);
    t.providers.forEach((p) => p.open());
    t.speak('student', 2);
    t.service.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.providers.every((p) => p.stops === 1)).toBe(true);
    t.speak('student', 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('кадры выключенного источника никуда не идут', () => {
    const t = setup();
    t.service.setSourceActive('teacher', true);
    t.last().open();
    t.speak('student', 5);
    expect(t.last().sent).toHaveLength(0);
    expect(t.student()).toMatchObject({ status: 'off', bufferedSec: 0 });
  });
});

describe('локальный движок: сбой и догон', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (unpaced: boolean) => {
    const providers: FakeProvider[] = [];
    const states: SttState[] = [];
    const finals: SttEvent[] = [];
    const service = createSttService({
      createProvider: () => {
        const provider = new FakeProvider();
        if (unpaced) (provider as SttProvider).unpaced = true;
        providers.push(provider);
        return provider;
      },
      getKey: () => '',
      hasKey: () => true,
      language: () => 'ru',
      provider: () => 'gigaam',
    });
    service.onState((s) => states.push(s));
    service.onFinal((e) => finals.push(e));
    return { service, providers, states, finals };
  };
  const frame = (ts: number) => ({ pcm: new Int16Array(FRAME_SAMPLES).fill(7), ts });

  it('движок упал: не конец расшифровки, а повтор с кодом; неподтверждённая речь уходит заново, потом снова работает', async () => {
    const { service, providers, states } = make(true);
    service.setSourceActive('teacher', true);
    providers[0]!.cb.onState({ status: 'open' });
    for (let i = 0; i < 30; i++) service.push('teacher', frame(i * FRAME_MS));
    expect(providers[0]!.sent).toHaveLength(30);
    providers[0]!.cb.onConfirmed(10 * FRAME_SAMPLES);
    providers[0]!.cb.onState({ status: 'closed', error: 'engine-failed', fatal: false });
    const failed = states.at(-1)!.teacher;
    expect(failed).toMatchObject({ status: 'retrying', error: 'engine-failed', retryInSec: 1 });
    expect(sttDegraded(states.at(-1)!)).toBe(true);
    service.push('teacher', frame(30 * FRAME_MS));
    await vi.advanceTimersByTimeAsync(1000);
    expect(providers).toHaveLength(2);
    providers[1]!.cb.onState({ status: 'open' });
    expect(providers[1]!.sent).toHaveLength(21);
    expect(states.at(-1)!.teacher).toMatchObject({ status: 'open', lostSec: 0 });
    expect(sttDegraded(states.at(-1)!)).toBe(false);
  });

  it('очередь движка полна долго: буфер ограничен минутой, потери считаются и видны, жёлтый горит только пока отстаём', async () => {
    const { service, providers, states } = make(true);
    service.setSourceActive('student', true);
    providers[0]!.accept = false;
    providers[0]!.cb.onState({ status: 'open' });
    for (let i = 0; i < (BUFFER_SECONDS + 5) * FRAMES_PER_SEC; i++) service.push('student', frame(i * FRAME_MS));
    expect(service.ringSeconds('student')).toBeLessThanOrEqual(BUFFER_SECONDS);
    const late = states.at(-1)!;
    expect(late.student.lostSec).toBeGreaterThanOrEqual(4);
    expect(sttDegraded(late)).toBe(true);
    providers[0]!.accept = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(service.state().student.bufferedSec).toBe(0);
    expect(sttDegraded(service.state())).toBe(false);
    expect(service.state().student.lostSec).toBeGreaterThanOrEqual(4);
  });

  it('без потока лента не ждёт частичных: итог приходит сразу, таймеры открытой реплики не заведены', async () => {
    const { service, providers, finals } = make(true);
    service.setSourceActive('teacher', true);
    providers[0]!.cb.onState({ status: 'open' });
    service.push('teacher', frame(0));
    await vi.advanceTimersByTimeAsync(300);
    expect(providers[0]!.finalizes).toBe(1);
    providers[0]!.cb.onFinal({ id: 'a', speaker: 'teacher', text: 'фраза целиком', ts: 0 });
    expect(finals.map((f) => f.text)).toEqual(['фраза целиком']);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(finals).toHaveLength(1);
  });

  it('темп отправки: с ограничением минута буфера догоняется долго, без ограничения — сразу', async () => {
    for (const [unpaced, expected] of [[true, 0], [false, 1]] as const) {
      const { service, providers } = make(unpaced);
      service.setSourceActive('teacher', true);
      for (let i = 0; i < 30 * FRAMES_PER_SEC; i++) service.push('teacher', frame(i * FRAME_MS));
      providers[0]!.cb.onState({ status: 'open' });
      await vi.advanceTimersByTimeAsync(100);
      expect(Math.min(1, service.state().teacher.bufferedSec)).toBe(expected);
      service.dispose();
    }
  });
});

describe('смена движка во время записи: приватность уже записанного', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (first: SttProviderName) => {
    const providers: FakeProvider[] = [];
    let name = first;
    const service = createSttService({
      createProvider: () => {
        const provider = new FakeProvider();
        providers.push(provider);
        return provider;
      },
      getKey: () => '',
      hasKey: () => true,
      language: () => 'ru',
      provider: () => name,
    });
    service.setSourceActive('teacher', true);
    providers[0]!.cb.onState({ status: 'open' });
    return { service, providers, change: (next: SttProviderName) => { name = next; service.keysChanged(); } };
  };
  const frame = (i: number) => ({ pcm: new Int16Array(FRAME_SAMPLES).fill(7), ts: i * FRAME_MS });
  const speak = (service: ReturnType<typeof createSttService>, from: number, count: number) => {
    for (let i = from; i < from + count; i++) service.push('teacher', frame(i));
  };

  it.each([['gigaam', 'deepgram'], ['gigaam', 'openai'], ['whisper', 'deepgram'], ['whisper', 'openai']] as const)('%s → %s: записанное при обещании «звук не уходит» новому провайдеру не отправляется и считается потерянным', async (from, to) => {
    const { service, providers, change } = make(from);
    speak(service, 0, FRAMES_PER_SEC * 3);
    providers[0]!.cb.onConfirmed(FRAMES_PER_SEC * FRAME_SAMPLES);
    change(to);
    providers[1]!.cb.onState({ status: 'open' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(providers[1]!.sent).toHaveLength(0);
    expect(service.ringSeconds('teacher')).toBe(0);
    // Из 3 с речи подтверждена секунда; округление вверх на неполных кадрах.
    expect(service.state().teacher.lostSec).toBeGreaterThanOrEqual(2);
    expect(service.state().teacher.lostSec).toBeLessThanOrEqual(3);
    speak(service, FRAMES_PER_SEC * 3, 5);
    expect(providers[1]!.sent).toHaveLength(5);
  });

  it('кадры, что ждали загрузки модели и ещё никуда не ушли, тоже не переходят в облако', async () => {
    const providers: FakeProvider[] = [];
    let name: SttProviderName = 'gigaam';
    const service = createSttService({
      createProvider: () => {
        const provider = new FakeProvider();
        providers.push(provider);
        return provider;
      },
      getKey: () => '',
      hasKey: () => true,
      language: () => 'ru',
      provider: () => name,
    });
    service.setSourceActive('teacher', true);
    speak(service, 0, 20);
    name = 'deepgram';
    service.keysChanged();
    providers[1]!.cb.onState({ status: 'open' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(providers[1]!.sent).toHaveLength(0);
  });

  it.each([['deepgram', 'gigaam'], ['openai', 'gigaam'], ['deepgram', 'openai'], ['gigaam', 'whisper'], ['gigaam', 'gigaam']] as const)('%s → %s: кольцо сохраняется и уходит заново', async (from, to) => {
    const { service, providers, change } = make(from);
    speak(service, 0, 20);
    change(to);
    providers[1]!.cb.onState({ status: 'open' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(providers[1]!.sent).toHaveLength(20);
    expect(service.state().teacher.lostSec).toBe(0);
  });
});
