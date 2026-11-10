import { MODELS } from '../../shared/llm';
import type { CostState } from '../../shared/session';
import { STT_PRICE_BY_PROVIDER, type SttLanguage, type SttProviderName } from '../../shared/stt';
import type { LlmUsage } from '../hints/llm-provider';

export interface CostMeter {
  addUsage(model: string, usage: LlmUsage): void;
  addSpeech(seconds: number, language: SttLanguage, provider?: SttProviderName): void;
  state(): CostState;
  reset(): void;
}

const empty = (): CostState => ({ requests: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, speechSeconds: 0, llmUsd: 0, speechUsd: 0, totalUsd: 0, unpriced: false });

/** Только в памяти. Ответы — по usage сервера, речь — оценка по секундам, ушедшим на распознавание. */
export function createCostMeter(): CostMeter {
  let cost = empty();
  return {
    addUsage(model, usage) {
      cost.requests++;
      cost.inputTokens += usage.inputTokens;
      cost.cacheWriteTokens += usage.cacheWriteTokens;
      cost.cacheReadTokens += usage.cacheReadTokens;
      cost.outputTokens += usage.outputTokens;
      const price = MODELS.find((m) => m.id === model)?.price;
      if (!price) {
        cost.unpriced = true;
        return;
      }
      cost.llmUsd += (usage.inputTokens * price.input + usage.cacheWriteTokens * price.cacheWrite + usage.cacheReadTokens * price.cacheRead + usage.outputTokens * price.output) / 1_000_000;
    },
    addSpeech(seconds, language, provider = 'deepgram') {
      cost.speechSeconds += seconds;
      cost.speechUsd += (seconds / 60) * STT_PRICE_BY_PROVIDER[provider](language);
    },
    state: () => ({ ...cost, totalUsd: cost.llmUsd + cost.speechUsd }),
    reset() {
      cost = empty();
    },
  };
}
