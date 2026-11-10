import { describe, expect, it } from 'vitest';
import { buildErrorReport, reportFileName, type ErrorReportInfo } from './error-report';

const info: ErrorReportInfo = {
  createdAt: Date.UTC(2026, 10, 5, 10, 0, 0),
  appVersion: '1.2.3',
  electron: '40.0.0',
  chrome: '140.0',
  node: '24.0.0',
  platform: 'darwin',
  osRelease: '25.6.0',
  arch: 'arm64',
  uiLanguage: 'ru',
  sttProvider: 'gigaam',
  sttLanguage: 'ru',
  whisperModel: 'base',
  claudeModel: 'claude-sonnet-5-5',
  keys: { anthropic: true, deepgram: false, openai: false },
  gigaam: { installed: true, damaged: false, installing: false },
  lastCheck: { status: 'protected', reason: 'ok', caveatSck: true },
};

describe('отчёт об ошибке', () => {
  it('версии, система, движок, модель, состояние GigaAM и самопроверки; что не входит — сказано', () => {
    const text = buildErrorReport(info, '2026-11-05T09:00:00.000Z\terror\tmain\tx\tсбой\n', '/Users/ivanova');
    for (const part of ['app: 1.2.3', 'electron: 40.0.0', 'os: darwin 25.6.0', 'arch: arm64', 'speech engine: gigaam', 'claude model: claude-sonnet-5-5', 'gigaam model: installed=yes damaged=no', 'last self-check: protected (ok) sck-caveat', 'keys saved: anthropic=yes', '\terror\tmain\tx\tсбой']) {
      expect(text).toContain(part);
    }
    expect(text).toMatch(/Not included: API keys, transcript/);
    expect(text).not.toContain('whisper model');
  });

  it('старый журнал с ключом и домашней папкой очищается ещё раз', () => {
    const text = buildErrorReport(info, `t\terror\tmain\tx\tключ sk-ant-api03-LEAKLEAKLEAK в /Users/ivanova/a\n`, '/Users/ivanova');
    expect(text).not.toContain('LEAKLEAKLEAK');
    expect(text).not.toContain('/Users/ivanova');
  });

  it('пустой журнал и не было самопроверки', () => {
    const text = buildErrorReport({ ...info, lastCheck: null }, '', '/Users/ivanova');
    expect(text).toContain('last self-check: none');
    expect(text).toContain('(empty)');
  });

  it('имя файла с датой и временем', () => {
    expect(reportFileName(new Date(2026, 10, 5, 9, 7).getTime())).toBe('lesson-prompter-report-2026-11-05-0907.txt');
  });
});

describe('список в настройках совпадает с отчётом', () => {
  it('всё, что обещано в reportIncludes, в отчёте есть', async () => {
    const { dictionaries } = await import('../renderer/strings');
    const text = buildErrorReport(info, 'x\terror\tmain\tc\t\n', '/Users/ivanova');
    const fields: [RegExp, RegExp][] = [
      [/время создания/, /^created: /m],
      [/версии программы/, /^app: .*\n^electron: /m],
      [/архитектура/, /arch: arm64/],
      [/язык интерфейса/, /^ui language: ru/m],
      [/язык речи/, /language: ru/],
      [/движок речи/, /^speech engine: /m],
      [/модель Claude/, /^claude model: /m],
      [/есть ли ключи/, /^keys saved: /m],
      [/GigaAM/, /^gigaam model: /m],
      [/самопроверки/, /^last self-check: /m],
      [/журнал ошибок/, /^--- log/m],
    ];
    const promised = dictionaries.ru.settings.reportIncludes.join(' | ');
    for (const [phrase, field] of fields) {
      expect(promised, String(phrase)).toMatch(phrase);
      expect(text, String(field)).toMatch(field);
    }
    expect(dictionaries.ru.settings.reportIncludes).toHaveLength(6);
  });
});
