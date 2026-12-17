import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));

import type { SecretsService } from './secrets';
import type { Settings, SettingsService } from './settings';
import { applyPatch, publicSettings, type SttKeys } from './ipc-handlers';
import { sanitizeSettings } from './window-geometry';

/** Как settings.ts: undefined удаляет ключ, get всегда через sanitizeSettings. */
function memorySettings(initial: Record<string, unknown> = {}): SettingsService & { raw: Record<string, unknown> } {
  const raw: Record<string, unknown> = structuredClone(initial);
  return {
    raw,
    get: () => sanitizeSettings(raw),
    update: (patch: Partial<Settings>) => {
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete raw[key];
        else raw[key] = structuredClone(value);
      }
    },
    recovery: () => null,
    flush: () => undefined,
  };
}

const secrets = { isDamaged: () => false, hasApiKey: () => false, encryptionAvailable: () => true } as unknown as SecretsService;
const sttKeys: SttKeys = { for: () => secrets };
const router = { view: () => ({ source: 'anthropic' as const, ready: false, model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' }), chatgptView: () => ({ state: 'signed-out' as const }) };

describe('настройки ответа сеанса', () => {
  it('publicSettings: режимов, предметов, автоподсказки и числа реплик нет; «Как отвечать», словарь и снимок есть', () => {
    const pub = publicSettings(memorySettings({ mode: 'interview', autoHint: true, answerInstructions: 'Коротко', vocabulary: ['моль', 'дробь'] }), secrets, sttKeys, '/tmp', router);
    for (const gone of ['mode', 'autoHint', 'replicaCount', 'defaultInterviewPrompt', 'profiles', 'activeProfileId', 'systemPrompt', 'defaultSystemPrompt']) expect(pub).not.toHaveProperty(gone);
    expect(pub.interview).toEqual({ endPauseMs: 900, length: 'normal' });
    expect(pub).toMatchObject({ withScreen: false, answerInstructions: 'Коротко', vocabulary: 'моль\nдробь' });
  });

  it('mode, autoHint и поля предметов из окна не принимаются', () => {
    const settings = memorySettings();
    applyPatch(settings, { mode: 'interview', autoHint: true, profiles: [], activeProfileId: 'p1', systemPrompt: 'x', addProfile: 'Химия' } as never);
    for (const gone of ['mode', 'autoHint', 'profiles', 'activeProfileId', 'systemPrompt']) expect(settings.raw).not.toHaveProperty(gone);
  });

  it('interview сливается с текущими: присланное меняется, остальное остаётся; лишние поля отбрасываются', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { length: 'long' } });
    applyPatch(settings, { interview: { endPauseMs: 1500, context: 'x', candidate: {} } as never });
    expect(settings.raw.interview).toEqual({ length: 'long', endPauseMs: 1500 });
  });

  it('пауза зажимается, мусор не проходит', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { endPauseMs: 50 } });
    expect(settings.get().interview.endPauseMs).toBe(500);
    applyPatch(settings, { interview: { endPauseMs: 99_999 } });
    expect(settings.get().interview.endPauseMs).toBe(3000);
    applyPatch(settings, { interview: 'мусор' as never });
    expect(settings.get().interview.endPauseMs).toBe(3000);
  });

  it('снимок к ответу — переключатель верхнего уровня, только булево', () => {
    const settings = memorySettings();
    applyPatch(settings, { withScreen: true });
    expect(settings.get().withScreen).toBe(true);
    applyPatch(settings, { withScreen: 'нет' as never });
    expect(settings.get().withScreen).toBe(true);
    applyPatch(settings, { withScreen: false });
    expect(settings.get().withScreen).toBe(false);
  });

  it('«Как отвечать»: до 4000 знаков; пустое стирает', () => {
    const settings = memorySettings();
    applyPatch(settings, { answerInstructions: 'а'.repeat(5000) });
    expect(settings.get().answerInstructions).toHaveLength(4000);
    applyPatch(settings, { answerInstructions: '  ' });
    expect(settings.raw).not.toHaveProperty('answerInstructions');
    expect(settings.get().answerInstructions).toBe('');
  });

  it('перенесённый из предметов текст длиннее 4000 не обрезается при сохранении: его можно только сократить', () => {
    const settings = memorySettings({ answerInstructions: 'б'.repeat(6000) });
    applyPatch(settings, { answerInstructions: 'б'.repeat(5500) });
    expect(settings.get().answerInstructions).toHaveLength(5500);
    applyPatch(settings, { answerInstructions: 'б'.repeat(7000) });
    expect(settings.get().answerInstructions).toHaveLength(5500);
  });

  it('словарь — один на всё, через parseVocabulary: повторы и пустое уходят', () => {
    const settings = memorySettings();
    applyPatch(settings, { vocabulary: 'моль, Моль\nдробь;;' });
    expect(settings.get().vocabulary).toEqual(['моль', 'дробь']);
    applyPatch(settings, { vocabulary: '' });
    expect(settings.raw).not.toHaveProperty('vocabulary');
  });
});

describe('источник ответов в настройках', () => {
  it('answerSource — только из трёх; openaiModel — похожий на идентификатор, null сбрасывает', () => {
    const settings = memorySettings();
    applyPatch(settings, { answerSource: 'openai' });
    expect(settings.get().answerSource).toBe('openai');
    applyPatch(settings, { answerSource: 'claude-subscription' as never });
    expect(settings.get().answerSource).toBe('openai');
    applyPatch(settings, { openaiModel: 'gpt-4o' });
    expect(settings.get().openaiModel).toBe('gpt-4o');
    applyPatch(settings, { openaiModel: 'gpt 4o; drop' });
    expect(settings.get().openaiModel).toBe('gpt-4o');
    applyPatch(settings, { openaiModel: null });
    expect(settings.raw).not.toHaveProperty('openaiModel');
  });

  it('publicSettings: вид источника, вход ChatGPT и факт ключа OpenAI — без значений ключей', () => {
    const pub = publicSettings(memorySettings({ openaiModel: 'gpt-4o' }), secrets, sttKeys, '/tmp', router);
    expect(pub.answer).toEqual({ source: 'anthropic', ready: false, model: 'claude-haiku-5-5', modelLabel: 'Haiku 5.5' });
    expect(pub.chatgpt).toEqual({ state: 'signed-out' });
    expect(pub).toMatchObject({ hasOpenAiKey: false, openaiModel: 'gpt-4o' });
  });
});
