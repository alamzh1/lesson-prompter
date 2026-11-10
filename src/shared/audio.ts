// Типы и константы звука. Без Electron: общие для main, интерфейса и окна захвата.

export const SAMPLE_RATE = 16000;
/** 32 мс: ровно столько принимает Silero VAD на 16 кГц. */
export const FRAME_SAMPLES = 512;

export type AudioSource = 'teacher' | 'student';
export type AudioPhase = 'off' | 'starting' | 'listening' | 'reconnecting' | 'error';
/** Только код: текст строит интерфейс. */
export type AudioErrorCode =
  | 'mic-denied'
  | 'mic-missing'
  | 'mic-lost'
  | 'mic-failed'
  | 'screen-denied'
  | 'system-unavailable'
  | 'system-failed'
  | 'vad-failed';

export interface AudioSourceState {
  status: 'off' | 'starting' | 'listening' | 'error';
  error?: AudioErrorCode;
}

export interface AudioState {
  phase: AudioPhase;
  teacher: AudioSourceState;
  student: AudioSourceState;
}

export interface AudioDevice {
  id: string;
  label: string;
}

export interface AudioLevel {
  source: AudioSource;
  level: number; // 0–1
}

export interface AudioStartOptions {
  micId?: string;
  system: boolean;
  /** Запасной путь: устройство вроде BlackHole вместо системного захвата. */
  systemDeviceId?: string;
}

/** Каналы окна захвата. Отдельно от IpcChannel: интерфейсу они недоступны. */
export const CaptureChannel = {
  command: 'audio-capture:command',
  reply: 'audio-capture:reply',
  pcm: 'audio-capture:pcm',
  ended: 'audio-capture:ended',
} as const;

export type CaptureCommand =
  | { id: number; type: 'list' }
  | { id: number; type: 'start-device'; source: AudioSource; deviceId?: string }
  | { id: number; type: 'start-loopback'; source: AudioSource }
  | { id: number; type: 'stop' };

export interface CaptureReply {
  id: number;
  devices?: AudioDevice[];
  /** Имя ошибки браузера (NotAllowedError…), если команда не удалась. */
  errorName?: string;
}

/** Чем кончился отказ захвата. Устройство ученика (BlackHole) — тоже устройство, но без него молчит не микрофон. */
export function captureErrorCode(source: AudioSource, kind: 'device' | 'loopback', errorName: string): AudioErrorCode {
  const denied = errorName === 'NotAllowedError' || errorName === 'SecurityError';
  if (kind === 'loopback' || source === 'student') return denied ? 'screen-denied' : 'system-failed';
  if (denied) return 'mic-denied';
  if (errorName === 'NotFoundError' || errorName === 'OverconstrainedError') return 'mic-missing';
  return 'mic-failed';
}
