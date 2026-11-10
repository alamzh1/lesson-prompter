import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: () => undefined } }));

import { emptyCandidate, INTERVIEW_SYSTEM_PROMPT, MAX_CONTEXT_LENGTH, MAX_FIELD_LENGTH } from '../shared/interview';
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
const lessonFile = { systemPrompt: 'Промпт урока', profiles: [{ id: 'default', name: 'Общий', prompt: 'x', length: 'long', format: 'steps' }, { id: 'p1', name: 'Физика', prompt: 'Физика', length: 'short', format: 'auto' }], activeProfileId: 'p1' };

describe('настройки режима собеседования', () => {
  it('publicSettings: режим, настройки собеседования и встроенный промпт суфлёра', () => {
    const pub = publicSettings(memorySettings(), secrets, sttKeys, '/tmp');
    expect(pub.mode).toBe('lesson');
    expect(pub.interview).toMatchObject({ autoAnswer: false, withScreen: false, endPauseMs: 900, interviewerSource: 'student', useNotes: true, length: 'normal' });
    expect(pub.defaultInterviewPrompt).toBe(INTERVIEW_SYSTEM_PROMPT);
  });

  it('mode — только из списка', () => {
    const settings = memorySettings();
    applyPatch(settings, { mode: 'interview' });
    expect(settings.get().mode).toBe('interview');
    applyPatch(settings, { mode: 'exam' as never });
    expect(settings.get().mode).toBe('interview');
    applyPatch(settings, { mode: 'lesson' });
    expect(settings.get().mode).toBe('lesson');
  });

  it('interview сливается с текущими: присланное меняется, остальное остаётся', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { autoAnswer: true, context: 'DERUFA' } });
    applyPatch(settings, { interview: { length: 'long' } });
    expect(settings.get().interview).toMatchObject({ autoAnswer: true, context: 'DERUFA', length: 'long', withScreen: false });
  });

  it('candidate заменяется целиком', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { candidate: { ...emptyCandidate(), name: 'Иван', skills: 'SQL', experience: [{ company: 'DERUFA', role: '', period: '', duties: '', results: '' }] } } });
    applyPatch(settings, { interview: { candidate: { ...emptyCandidate(), name: 'Пётр' } } });
    expect(settings.get().interview.candidate).toEqual({ ...emptyCandidate(), name: 'Пётр' });
  });

  it('пустой промпт и равный встроенному — ключ удаляется', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { systemPrompt: 'Мой суфлёр' } });
    expect(settings.get().interview.systemPrompt).toBe('Мой суфлёр');
    applyPatch(settings, { interview: { systemPrompt: '' } });
    expect(settings.get().interview.systemPrompt).toBeUndefined();
    applyPatch(settings, { interview: { systemPrompt: 'Мой суфлёр' } });
    applyPatch(settings, { interview: { systemPrompt: INTERVIEW_SYSTEM_PROMPT } });
    expect(settings.get().interview.systemPrompt).toBeUndefined();
    expect('systemPrompt' in (settings.raw.interview as object)).toBe(false);
  });

  it('строки обрезаются, пауза зажимается, мусор не проходит', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { endPauseMs: 50, context: 'я'.repeat(9000), candidate: { ...emptyCandidate(), name: 'я'.repeat(9000) } } });
    expect(settings.get().interview.endPauseMs).toBe(500);
    expect(settings.get().interview.context).toHaveLength(MAX_CONTEXT_LENGTH);
    expect(settings.get().interview.candidate.name).toHaveLength(MAX_FIELD_LENGTH);
    applyPatch(settings, { interview: { endPauseMs: 99_999 } });
    expect(settings.get().interview.endPauseMs).toBe(3000);
    applyPatch(settings, { interview: 'мусор' as never });
    applyPatch(settings, { interview: { autoAnswer: 'да' as never, interviewerSource: 'zoom' as never } });
    expect(settings.get().interview).toMatchObject({ endPauseMs: 3000, autoAnswer: false, interviewerSource: 'student' });
  });

  it('undefined в патче не стирает поле', () => {
    const settings = memorySettings();
    applyPatch(settings, { interview: { context: 'DERUFA', candidate: { ...emptyCandidate(), name: 'Иван' } } });
    applyPatch(settings, { interview: { context: undefined, candidate: undefined } });
    expect(settings.get().interview).toMatchObject({ context: 'DERUFA', candidate: { name: 'Иван' } });
  });

  it('профили предмета и промпт урока не меняются', () => {
    const settings = memorySettings(lessonFile);
    const before = settings.get();
    applyPatch(settings, { mode: 'interview', interview: { systemPrompt: 'Суфлёр', length: 'short', candidate: { ...emptyCandidate(), name: 'Иван' } } });
    const after = settings.get();
    expect(after.profiles).toEqual(before.profiles);
    expect(after.systemPrompt).toBe('Промпт урока');
    expect(after.activeProfileId).toBe('p1');
    expect(publicSettings(settings, secrets, sttKeys, '/tmp').systemPrompt).toBe('Физика');
  });
});
