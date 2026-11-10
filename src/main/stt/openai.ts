import { SttFailure, createBatchProvider, type BatchTranscriber } from './batch-provider';
import { connectionError } from './deepgram';
import type { SttProvider } from './stt-provider';
import { journal } from '../journal';

export const OPENAI_BASE = 'https://api.openai.com';
/**
 * Рекомендованная OpenAI модель для записанной речи (документация сверена 3 ноября 2026):
 * принимает keywords[] и languages[]; whisper-1 и gpt-4o-*-transcribe объявлены устаревшими, отключение 26 февраля 2027.
 */
export const OPENAI_MODEL = 'gpt-transcribe';
const REQUEST_TIMEOUT_MS = 30_000;

/** Подставной адрес только в тестах: не в упаковке, при LP_E2E=1 и только на этой машине. */
export function resolveOpenAiBase(env: Record<string, string | undefined>, isPackaged: boolean): string {
  if (isPackaged || env.LP_E2E !== '1' || !env.LP_OPENAI_BASE) return OPENAI_BASE;
  try {
    const url = new URL(env.LP_OPENAI_BASE);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url.origin : OPENAI_BASE;
  } catch {
    return OPENAI_BASE;
  }
}

export function createOpenAiTranscriber(baseUrl: string, apiKey: string): BatchTranscriber {
  return {
    async transcribe(wav, context) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', OPENAI_MODEL);
      form.append('response_format', 'json');
      // «Авто»: язык не указываем, модель определяет сама.
      if (context.language === 'ru' || context.language === 'en') form.append('language', context.language);
      for (const term of context.vocabulary) form.append('keywords[]', term);
      let response: Response;
      try {
        // Ключ уходит только на свой хост: перенаправление не выполняется.
        response = await fetch(`${baseUrl}/v1/audio/transcriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        // Текст исключения мог бы содержать адрес и заголовки.
        throw new SttFailure('network', false);
      }
      if (!response.ok) {
        const { error, fatal } = connectionError(response.status);
        journal.warn('openai', `http-${response.status}`, error);
        throw new SttFailure(error, fatal);
      }
      try {
        const body = (await response.json()) as { text?: unknown };
        return typeof body.text === 'string' ? body.text.trim() : '';
      } catch {
        throw new SttFailure('server', false);
      }
    },
  };
}

export function createOpenAiProvider(options: { baseUrl: string }): SttProvider {
  let inner: SttProvider | null = null;
  return {
    start(config, callbacks) {
      inner = createBatchProvider(createOpenAiTranscriber(options.baseUrl, config.apiKey));
      inner.start(config, callbacks);
    },
    send: (frame) => inner?.send(frame) ?? false,
    finalize: () => inner?.finalize(),
    stop: () => inner?.stop() ?? Promise.resolve(),
  };
}
