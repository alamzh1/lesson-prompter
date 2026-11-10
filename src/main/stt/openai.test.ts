import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FRAME_SAMPLES } from '../../shared/audio';
import type { SttEvent } from '../../shared/stt';
import { SttFailure } from './batch-provider';
import { createOpenAiProvider, createOpenAiTranscriber, OPENAI_BASE, resolveOpenAiBase } from './openai';
import { pcmToWav } from './wav';

const KEY = 'sk-test-secret-9911';
let server: Server | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

interface Seen {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
async function fakeOpenAi(reply: { status: number; body: string }): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: Buffer.concat(parts) });
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}
const wav = () => pcmToWav(new Int16Array(FRAME_SAMPLES * 10).fill(7), 16000);
/** Поле multipart по имени: значение между заголовком части и границей. */
const fields = (body: Buffer, name: string): string[] => {
  const text = body.toString('latin1');
  return [...text.matchAll(new RegExp(`name="${name.replace(/[[\]]/g, '\\$&')}"\\r\\n\\r\\n([^\\r]*)\\r\\n`, 'g'))].map((m) => m[1]!);
};

describe('адрес', () => {
  it('в обычной работе зашит; подмена только при LP_E2E, без упаковки и на 127.0.0.1', () => {
    expect(resolveOpenAiBase({}, false)).toBe(OPENAI_BASE);
    expect(resolveOpenAiBase({ LP_OPENAI_BASE: 'http://127.0.0.1:9' }, false)).toBe(OPENAI_BASE);
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://127.0.0.1:9' }, true)).toBe(OPENAI_BASE);
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://evil.example:9' }, false)).toBe(OPENAI_BASE);
    expect(resolveOpenAiBase({ LP_E2E: '1', LP_OPENAI_BASE: 'http://127.0.0.1:9' }, false)).toBe('http://127.0.0.1:9');
  });
});

describe('запрос распознавания', () => {
  it('multipart на /v1/audio/transcriptions: модель gpt-transcribe, язык, термины keywords[], WAV; ключ только в заголовке', async () => {
    const { base, seen } = await fakeOpenAi({ status: 200, body: JSON.stringify({ text: ' Здравствуйте ' }) });
    const text = await createOpenAiTranscriber(base, KEY).transcribe(wav(), { language: 'ru', vocabulary: ['дробь', 'знаменатель'] });
    expect(text).toBe('Здравствуйте');
    const request = seen[0]!;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/v1/audio/transcriptions');
    expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.body.toString('latin1')).not.toContain(KEY);
    expect(fields(request.body, 'model')).toEqual(['gpt-transcribe']);
    expect(fields(request.body, 'response_format')).toEqual(['json']);
    expect(fields(request.body, 'language')).toEqual(['ru']);
    expect(fields(request.body, 'keywords[]')).toEqual(['дробь', 'знаменатель'].map((t) => Buffer.from(t).toString('latin1')));
    expect(request.body.toString('latin1')).toContain('filename="audio.wav"');
    expect(request.body.includes(Buffer.from('RIFF'))).toBe(true);
  });

  it('язык «авто» — без language; без словаря — без keywords', async () => {
    const { base, seen } = await fakeOpenAi({ status: 200, body: '{"text":"ok"}' });
    await createOpenAiTranscriber(base, KEY).transcribe(wav(), { language: 'auto', vocabulary: [] });
    expect(fields(seen[0]!.body, 'language')).toEqual([]);
    expect(fields(seen[0]!.body, 'keywords[]')).toEqual([]);
  });

  it.each([
    [401, 'bad-key', true],
    [402, 'no-funds', true],
    [429, 'rate-limited', false],
    [500, 'server', false],
  ])('ответ %i — код %s, текст ответа не попадает в ошибку', async (status, code, fatal) => {
    const { base } = await fakeOpenAi({ status, body: JSON.stringify({ error: { message: `ключ ${KEY} неверен` } }) });
    const error = await createOpenAiTranscriber(base, KEY)
      .transcribe(wav(), { language: 'ru', vocabulary: [] })
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SttFailure);
    expect(error).toMatchObject({ code, fatal });
    expect(String((error as Error).message)).not.toContain(KEY);
  });

  it('не следует перенаправлению на другой хост', async () => {
    server = createServer((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/steal' });
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await expect(createOpenAiTranscriber(base, KEY).transcribe(wav(), { language: 'ru', vocabulary: [] })).rejects.toBeInstanceOf(Error);
  });
});

describe('провайдер целиком', () => {
  it('кадры → finalize → реплика с текстом сервера', async () => {
    const { base, seen } = await fakeOpenAi({ status: 200, body: '{"text":"Привет"}' });
    const provider = createOpenAiProvider({ baseUrl: base });
    const finals: SttEvent[] = [];
    provider.start({ source: 'teacher', language: 'en', apiKey: KEY, vocabulary: ['x'] }, { onPartial: () => undefined, onFinal: (e) => finals.push(e), onState: () => undefined, onConfirmed: () => undefined });
    for (let i = 0; i < 20; i++) provider.send({ pcm: new Int16Array(FRAME_SAMPLES).fill(3), ts: 1000 + i * 32 });
    provider.finalize();
    await provider.stop();
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ text: 'Привет', speaker: 'teacher' });
    expect(fields(seen[0]!.body, 'language')).toEqual(['en']);
  });
});
