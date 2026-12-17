import { describe, expect, it } from 'vitest';
import { createCostMeter } from './cost-meter';

describe('счётчик расходов', () => {
  it('Haiku 5.5: цена по usage, разобрано вручную', () => {
    const meter = createCostMeter();
    meter.addUsage('claude-haiku-5-5', { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 });
    // 0,10 + 0,125 + 0,01 + 0,50
    expect(meter.state().llmUsd).toBeCloseTo(0.735, 6);
    expect(meter.state().requests).toBe(1);
  });

  it('Sonnet и Opus: свои цены', () => {
    const sonnet = createCostMeter();
    sonnet.addUsage('claude-sonnet-5-5', { inputTokens: 1000, cacheWriteTokens: 0, cacheReadTokens: 1000, outputTokens: 1000 });
    expect(sonnet.state().llmUsd).toBeCloseTo((2 + 0.2 + 10) / 1000, 8);
    const opus = createCostMeter();
    opus.addUsage('claude-opus-5-5', { inputTokens: 0, cacheWriteTokens: 1000, cacheReadTokens: 1000, outputTokens: 0 });
    expect(opus.state().llmUsd).toBeCloseTo((5 + 0.2) / 1000, 8);
  });

  it('речь: минуты по цене языка, итог складывается; новый сеанс обнуляет', () => {
    const meter = createCostMeter();
    meter.addSpeech(600, 'ru');
    meter.addSpeech(60, 'auto');
    expect(meter.state().speechUsd).toBeCloseTo(10 * 0.0077 + 0.0092, 8);
    meter.addUsage('claude-haiku-5-5', { inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 1_000_000 });
    expect(meter.state().totalUsd).toBeCloseTo(10 * 0.0077 + 0.0092 + 0.5, 8);
    meter.reset();
    expect(meter.state()).toMatchObject({ requests: 0, totalUsd: 0, speechSeconds: 0, outputTokens: 0 });
  });

  it('неизвестная модель не роняет счётчик и не считается бесплатной молча: токены копятся', () => {
    const meter = createCostMeter();
    meter.addUsage('claude-unknown', { inputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 5 });
    expect(meter.state()).toMatchObject({ inputTokens: 10, outputTokens: 5, llmUsd: 0, unpriced: true });
  });

  it('цена речи зависит от провайдера: OpenAI 0,0045 в минуту, локальный whisper бесплатен', () => {
    const meter = createCostMeter();
    meter.addSpeech(600, 'ru', 'openai');
    expect(meter.state().speechUsd).toBeCloseTo(0.045, 6);
    meter.addSpeech(600, 'ru', 'whisper');
    expect(meter.state()).toMatchObject({ speechSeconds: 1200 });
    expect(meter.state().speechUsd).toBeCloseTo(0.045, 6);
  });

  it('модель OpenAI считается по своей цене: gpt-4o 2,50 ввод, 1,25 кэш, 10 вывод за миллион', () => {
    const meter = createCostMeter();
    meter.addUsage('gpt-4o', { inputTokens: 1_000_000, cacheWriteTokens: 0, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(meter.state().llmUsd).toBeCloseTo(2.5 + 1.25 + 10, 8);
    expect(meter.state().unpriced).toBe(false);
  });
});
