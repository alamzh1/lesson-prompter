import type { AudioPhase } from '../shared/audio';
import type { InterviewAnswer } from '../shared/ipc';
import type { AnswerSource } from '../shared/answer-source';
import { gigaamHotwords } from '../shared/gigaam';
import { sttIsLocal, sttStreams, type SttProviderName } from '../shared/stt';
import { hintErrorText, sttProviderName, strings } from './strings';

export interface StatusInput {
  /** Последний ответ сеанса; null — ответов не было. */
  answer: Pick<InterviewAnswer, 'status' | 'text' | 'error'> | null;
  /** Готовая подпись режима сквозных кликов или null, если он выключен. */
  clickThroughText: string | null;
  toast: string | null;
  /** Фаза записи; null — состояние ещё не пришло. */
  phase: AudioPhase | null;
  /** Выбранный движок: у локального «переподключение» значит перезапуск, а не связь. */
  provider?: SttProviderName | undefined;
  /** Источник ответа: в тексте ошибки его имя. */
  source?: AnswerSource | undefined;
}

/**
 * Одно сообщение строки статуса. Приоритет: сквозные клики, тост, «Думаю…»/«Отвечаю…»/ошибка ответа,
 * затем запись («Слушаю…» или переподключение), затем итог последнего ответа.
 */
export function statusText({ answer, clickThroughText, toast, phase, provider, source }: StatusInput): string {
  if (clickThroughText) return clickThroughText;
  if (toast) return toast;
  switch (answer?.status) {
    case 'streaming':
      // Первого куска ещё нет — модель думает или идёт снимок.
      return answer.text === '' ? strings.chat.thinking : strings.chat.streaming;
    case 'error':
      return answer.error ? hintErrorText({ code: answer.error }, source) : '';
    default:
  }
  if (phase === 'reconnecting') return provider && sttIsLocal(provider) ? strings.stt.engineRestarting : strings.audio.phase.reconnecting;
  if (phase === 'listening') return strings.chat.listening;
  switch (answer?.status) {
    case 'cancelled':
      return strings.chat.cancelled;
    case 'done':
      return strings.chat.ready;
    default:
      return '';
  }
}

/** Что сказать перед проверкой звука: у облачного провайдера фрагмент уходит наружу, у локального — нет. */
export function soundTestNotice(provider: SttProviderName): string | null {
  return sttIsLocal(provider) ? null : strings.settings.soundTestCloud;
}

/** Напоминание первого запуска: куда идёт речь при выбранном движке. */
export function speechNotice(provider: SttProviderName): string {
  return sttIsLocal(provider) ? strings.welcome.speechLocal : strings.welcome.speechCloud(sttProviderName(provider));
}

export function listenTip(provider: SttProviderName): string {
  return sttIsLocal(provider) ? strings.audio.listenTipLocal : strings.audio.listenTipCloud(sttProviderName(provider));
}

/** Пустая лента: движок без потока не должен обещать текст во время речи. */
export function transcriptEmptyText(provider: SttProviderName): string {
  return sttStreams(provider) ? strings.stt.empty : strings.stt.emptyPhrases;
}

/** Что выбранный движок делает со словарём. skipped — термины, которых он применить не может. */
export function vocabularyNote(provider: SttProviderName, terms: readonly string[]): string {
  const base = strings.settings.vocabularyNotes[provider];
  if (provider !== 'gigaam') return base;
  const { skipped } = gigaamHotwords(terms);
  return skipped.length > 0 ? `${base} ${strings.settings.vocabularySkipped(skipped.join(', '))}` : base;
}
