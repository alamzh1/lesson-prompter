// Типы расшифровки. Без Electron: общие для main и интерфейса.
import type { AudioSource } from './audio';

export const STT_LANGUAGES = ['ru', 'en', 'auto'] as const;
export type SttLanguage = (typeof STT_LANGUAGES)[number];
export const DEFAULT_STT_LANGUAGE: SttLanguage = 'ru';

export function isSttLanguage(value: unknown): value is SttLanguage {
  return (STT_LANGUAGES as readonly unknown[]).includes(value);
}

/** Провайдеры расшифровки. gigaam и whisper — локальные движки без ключа. */
export const STT_PROVIDERS = ['gigaam', 'deepgram', 'openai', 'whisper'] as const;
export type SttProviderName = (typeof STT_PROVIDERS)[number];
/** Те, у кого есть ключ. */
export type SttKeyProvider = Exclude<SttProviderName, 'whisper' | 'gigaam'>;
export const DEFAULT_STT_PROVIDER: SttProviderName = 'gigaam';

/** Звук остаётся на компьютере. */
export function sttIsLocal(provider: SttProviderName): boolean {
  return provider === 'gigaam' || provider === 'whisper';
}

/** Текст появляется по ходу фразы. Остальные отдают фразу целиком после паузы. */
export function sttStreams(provider: SttProviderName): boolean {
  return provider === 'deepgram';
}

/** GigaAM понимает только русский: другой язык он не распознает, а исказит. */
export function sttLanguageMismatch(provider: SttProviderName, language: SttLanguage): boolean {
  return provider === 'gigaam' && language !== 'ru';
}

export function isSttProvider(value: unknown): value is SttProviderName {
  return (STT_PROVIDERS as readonly unknown[]).includes(value);
}
export function isSttKeyProvider(value: unknown): value is SttKeyProvider {
  return value === 'deepgram' || value === 'openai';
}

/** Реплика: partial и final приходят с одним id, final заменяет текст. ts — когда сказано, в мс. */
export interface SttEvent {
  id: string;
  speaker: AudioSource;
  text: string;
  ts: number;
}

/** Только код: ответ сервера, заголовки и текст исключений в сообщения не попадают. */
export type SttErrorCode = 'no-key' | 'bad-key' | 'no-funds' | 'rate-limited' | 'bad-request' | 'server' | 'network' | 'engine-missing' | 'model-missing' | 'engine-failed' | 'model-damaged' | 'language-unsupported';

export interface SttSourceState {
  status: 'off' | 'connecting' | 'open' | 'retrying' | 'error';
  error?: SttErrorCode;
  /** Через сколько секунд следующая попытка. */
  retryInSec?: number;
  /** Сколько секунд речи ждёт отправки. */
  bufferedSec: number;
  /** Сколько секунд речи потеряно с начала прослушивания: остаётся на виду и после остановки. */
  lostSec: number;
}

export interface SttState {
  provider: SttProviderName;
  /** Для локальных движков всегда true: ключ не нужен. Установлен ли движок, видно по ошибке источника. */
  hasKey: boolean;
  teacher: SttSourceState;
  student: SttSourceState;
}

/** С какого отставания отправка буфера считается переподключением, а не обычной работой. */
const CATCHING_UP_SEC = 1;

/** Статус «переподключение»: связи нет или ещё не догнали живую речь. */
export function sttDegraded(state: Pick<SttState, 'teacher' | 'student'>): boolean {
  return [state.teacher, state.student].some((s) => s.status === 'retrying' || (s.status === 'open' && s.bufferedSec >= CATCHING_UP_SEC));
}

/** Доллары за минуту звука без подписки: README, раздел «Модель и цены», сверено 3 ноября 2026. */
export const STT_PRICE_PER_MINUTE: Record<SttLanguage, number> = { ru: 0.0077, en: 0.0077, auto: 0.0092 };
/** OpenAI gpt-transcribe: 0,0045 $ за минуту, язык цену не меняет. Локальные движки бесплатны. */
export const STT_PRICE_BY_PROVIDER: Record<SttProviderName, (language: SttLanguage) => number> = {
  deepgram: (language) => STT_PRICE_PER_MINUTE[language],
  openai: () => 0.0045,
  whisper: () => 0,
  gigaam: () => 0,
};
