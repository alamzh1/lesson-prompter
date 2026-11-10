import { describe, expect, it } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import type { SttEvent, SttLanguage } from '../../shared/stt';
import { gigaamHotwords } from '../../shared/gigaam';
import { SttFailure } from './batch-provider';
import { createGigaamProvider } from './gigaam';
import type { GigaamEngine } from './gigaam-engine';
import { gigaamRecognizerConfig } from './gigaam-recognizer';
import type { SttConnectionState } from './stt-provider';

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function fakeEngine(over: Partial<GigaamEngine> = {}) {
  const calls: { samples: number; hotwords: string }[] = [];
  const counts = { acquire: 0, release: 0 };
  const engine: GigaamEngine = {
    acquire: async () => {
      counts.acquire++;
    },
    release: () => {
      counts.release++;
    },
    transcribe: async (pcm, hotwords) => {
      calls.push({ samples: pcm.length, hotwords });
      return ' здравствуйте ребята ';
    },
    onCrash: () => () => undefined,
    failing: () => false,
    resetFailures: () => undefined,
    running: () => true,
    pid: () => 1,
    dispose: () => undefined,
    ...over,
  };
  return { engine, calls, counts };
}

function start(o: { engine: GigaamEngine; ready?: boolean; language?: SttLanguage; vocabulary?: string[] }) {
  const provider = createGigaamProvider({ engine: o.engine, modelReady: () => o.ready ?? true });
  const states: SttConnectionState[] = [];
  const finals: SttEvent[] = [];
  const partials: SttEvent[] = [];
  provider.start(
    { source: 'student', language: o.language ?? 'ru', apiKey: '', vocabulary: o.vocabulary ?? [] },
    { onPartial: (e) => partials.push(e), onFinal: (e) => finals.push(e), onState: (s) => states.push(s), onConfirmed: () => undefined },
  );
  return { provider, states, finals, partials };
}
const speak = (provider: ReturnType<typeof createGigaamProvider>, frames = 20) => {
  for (let i = 0; i < frames; i++) provider.send({ pcm: new Int16Array(FRAME_SAMPLES).fill(100), ts: 1000 + (i * FRAME_SAMPLES * 1000) / SAMPLE_RATE });
};

