// Отчёт об ошибке: один текстовый файл, который пользователь сам сохраняет и сам решает, кому отправить.
// Без Electron: сведения о системе приходят параметром. Ни ключей, ни урока, ни снимков здесь нет.
import { sanitizeLogText } from './journal';

export interface ErrorReportInfo {
  createdAt: number;
  appVersion: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  osRelease: string;
  arch: string;
  uiLanguage: string;
  sttProvider: string;
  sttLanguage: string;
  whisperModel: string;
  claudeModel: string;
  /** Только факт, что ключ сохранён. */
  keys: Record<'anthropic' | 'deepgram' | 'openai', boolean>;
  gigaam: { installed: boolean; damaged: boolean; installing: boolean; lastError?: string };
  lastCheck: { status: string; reason: string; caveatSck: boolean } | null;
}

export function reportFileName(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `lesson-prompter-report-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
}

const yesNo = (value: boolean) => (value ? 'yes' : 'no');

export function buildErrorReport(info: ErrorReportInfo, journalText: string, home: string): string {
  const field = (value: string) => sanitizeLogText(value, home);
  const lines = [
    'Lesson Prompter — error report',
    'Contents: creation time, app and system versions, interface and speech language, chosen speech engine and model, whether keys are saved, GigaAM model state, last self-check result, local error log.',
    'Not included: API keys, transcript, questions, answers, notes, screenshots, audio.',
    '',
    `created: ${new Date(info.createdAt).toISOString()}`,
    `app: ${field(info.appVersion)}`,
    `electron: ${field(info.electron)}  chrome: ${field(info.chrome)}  node: ${field(info.node)}`,
    `os: ${field(info.platform)} ${field(info.osRelease)}  arch: ${field(info.arch)}`,
    `ui language: ${field(info.uiLanguage)}`,
    `speech engine: ${field(info.sttProvider)}  language: ${field(info.sttLanguage)}${info.sttProvider === 'whisper' ? `  whisper model: ${field(info.whisperModel)}` : ''}`,
    `claude model: ${field(info.claudeModel)}`,
    `keys saved: anthropic=${yesNo(info.keys.anthropic)} deepgram=${yesNo(info.keys.deepgram)} openai=${yesNo(info.keys.openai)}`,
    `gigaam model: installed=${yesNo(info.gigaam.installed)} damaged=${yesNo(info.gigaam.damaged)} installing=${yesNo(info.gigaam.installing)}${info.gigaam.lastError ? ` last error=${field(info.gigaam.lastError)}` : ''}`,
    `last self-check: ${info.lastCheck ? `${field(info.lastCheck.status)} (${field(info.lastCheck.reason)})${info.lastCheck.caveatSck ? ' sck-caveat' : ''}` : 'none'}`,
    '',
    '--- log (oldest first) ---',
  ];
  // Строки журнала уже очищены при записи; ещё раз — на случай файла, дописанного старой версией.
  const log = journalText
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => line.split('\t').map(field).join('\t'));
  return `${[...lines, ...(log.length > 0 ? log : ['(empty)'])].join('\n')}\n`;
}
