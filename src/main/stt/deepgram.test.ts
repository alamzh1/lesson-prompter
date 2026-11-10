import { afterEach, describe, expect, it, vi } from 'vitest';
import { FRAME_SAMPLES, SAMPLE_RATE } from '../../shared/audio';
import type { SttEvent, SttLanguage } from '../../shared/stt';
import { startFakeDeepgram, type FakeConnection, type FakeDeepgram } from '../../../e2e/fake-deepgram';
import { connectionError, createDeepgramProvider, deepgramUrl, LEAD_IN_SAMPLES, resolveSttBase } from './deepgram';
import { createSttService } from './stt-service';
import type { SttConnectionState, SttProvider } from './stt-provider';

const KEY = 'dg-secret-value-123';
const LEAD_IN_BYTES = LEAD_IN_SAMPLES * 2;
const FRAME_SEC = FRAME_SAMPLES / SAMPLE_RATE;

let fake: FakeDeepgram | null = null;
let provider: SttProvider | null = null;

afterEach(async () => {
  await provider?.stop();
  provider = null;
  await fake?.close();
  fake = null;
  vi.restoreAllMocks();
});

const until = async (check: () => boolean, ms = 3000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error('не дождались условия');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

async function connect(options: Parameters<typeof createDeepgramProvider>[0] extends infer O ? Partial<O> : never = {}, language: SttLanguage = 'ru') {
  fake ??= await startFakeDeepgram();
  const partials: SttEvent[] = [];
  const finals: SttEvent[] = [];
  const states: SttConnectionState[] = [];
  const confirmed: number[] = [];
  const created = createDeepgramProvider({ baseUrl: fake.url, ...options });
  provider = created;
  created.start(
    { source: 'student', language, apiKey: KEY },
    {
      onPartial: (e) => partials.push(e),
      onFinal: (e) => finals.push(e),
      onState: (s) => states.push(s),
      onConfirmed: (n) => confirmed.push(n),
    },
  );
  return { provider: created, partials, finals, states, confirmed, fake };
}

async function connected(options: Parameters<typeof connect>[0] = {}, language?: SttLanguage) {
  const t = await connect(options, language);
  await until(() => t.states.some((s) => s.status === 'open'));
  await until(() => t.fake.connections.length > 0);
  return { ...t, conn: t.fake.connections.at(-1) as FakeConnection };
}

const frame = (fill: number, ts = 1000) => ({ pcm: new Int16Array(FRAME_SAMPLES).fill(fill), ts });

describe('словарь профиля', () => {
  it('термины уходят повторяющимся параметром keyterm; без словаря параметра нет', () => {
    const url = new URL(deepgramUrl('wss://x.example', 'ru', ['дробь', 'общий знаменатель']));
    expect(url.searchParams.getAll('keyterm')).toEqual(['дробь', 'общий знаменатель']);
    expect(new URL(deepgramUrl('wss://x.example', 'ru')).searchParams.has('keyterm')).toBe(false);
  });
});

describe('адрес и параметры', () => {
  it('рукопожатие: хост и путь, PCM 16 кГц, interim_results, endpointing; ключ только в заголовке Authorization', async () => {
    const t = await connected();
    const { params, url, headers } = t.conn;
    expect(url.startsWith('/v1/listen?')).toBe(true);
    expect(Object.fromEntries(params)).toMatchObject({
      model: 'nova-3',
      language: 'ru',
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      endpointing: '300',
      utterance_end_ms: '1000',
      smart_format: 'true',
    });
    expect(headers.authorization).toBe(`Token ${KEY}`);
    expect(url).not.toContain(KEY);
    expect(headers['sec-websocket-protocol']).toBeUndefined();
  });

  it.each([
    ['ru', 'ru', '300'],
    ['en', 'en', '300'],
    // Автоопределение у Deepgram — language=multi, и для него рекомендован endpointing=100.
    ['auto', 'multi', '100'],
  ] as const)('язык %s → language=%s, endpointing=%s', (language, code, endpointing) => {
    const url = new URL(deepgramUrl('wss://api.deepgram.com', language));
    expect(url.host).toBe('api.deepgram.com');
    expect(url.searchParams.get('language')).toBe(code);
    expect(url.searchParams.get('endpointing')).toBe(endpointing);
  });

  it('LP_STT_BASE работает только при LP_E2E=1, не в упаковке и только на 127.0.0.1', () => {
    const real = 'wss://api.deepgram.com';
    const local = 'ws://127.0.0.1:5555';
    expect(resolveSttBase({}, false)).toBe(real);
    expect(resolveSttBase({ LP_STT_BASE: local }, false)).toBe(real);
    expect(resolveSttBase({ LP_E2E: '1', LP_STT_BASE: local }, true)).toBe(real);
    expect(resolveSttBase({ LP_E2E: '1', LP_STT_BASE: local }, false)).toBe(local);
    expect(resolveSttBase({ LP_E2E: '1', LP_STT_BASE: 'ws://evil.example:80' }, false)).toBe(real);
    expect(resolveSttBase({ LP_E2E: '1', LP_STT_BASE: 'https://127.0.0.1:1' }, false)).toBe(real);
    expect(resolveSttBase({ LP_E2E: '1', LP_STT_BASE: 'мусор' }, false)).toBe(real);
  });
});

describe('поток', () => {
  it('звук уходит как есть: двоичные кадры подряд после короткой тишины, с которой начинается соединение', async () => {
    const t = await connected();
    expect(t.provider.send(frame(11))).toBe(true);
    expect(t.provider.send(frame(22))).toBe(true);
    await until(() => t.conn.audio().length >= LEAD_IN_BYTES + FRAME_SAMPLES * 4);
    const audio = t.conn.audio();
    expect(audio.subarray(0, LEAD_IN_BYTES).every((b) => b === 0)).toBe(true);
    const pcm = new Int16Array(audio.buffer, audio.byteOffset + LEAD_IN_BYTES, FRAME_SAMPLES * 2);
    expect(pcm[0]).toBe(11);
    expect(pcm[FRAME_SAMPLES - 1]).toBe(11);
    expect(pcm[FRAME_SAMPLES]).toBe(22);
  });

  it('до открытия соединения кадр не принимается: остаётся у сервиса', async () => {
    const t = await connect();
    expect(t.provider.send(frame(1))).toBe(false);
  });

  it('interim — partial, накопленный текст; is_final без speech_final — ещё partial; speech_final — final с тем же id', async () => {
    const t = await connected();
    t.conn.results('привет');
    await until(() => t.partials.length === 1);
    t.conn.results('привет как');
    await until(() => t.partials.length === 2);
    t.conn.results('Привет, как', { isFinal: true, start: 0, duration: 1 });
    await until(() => t.partials.length === 3);
    t.conn.results('дела', { start: 1, duration: 0.5 });
    await until(() => t.partials.length === 4);
    expect(t.partials.map((p) => p.text)).toEqual(['привет', 'привет как', 'Привет, как', 'Привет, как дела']);
    expect(t.finals).toEqual([]);
    t.conn.results('дела?', { isFinal: true, speechFinal: true, start: 1, duration: 0.5 });
    await until(() => t.finals.length === 1);
    expect(t.finals[0]!.text).toBe('Привет, как дела?');
    expect(t.finals[0]!.speaker).toBe('student');
    expect(new Set([...t.partials, ...t.finals].map((e) => e.id)).size).toBe(1);
  });

  it('следующая реплика — новый id', async () => {
    const t = await connected();
    t.conn.results('раз', { isFinal: true, speechFinal: true });
    await until(() => t.finals.length === 1);
    t.conn.results('два', { isFinal: true, speechFinal: true });
    await until(() => t.finals.length === 2);
    expect(t.finals[0]!.id).not.toBe(t.finals[1]!.id);
  });

  it('ответ на Finalize закрывает реплику; пустой тоже, если есть что закрывать', async () => {
    const t = await connected();
    t.conn.results('раз');
    await until(() => t.partials.length === 1);
    t.provider.finalize();
    await until(() => t.conn.controls.some((c) => c.type === 'Finalize'));
    t.conn.results('Раз.', { isFinal: true, fromFinalize: true });
    await until(() => t.finals.length === 1);
    expect(t.finals[0]!.text).toBe('Раз.');
    t.conn.results('два');
    await until(() => t.partials.length === 2);
    t.conn.results('', { isFinal: true, fromFinalize: true });
    await until(() => t.finals.length === 2);
    expect(t.finals[1]!.text).toBe('два');
  });

  it('UtteranceEnd закрывает реплику, когда speech_final не было', async () => {
    const t = await connected();
    t.conn.results('раз', { isFinal: true });
    await until(() => t.partials.length === 1);
    t.conn.send({ type: 'UtteranceEnd', channel: [0, 1], last_word_end: 1 });
    await until(() => t.finals.length === 1);
    expect(t.finals[0]!.text).toBe('раз');
  });

  it('пустой interim и UtteranceEnd без реплики ничего не создают; мусор и чужие сообщения не роняют', async () => {
    const t = await connected();
    t.conn.results('');
    t.conn.results('', { isFinal: true, speechFinal: true });
    t.conn.send({ type: 'UtteranceEnd', channel: [0, 1], last_word_end: 1 });
    t.conn.send({ type: 'Metadata', request_id: 'x' });
    t.conn.send({ type: 'Results' });
    t.conn.send({ type: 'Results', channel: { alternatives: [] }, is_final: true });
    t.conn.socket.send('это не JSON');
    t.conn.send(null);
    t.conn.results('живой');
    await until(() => t.partials.length === 1);
    expect(t.partials[0]!.text).toBe('живой');
    expect(t.finals).toEqual([]);
  });

  it('время реплики — когда сказано, по кадру из её начала, а не когда пришёл ответ', async () => {
    const t = await connected();
    t.provider.send(frame(1, 5000));
    t.provider.send(frame(2, 6000));
    t.provider.send(frame(3, 7000));
    await until(() => t.conn.audio().length >= LEAD_IN_BYTES + FRAME_SAMPLES * 6);
    const lead = LEAD_IN_SAMPLES / SAMPLE_RATE;
    t.conn.results('второй кадр', { start: lead + FRAME_SEC + 0.001, duration: FRAME_SEC });
    await until(() => t.partials.length === 1);
    expect(t.partials[0]!.ts).toBe(6000);
  });

  it('подтверждает звук только по is_final и без учёта начальной тишины', async () => {
    const t = await connected();
    const lead = LEAD_IN_SAMPLES / SAMPLE_RATE;
    t.conn.results('раз', { start: lead, duration: 1 });
    t.conn.results('раз', { isFinal: true, start: lead, duration: 1 });
    await until(() => t.confirmed.length === 1);
    expect(t.confirmed).toEqual([SAMPLE_RATE]);
  });

  it('новая речь после Finalize без ответа — новая реплика, а не приклейка к старой', async () => {
    const t = await connected();
    t.provider.send(frame(1));
    t.conn.results('старая фраза', { start: 0, duration: 0.03 });
    await until(() => t.partials.length === 1);
    t.provider.finalize();
    t.provider.send(frame(2));
    await until(() => t.conn.audio().length >= LEAD_IN_BYTES + FRAME_SAMPLES * 4);
    t.conn.results('новая фраза', { start: LEAD_IN_SAMPLES / SAMPLE_RATE + FRAME_SEC, duration: FRAME_SEC });
    await until(() => t.partials.length === 2);
    expect(t.partials[1]!.text).toBe('новая фраза');
    expect(t.partials[1]!.id).not.toBe(t.partials[0]!.id);
    expect(t.finals.map((f) => f.text)).toEqual(['старая фраза']);
  });

  it('реплика без конца не растёт бесконечно: длинная закрывается и начинается новая', async () => {
    const t = await connected();
    const chunk = 'слово '.repeat(200).trim();
    for (let i = 0; i < 5; i++) t.conn.results(chunk, { isFinal: true, start: i, duration: 1 });
    await until(() => t.finals.length >= 1);
    expect(t.finals[0]!.text.length).toBeLessThan(chunk.length * 3);
  });
});

describe('живучесть соединения', () => {
  it('без звука шлёт KeepAlive текстом, иначе сервис закрывает соединение через 10 с', async () => {
    const t = await connected({ keepAliveMs: 30 });
    await until(() => t.conn.controls.filter((c) => c.type === 'KeepAlive').length >= 2);
  });

  it('сервер завис и не отвечает на ping: соединение закрывается, а не висит молча', async () => {
    fake = await startFakeDeepgram({ autoPong: false });
    const t = await connected({ pingIntervalMs: 20, silentLimitMs: 100 });
    await until(() => t.states.some((s) => s.status === 'closed'));
    expect(t.states.at(-1)).toEqual({ status: 'closed' });
  });

  it('обрыв: сообщает о закрытии один раз; подтверждённая часть реплики не теряется', async () => {
    const t = await connected();
    t.conn.results('подтверждено', { isFinal: true });
    t.conn.results('ещё нет', { start: 1 });
    await until(() => t.partials.length === 2);
    t.conn.kill();
    await until(() => t.states.some((s) => s.status === 'closed'));
    expect(t.states.filter((s) => s.status === 'closed')).toHaveLength(1);
    expect(t.finals.map((f) => f.text)).toEqual(['подтверждено']);
  });

  it('stop: Finalize и CloseStream, ответ на Finalize успевает дойти', async () => {
    const t = await connected();
    t.conn.results('раз');
    await until(() => t.partials.length === 1);
    t.fake.onControl((conn, message) => {
      if (message.type === 'Finalize') conn.results('Раз!', { isFinal: true, fromFinalize: true });
    });
    await t.provider.stop();
    expect(t.conn.controls.map((c) => c.type)).toEqual(expect.arrayContaining(['Finalize', 'CloseStream']));
    expect(t.finals.map((f) => f.text)).toEqual(['Раз!']);
    expect(t.provider.send(frame(1))).toBe(false);
  });

  it('stop не ждёт зависший сервер дольше предела', async () => {
    fake = await startFakeDeepgram();
    const t = await connected({ stopWaitMs: 50 });
    t.conn.socket.removeAllListeners('message');
    const started = Date.now();
    await t.provider.stop();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('ошибки', () => {
  it.each([
    [401, 'bad-key', true],
    [403, 'bad-key', true],
    [402, 'no-funds', true],
    [400, 'bad-request', true],
    [429, 'rate-limited', false],
    [500, 'server', false],
    [503, 'server', false],
    [418, 'network', false],
  ] as const)('HTTP %i → %s, повтор бессмыслен: %s', (status, error, fatal) => {
    expect(connectionError(status)).toEqual({ error, fatal });
  });

  it.each([[401], [402], [429]])('рукопожатие %i: код ошибки в состоянии; ключ не попадает никуда, даже если сервер вернул его в ответе', async (status) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    fake = await startFakeDeepgram();
    fake.rejectNext({ status, body: `bad token ${KEY}` });
    const t = await connect();
    await until(() => t.states.length > 0);
    expect(t.states).toEqual([{ status: 'closed', ...connectionError(status) }]);
    const seen = JSON.stringify([t.states, t.partials, t.finals, spies.flatMap((s) => s.mock.calls)]);
    expect(seen).not.toContain(KEY);
  });

  it('сервера нет: закрытие с кодом сети, исключения наружу не вылетают', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const t = await connect({ baseUrl: 'ws://127.0.0.1:1' });
    await until(() => t.states.length > 0);
    expect(t.states).toEqual([{ status: 'closed', error: 'network' }]);
    expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(KEY);
  });

  it('разрыв посреди рукопожатия и закрытие сервером с кодом — без падения и без ключа в состоянии', async () => {
    const t = await connected();
    t.conn.socket.close(1011, `boom ${KEY}`);
    await until(() => t.states.some((s) => s.status === 'closed'));
    expect(JSON.stringify(t.states)).not.toContain(KEY);
  });
});

describe('против тестового сервера вместе с сервисом', () => {
  function service(fakeUrl: string) {
    const partials: (SttEvent & { at: number })[] = [];
    const finals: (SttEvent & { at: number })[] = [];
    const stt = createSttService({
      createProvider: () => createDeepgramProvider({ baseUrl: fakeUrl }),
      getKey: () => KEY,
      hasKey: () => true,
      language: () => 'ru',
    });
    stt.onPartial((e) => partials.push({ ...e, at: Date.now() }));
    stt.onFinal((e) => finals.push({ ...e, at: Date.now() }));
    return { stt, partials, finals };
  }

  it('сервер не прислал final: через ≤ 2 с после последнего кадра реплика закрыта', async () => {
    fake = await startFakeDeepgram();
    const s = service(fake.url);
    s.stt.setSourceActive('student', true);
    await until(() => s.stt.state().student.status === 'open');
    await until(() => fake!.connections.length === 1);
    s.stt.push('student', frame(1));
    fake.connections[0]!.results('без конца');
    await until(() => s.partials.length === 1);
    const stoppedAt = Date.now();
    await until(() => s.finals.length === 1, 2500);
    expect(s.finals[0]!.at - stoppedAt).toBeLessThanOrEqual(2000);
    expect(s.finals[0]!.text).toBe('без конца');
    expect(fake.connections[0]!.controls.map((c) => c.type)).toContain('Finalize');
    s.stt.dispose();
  });

  it('сервер медленный: partial через 700 мс и final через 1,5 с доходят, реплика одна', async () => {
    fake = await startFakeDeepgram();
    const s = service(fake.url);
    s.stt.setSourceActive('teacher', true);
    await until(() => s.stt.state().teacher.status === 'open');
    await until(() => fake!.connections.length === 1);
    s.stt.push('teacher', frame(1));
    await new Promise((r) => setTimeout(r, 700));
    fake.connections[0]!.results('медленно');
    await until(() => s.partials.length === 1);
    await new Promise((r) => setTimeout(r, 800));
    fake.connections[0]!.results('Медленно.', { isFinal: true, speechFinal: true });
    await until(() => s.finals.some((f) => f.text === 'Медленно.'));
    expect(new Set(s.finals.map((f) => f.id)).size).toBe(1);
    s.stt.dispose();
  });

  it('обрыв и восстановление: всё неподтверждённое приходит заново, кадр в кадр, по порядку', async () => {
    fake = await startFakeDeepgram();
    const s = service(fake.url);
    s.stt.setSourceActive('student', true);
    await until(() => s.stt.state().student.status === 'open');
    await until(() => fake!.connections.length === 1);
    s.stt.push('student', frame(1));
    s.stt.push('student', frame(2));
    await until(() => fake!.connections[0]!.audio().length >= LEAD_IN_BYTES + FRAME_SAMPLES * 4);
    fake.setDown(true);
    fake.connections[0]!.kill();
    await until(() => s.stt.state().student.status === 'retrying');
    s.stt.push('student', frame(3));
    s.stt.push('student', frame(4));
    fake.setDown(false);
    await until(() => fake!.connections.length === 2, 5000);
    await until(() => fake!.connections[1]!.audio().length >= LEAD_IN_BYTES + FRAME_SAMPLES * 8);
    const audio = fake.connections[1]!.audio();
    const pcm = new Int16Array(audio.buffer, audio.byteOffset + LEAD_IN_BYTES, FRAME_SAMPLES * 4);
    expect([pcm[0], pcm[FRAME_SAMPLES], pcm[FRAME_SAMPLES * 2], pcm[FRAME_SAMPLES * 3]]).toEqual([1, 2, 3, 4]);
    s.stt.dispose();
  });

  it('429 на переподключении: сервис ждёт и потом восстанавливается', async () => {
    fake = await startFakeDeepgram();
    fake.rejectNext({ status: 429 });
    const s = service(fake.url);
    s.stt.setSourceActive('student', true);
    await until(() => s.stt.state().student.error === 'rate-limited');
    await until(() => s.stt.state().student.status === 'open', 4000);
    expect(s.stt.state().student.error).toBeUndefined();
    s.stt.dispose();
  });
});