describe('GigaAM: провайдер', () => {
  it('нет модели: честный фатальный отказ, движок не поднимается, повторять бессмысленно', async () => {
    const { engine, counts } = fakeEngine();
    const { states } = start({ engine, ready: false });
    await settle();
    expect(states).toEqual([{ status: 'closed', error: 'model-missing', fatal: true }]);
    expect(counts.acquire).toBe(0);
  });

  it.each(['en', 'auto'] as const)('язык %s: отказ с понятным кодом вместо порчи текста, движок не поднимается', async (language) => {
    const { engine, counts } = fakeEngine();
    const { states } = start({ engine, language });
    await settle();
    expect(states).toEqual([{ status: 'closed', error: 'language-unsupported', fatal: true }]);
    expect(counts.acquire).toBe(0);
  });

  it('открыт только после загрузки модели: кадры до неё ждут в буфере сервиса', async () => {
    let done: () => void = () => undefined;
    const { engine } = fakeEngine({ acquire: () => new Promise((resolve) => (done = resolve)) });
    const { states } = start({ engine });
    await settle();
    expect(states).toEqual([]);
    done();
    await settle();
    expect(states).toEqual([{ status: 'open' }]);
  });

  it('фраза приходит целиком после конца речи: частичных результатов нет, текст обрезан', async () => {
    const { engine, calls } = fakeEngine();
    const { provider, finals, partials } = start({ engine });
    await settle();
    speak(provider);
    expect(calls).toHaveLength(0);
    provider.finalize();
    await settle();
    expect(calls[0]!.samples).toBe(20 * FRAME_SAMPLES);
    expect(finals.map((f) => f.text)).toEqual(['здравствуйте ребята']);
    expect(partials).toEqual([]);
  });

  it('длинная речь без пауз режется на 18 с: модель падает на 240 с и съедает 2 ГБ на 120 с', async () => {
    const { engine, calls } = fakeEngine();
    const { provider } = start({ engine });
    await settle();
    const frames = Math.ceil((19 * SAMPLE_RATE) / FRAME_SAMPLES);
    speak(provider, frames);
    await settle();
    expect(calls[0]!.samples / SAMPLE_RATE).toBeLessThanOrEqual(18.1);
    expect(calls[0]!.samples / SAMPLE_RATE).toBeGreaterThanOrEqual(17.9);
  });

  it('словарь уходит в движок буквами через пробел', async () => {
    const { engine, calls } = fakeEngine();
    const { provider } = start({ engine, vocabulary: ['Дробь'] });
    await settle();
    speak(provider);
    provider.finalize();
    await settle();
    expect(calls[0]!.hotwords).toBe('д р о б ь');
  });

  it('сбой движка: соединение закрыто как повторяемое, сервис перезапустит; модель не держится зря', async () => {
    const { engine, counts } = fakeEngine({
      transcribe: async () => {
        throw new SttFailure('engine-failed', false);
      },
    });
    const { provider, states } = start({ engine });
    await settle();
    speak(provider);
    provider.finalize();
    await settle();
    expect(states.at(-1)).toEqual({ status: 'closed', error: 'engine-failed', fatal: false });
    expect(counts.release).toBe(1);
  });

  it('движок упал между фразами: соединение закрыто сразу, не дожидаясь следующей фразы', async () => {
    let crash: (failure: SttFailure) => void = () => undefined;
    const unsubscribed: string[] = [];
    const { engine, counts } = fakeEngine({
      onCrash: (cb) => {
        crash = cb;
        return () => unsubscribed.push('снят');
      },
    });
    const { states } = start({ engine });
    await settle();
    expect(states).toEqual([{ status: 'open' }]);
    crash(new SttFailure('engine-failed', false));
    expect(states.at(-1)).toEqual({ status: 'closed', error: 'engine-failed', fatal: false });
    expect(counts.release).toBe(1);
    expect(unsubscribed).toEqual(['снят']);
  });

  it('движок исчерпал попытки: фатальный код доходит до сервиса, запасного движка нет', async () => {
    const { engine } = fakeEngine({
      acquire: async () => {
        throw new SttFailure('model-damaged', true);
      },
    });
    const { states } = start({ engine });
    await settle();
    expect(states).toEqual([{ status: 'closed', error: 'model-damaged', fatal: true }]);
  });

  it('сбой загрузки модели — тоже повторяемый', async () => {
    const { engine, counts } = fakeEngine({
      acquire: async () => {
        throw new SttFailure('engine-failed', false);
      },
    });
    const { states } = start({ engine });
    await settle();
    expect(states).toEqual([{ status: 'closed', error: 'engine-failed', fatal: false }]);
    expect(counts.release).toBe(1);
  });

  it('остановка отпускает движок один раз и дожидается идущей фразы', async () => {
    const { engine, counts, calls } = fakeEngine();
    const { provider, finals } = start({ engine });
    await settle();
    speak(provider);
    await provider.stop();
    await provider.stop();
    expect(calls).toHaveLength(1);
    expect(finals).toHaveLength(1);
    expect(counts.release).toBe(1);
  });

  it('буфер догоняется без ограничения темпа: предел 1,25 реального времени только у Deepgram', () => {
    const { engine } = fakeEngine();
    expect(createGigaamProvider({ engine, modelReady: () => true }).unpaced).toBe(true);
  });
});

describe('GigaAM: словарь и настройка движка', () => {
  it('термины идут буквами, ё — как е, составной термин — по словам', () => {
    expect(gigaamHotwords(['Пифагор']).hotwords).toBe('п и ф а г о р');
    expect(gigaamHotwords(['ёж']).skipped).toEqual(['ёж']);
    expect(gigaamHotwords(['Счёт']).hotwords).toBe('с ч е т');
    expect(gigaamHotwords(['теорема Пифагора']).hotwords).toBe('т е о р е м а/п и ф а г о р а');
  });

  it('латиницу и цифры движок применить не может: об этом можно честно сказать', () => {
    expect(gigaamHotwords(['Python', 'дробь', 'x2']).skipped).toEqual(['Python', 'x2']);
    expect(gigaamHotwords(['Python']).hotwords).toBe('');
  });

  it('настройка движка: поиск по лучам, умеренный вес словаря, внешних буферов нет в этой настройке', () => {
    const config = gigaamRecognizerConfig('/m', 2);
    expect(config).toMatchObject({ decodingMethod: 'modified_beam_search', maxActivePaths: 4, hotwordsScore: 0.6 });
    expect(config.modelConfig).toMatchObject({ modelType: 'nemo_transducer', numThreads: 2, tokens: '/m/tokens.txt' });
  });
});
