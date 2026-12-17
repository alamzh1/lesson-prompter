export type CompactPanel = 'bar' | 'preview' | 'answer';

/** Сеанс живёт в main: падение интерфейса его не трогает, а перезапущенный интерфейс читает состояние заново. */
export interface SessionState {
  active: boolean;
  /** Окно сейчас полоска. Сеанс может идти и в развёрнутом окне. */
  compact: boolean;
  answerOpen: boolean;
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
