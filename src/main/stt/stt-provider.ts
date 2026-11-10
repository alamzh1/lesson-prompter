import type { AudioSource } from '../../shared/audio';
import type { SttErrorCode, SttEvent, SttLanguage } from '../../shared/stt';

export interface SttConfig {
  source: AudioSource;
  language: SttLanguage;
  apiKey: string;
  /** Термины профиля. Провайдер берёт их, если умеет: остальные игнорируют. */
  vocabulary?: string[];
}

export interface SttFrame {
  pcm: Int16Array;
  ts: number;
}

export type SttConnectionState =
  | { status: 'open' }
  /** fatal — повторять бессмысленно, пока пользователь не поменяет ключ или баланс. */
  | { status: 'closed'; error?: SttErrorCode; fatal?: boolean };

export interface SttCallbacks {
  /** text — вся реплика на этот момент, а не прибавка. */
  onPartial(event: SttEvent): void;
  onFinal(event: SttEvent): void;
  onState(state: SttConnectionState): void;
  /** Сервер окончательно разобрал столько отсчётов этого соединения: повторно их слать не нужно. */
  onConfirmed(samples: number): void;
}

/** Одно соединение одного источника. Экземпляр одноразовый: новое соединение — новый экземпляр. */
export interface SttProvider {
  /** Движок на этом компьютере: буфер догоняется без ограничения темпа, предел темпа — правило облачного сервиса. */
  unpaced?: boolean;
  start(config: SttConfig, callbacks: SttCallbacks): void;
  /** false — кадр не принят (нет связи или очередь сокета полна), он остаётся у вызывающего. */
  send(frame: SttFrame): boolean;
  /** Речь кончилась: отдать всё распознанное. Ответа может и не быть. */
  finalize(): void;
  stop(): Promise<void>;
}
