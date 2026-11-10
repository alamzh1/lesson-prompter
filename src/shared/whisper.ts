// Локальный whisper.cpp: движок и модель ставятся отдельно и только с согласия пользователя.
export interface WhisperModel {
  id: string;
  label: string;
  file: string;
  url: string;
  /** Контрольная сумма с Hugging Face (x-linked-etag), сверена 3 ноября 2026. */
  sha256: string;
  bytes: number;
}

const MODEL_BASE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const model = (id: string, label: string, sha256: string, bytes: number): WhisperModel => ({ id, label, file: `ggml-${id}.bin`, url: `${MODEL_BASE}/ggml-${id}.bin`, sha256, bytes });

export const WHISPER_MODELS: readonly WhisperModel[] = [
  model('tiny', 'tiny (75 МБ): быстрая, русский узнаёт хуже', 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21', 77_691_713),
  model('base', 'base (141 МБ): по умолчанию', '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe', 147_951_465),
  model('small', 'small (465 МБ): точнее, медленнее', '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b', 487_601_967),
];
export const DEFAULT_WHISPER_MODEL = 'base';

export function whisperModel(id: unknown): WhisperModel {
  return WHISPER_MODELS.find((m) => m.id === id) ?? (WHISPER_MODELS.find((m) => m.id === DEFAULT_WHISPER_MODEL) as WhisperModel);
}

/** Исходники движка: собираются на этом компьютере компилятором Command Line Tools. */
export const WHISPER_ENGINE = {
  version: '1.9.5',
  url: 'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.5.tar.gz',
  sha256: 'ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720',
  bytes: 9_626_464,
} as const;

export interface WhisperStatus {
  engine: boolean;
  model: boolean;
  modelId: string;
  /** Можно ли собрать движок здесь: macOS и Command Line Tools. Уже собранный или положенный вручную работает и без этого. */
  canBuild: boolean;
}

/** Что именно будет скачано: пользователь видит адреса и размеры до согласия. */
export interface WhisperPlan {
  status: WhisperStatus;
  engineUrl: string;
  engineBytes: number;
  modelUrl: string;
  modelBytes: number;
}

export interface WhisperInstallRequest {
  /** Адрес, который пользователь видел и принял. Нет поля — движок не ставится. */
  engineUrl?: string;
  modelUrl?: string;
}

export type WhisperInstallError = 'not-consented' | 'busy' | 'unsupported' | 'no-compiler' | 'download-failed' | 'checksum' | 'build-failed';

export interface WhisperInstallResult {
  ok: boolean;
  error?: WhisperInstallError;
  status: WhisperStatus;
}

export interface WhisperProgress {
  step: 'engine-download' | 'engine-build' | 'model-download';
  done: number;
  total: number;
}
