import { describe, expect, it } from 'vitest';
import { isOpenAiAnswerModel, OPENAI_PRICES, RECOMMENDED_OPENAI_MODELS, modelPrice } from './llm';

describe('модели OpenAI для ответов', () => {
  it('берёт текстовые gpt- и o-модели', () => {
    for (const id of ['gpt-6-luna', 'gpt-5.4-mini', 'gpt-4o', 'o3', 'o4-mini']) expect(isOpenAiAnswerModel(id)).toBe(true);
  });

  it('отбрасывает звук, картинки, поиск, эмбеддинги и чужое', () => {
    for (const id of ['gpt-transcribe', 'gpt-4o-mini-tts', 'gpt-realtime', 'gpt-audio', 'gpt-image-1', 'text-embedding-3-small', 'gpt-4o-search-preview', 'omni-moderation-latest', 'whisper-1', 'dall-e-3', 'claude-haiku-5-5', '']) {
      expect(isOpenAiAnswerModel(id)).toBe(false);
    }
  });

  it('у каждой рекомендованной модели есть цена', () => {
    expect(RECOMMENDED_OPENAI_MODELS.length).toBeGreaterThan(0);
    for (const id of RECOMMENDED_OPENAI_MODELS) expect(OPENAI_PRICES[id]).toBeDefined();
  });

  it('цена ищется и у Claude, и у OpenAI; неизвестной нет', () => {
    // Цены со страницы developers.openai.com/api/docs/pricing: gpt-4o — 2,50 / 1,25 / 10 долларов за миллион.
    expect(modelPrice('gpt-4o')).toEqual({ input: 2.5, output: 10, cacheWrite: 2.5, cacheRead: 1.25 });
    expect(modelPrice('claude-haiku-5-5')?.output).toBe(0.5);
    expect(modelPrice('gpt-unknown')).toBeUndefined();
  });
});
