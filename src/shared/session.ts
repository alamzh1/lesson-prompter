export const AUTO_HINT_COOLDOWN_MS = 30_000;
/** §6.4 ТЗ считает 20 подсказок за урок. Больше этого за сеанс автоматика сама не тратит: дальше только по нажатию. */
export const AUTO_HINT_SESSION_LIMIT = 30;

export type CompactPanel = 'bar' | 'preview' | 'answer';

/** Сеанс живёт в main: падение интерфейса его не трогает, а перезапущенный интерфейс читает состояние заново. */
export interface SessionState {
  active: boolean;
  /** Окно сейчас полоска. Сеанс может идти и в развёрнутом окне. */
  compact: boolean;
  answerOpen: boolean;
  /** Автоподсказки на этот сеанс кончились: дальше только по нажатию. */
  autoHintLimitReached: boolean;
}

export interface CostState {
  requests: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  speechSeconds: number;
  llmUsd: number;
  speechUsd: number;
  totalUsd: number;
  /** Была модель без известной цены: итог занижен. */
  unpriced: boolean;
}
