// Чистая геометрия окна и выбор флагов по платформе. Без Electron: ветка Windows проверяется
// юнит-тестом, запустить её на этой машине негде.

import type { AppTab, NotesPosition } from '../shared/ipc';
import {
  ANSWER_FORMATS,
  ANSWER_LENGTHS,
  clampReplicaCount,
  DEFAULT_MODEL,
  DEFAULT_PROFILE_ID,
  DEFAULT_SYSTEM_PROMPT,
  isKnownModel,
  MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILES,
  MAX_SYSTEM_PROMPT_LENGTH,
  type AnswerFormat,
  type AnswerLength,
  type SubjectProfile,
} from '../shared/llm';
import type { CompactPanel } from '../shared/session';
import { THEMES, UI_LANGUAGES, WIZARD_STEPS, type Theme, type UiLanguage, type WizardStatus } from '../shared/appearance';
import { effectiveHotkeys, HOTKEY_IDS, normalizeAccelerator } from '../shared/hotkeys';
import { clampFontSize, clampTeleprompterSpeed, RECENT_NOTES_MAX } from '../shared/notes';
import { DEFAULT_STT_LANGUAGE, DEFAULT_STT_PROVIDER, isSttLanguage, isSttProvider, type SttLanguage, type SttProviderName } from '../shared/stt';
import { parseVocabulary } from '../shared/vocabulary';
import { APP_MODES, DEFAULT_APP_MODE, sanitizeInterviewSettings, type AppMode, type InterviewSettings } from '../shared/interview';
import { whisperModel } from '../shared/whisper';

export interface Rect { x: number; y: number; width: number; height: number }
export interface DisplayArea { workArea: Rect }
/** То, что помнится про каждый файл конспекта. */
export interface NoteMemo {
  position: NotesPosition;
  marks: string[];
}
export interface Settings {
  bounds?: Rect;
  opacity: number;
  model: string;
  systemPrompt?: string;
  hintBarDismissed: boolean;
  /** Закрыта ли текущая версия напоминания. Считается по welcomeVersion. */
  welcomeShown: boolean;
  welcomeVersion?: number;
  layoutVersion?: number;
  activeTab: AppTab;
  fontSize: number;
  teleprompterSpeed: number;
  recentNotes: string[];
  lastNotePath?: string;
  noteMemos: Record<string, NoteMemo>;
  micId?: string;
  systemAudio: boolean;
  systemDeviceId?: string;
  sttLanguage: SttLanguage;
  sttProvider: SttProviderName;
  whisperModel: string;
  profiles: SubjectProfile[];
  activeProfileId: string;
  autoHint: boolean;
  replicaCount: number;
  /** Версия схемы файла; ведёт settings-migrations. */
  schemaVersion?: number;
  /** Только изменённые комбинации; '' — действие отключено. */
  hotkeys: Record<string, string>;
  /** false — Cmd+Shift+стрелки не занимаются: они отнимают выделение текста у других программ. */
  arrowHotkeys: boolean;
  theme: Theme;
  language: UiLanguage;
  exportDir?: string;
  wizardStatus?: WizardStatus;
  wizardStep: number;
  mode: AppMode;
  /** Отдельный ключ: настройки собеседования не трогают профили предмета и промпт урока. */
  interview: InterviewSettings;
}


/** Растёт, когда в напоминании первого запуска появляется новое: его показывают снова. 2 — речь, 3 — снимок при каждом ответе. */
export const WELCOME_VERSION = 3;
export const WINDOW_SIZE = { width: 800, height: 240 };
export const LAYOUT_VERSION = 2;
export const WINDOW_MIN = { width: 320, height: 240 };
/** Полоска сеанса: одна строка; плюс короткий показ подсказки; плюс раскрытый ответ. Ширина как у обычной панели. */
export const COMPACT_SIZE = { width: 800, bar: 48, preview: 116, answer: 380 };
export const COMPACT_MIN = { width: 320, height: 40 };
export const CONTROL_WINDOW_SIZE = 48;
export const DEFAULT_OPACITY = 100;
const OPACITY_MIN = 30;
const OPACITY_MAX = 100;
const OPACITY_STEP = 5;
const TOP_GAP = 8;
// Сколько окна должно остаться на экране, чтобы за него можно было взяться мышью.
const MIN_REACHABLE = 64;

export function clampOpacity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_OPACITY;
  const stepped = Math.round(value / OPACITY_STEP) * OPACITY_STEP;
  return Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, stepped));
}

export function defaultBounds(workArea: Rect): Rect {
  const width = Math.min(WINDOW_SIZE.width, workArea.width);
  const height = Math.min(WINDOW_SIZE.height, workArea.height);
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + Math.min(TOP_GAP, workArea.height - height);
  return { x, y, width, height };
}

/** Сверху по центру или там, куда её перетащили, но всегда целиком на экране: полоску должно быть можно вернуть. */
export function compactBounds(workArea: Rect, panel: CompactPanel, origin?: { x: number; y: number }): Rect {
  const width = Math.min(COMPACT_SIZE.width, workArea.width);
  const height = Math.min(COMPACT_SIZE[panel], workArea.height);
  const x = origin?.x ?? workArea.x + Math.round((workArea.width - width) / 2);
  const y = origin?.y ?? workArea.y + TOP_GAP;
  return {
    x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height)),
    width,
    height,
  };
}

function isReachable(bounds: Rect, area: Rect): boolean {
  const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
  // Верхняя панель должна быть на экране: она и есть ручка перетаскивания.
  const headerOnScreen = bounds.y >= area.y && bounds.y + MIN_REACHABLE <= area.y + area.height;
  return overlapX >= MIN_REACHABLE && headerOnScreen;
}

/** Сохранённая геометрия → геометрия, которая точно видна на подключённых сейчас экранах. */
export function restoreBounds(saved: Rect | undefined, displays: DisplayArea[], defaults: Rect): Rect {
  if (!saved) return defaults;
  const reachable = displays.find((d) => isReachable(saved, d.workArea));
  const area = (reachable ?? displays[0])?.workArea;
  if (!area) return defaults;

  const width = Math.min(Math.max(saved.width, WINDOW_MIN.width), area.width);
  const height = Math.min(Math.max(saved.height, WINDOW_MIN.height), area.height);
  if (reachable) {
    const x = Math.min(saved.x, area.x + area.width - MIN_REACHABLE);
    return { x, y: saved.y, width, height };
  }
  return {
    x: Math.max(area.x, Math.min(defaults.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(defaults.y, area.y + area.height - height)),
    width,
    height,
  };
}

function isValidRect(value: unknown): value is Rect {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return [r.x, r.y, r.width, r.height].every((n) => typeof n === 'number' && Number.isFinite(n));
}

const NOTE_MEMOS_MAX = 50;

/** Промпт общего профиля — настройка systemPrompt: так остаётся и прежний переключатель «Как было». */
function vocabularyField(raw: unknown): { vocabulary?: string[] } {
  const terms = Array.isArray(raw) ? parseVocabulary(raw.filter((t): t is string => typeof t === 'string').join('\n')) : [];
  return terms.length > 0 ? { vocabulary: terms } : {};
}

function sanitizeProfiles(raw: unknown, systemPrompt: string | undefined): SubjectProfile[] {
  const list = Array.isArray(raw) ? raw : [];
  const parsed: SubjectProfile[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== 'string' || p.id === '' || parsed.some((known) => known.id === p.id)) continue;
    parsed.push({
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() !== '' ? p.name.slice(0, MAX_PROFILE_NAME_LENGTH) : p.id,
      prompt: typeof p.prompt === 'string' && p.prompt.trim() !== '' ? p.prompt.slice(0, MAX_SYSTEM_PROMPT_LENGTH) : DEFAULT_SYSTEM_PROMPT,
      length: ANSWER_LENGTHS.includes(p.length as AnswerLength) ? (p.length as AnswerLength) : 'normal',
      format: ANSWER_FORMATS.includes(p.format as AnswerFormat) ? (p.format as AnswerFormat) : 'auto',
      ...vocabularyField(p.vocabulary),
    });
  }
  const stored = parsed.find((p) => p.id === DEFAULT_PROFILE_ID);
  const general: SubjectProfile = { id: DEFAULT_PROFILE_ID, name: stored?.name ?? 'Общий', prompt: systemPrompt ?? DEFAULT_SYSTEM_PROMPT, length: stored?.length ?? 'normal', format: stored?.format ?? 'auto', ...(stored?.vocabulary ? { vocabulary: stored.vocabulary } : {}) };
  return [general, ...parsed.filter((p) => p.id !== DEFAULT_PROFILE_ID)].slice(0, MAX_PROFILES);
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function sanitizePosition(raw: unknown): NotesPosition {
  const p = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return { line: Math.floor(nonNegative(p.line)), scrollTop: nonNegative(p.scrollTop), editorScrollTop: nonNegative(p.editorScrollTop), cursor: Math.floor(nonNegative(p.cursor)) };
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

function sanitizeMemos(raw: unknown): Record<string, NoteMemo> {
  if (typeof raw !== 'object' || raw === null) return {};
  const entries = Object.entries(raw as Record<string, unknown>).slice(-NOTE_MEMOS_MAX);
  return Object.fromEntries(
    entries.map(([path, memo]) => {
      const m = typeof memo === 'object' && memo !== null ? (memo as Record<string, unknown>) : {};
      return [path, { position: sanitizePosition(m.position), marks: stringList(m.marks) }];
    }),
  );
}

function sanitizeHotkeyOverrides(raw: unknown): Record<string, string> {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const kept: Record<string, string> = {};
  for (const id of HOTKEY_IDS) {
    const value = source[id];
    if (value === '') kept[id] = '';
    else if (typeof value === 'string') {
      const normalized = normalizeAccelerator(value);
      if (normalized) kept[id] = normalized;
    }
  }
  return kept;
}

/** Комбинации, действующие сейчас, с учётом переключателя стрелок. */
export function activeHotkeys(settings: Pick<Settings, 'hotkeys' | 'arrowHotkeys'>) {
  return effectiveHotkeys(settings.hotkeys, settings.arrowHotkeys);
}

/** Настройки из файла не считаем верными: человек или сбой могли записать туда что угодно. */
export function sanitizeSettings(raw: unknown): Settings {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const settings: Settings = {
    opacity: clampOpacity(source.opacity),
    model: isKnownModel(source.model) ? source.model : DEFAULT_MODEL,
    hintBarDismissed: source.hintBarDismissed === true,
    welcomeShown: typeof source.welcomeVersion === 'number' && source.welcomeVersion >= WELCOME_VERSION,
    activeTab: source.activeTab === 'notes' ? 'notes' : 'hints',
    fontSize: clampFontSize(source.fontSize),
    teleprompterSpeed: clampTeleprompterSpeed(source.teleprompterSpeed),
    recentNotes: stringList(source.recentNotes).slice(0, RECENT_NOTES_MAX),
    noteMemos: sanitizeMemos(source.noteMemos),
    systemAudio: source.systemAudio !== false,
    sttLanguage: isSttLanguage(source.sttLanguage) ? source.sttLanguage : DEFAULT_STT_LANGUAGE,
    sttProvider: isSttProvider(source.sttProvider) ? source.sttProvider : DEFAULT_STT_PROVIDER,
    whisperModel: whisperModel(source.whisperModel).id,
    profiles: [],
    activeProfileId: DEFAULT_PROFILE_ID,
    autoHint: source.autoHint === true,
    replicaCount: clampReplicaCount(source.replicaCount),
    hotkeys: sanitizeHotkeyOverrides(source.hotkeys),
    arrowHotkeys: source.arrowHotkeys !== false,
    theme: THEMES.includes(source.theme as Theme) ? (source.theme as Theme) : 'dark',
    language: UI_LANGUAGES.includes(source.language as UiLanguage) ? (source.language as UiLanguage) : 'ru',
    wizardStep: typeof source.wizardStep === 'number' && Number.isInteger(source.wizardStep) ? Math.min(WIZARD_STEPS - 1, Math.max(0, source.wizardStep)) : 0,
    mode: APP_MODES.includes(source.mode as AppMode) ? (source.mode as AppMode) : DEFAULT_APP_MODE,
    interview: sanitizeInterviewSettings(source.interview),
  };
  if (source.wizardStatus === 'skipped' || source.wizardStatus === 'done') settings.wizardStatus = source.wizardStatus;
  if (typeof source.exportDir === 'string' && source.exportDir.trim() !== '') settings.exportDir = source.exportDir;
  if (typeof source.schemaVersion === 'number') settings.schemaVersion = source.schemaVersion;
  if (typeof source.welcomeVersion === 'number') settings.welcomeVersion = source.welcomeVersion;
  if (typeof source.micId === 'string') settings.micId = source.micId;
  if (typeof source.systemDeviceId === 'string') settings.systemDeviceId = source.systemDeviceId;
  if (typeof source.lastNotePath === 'string') settings.lastNotePath = source.lastNotePath;
  if (isValidRect(source.bounds)) settings.bounds = source.bounds;
  if (typeof source.systemPrompt === 'string' && source.systemPrompt.trim() !== '') {
    settings.systemPrompt = source.systemPrompt.slice(0, MAX_SYSTEM_PROMPT_LENGTH);
  }
  if (typeof source.layoutVersion === 'number') settings.layoutVersion = source.layoutVersion;
  settings.profiles = sanitizeProfiles(source.profiles, settings.systemPrompt);
  if (settings.profiles.some((p) => p.id === source.activeProfileId)) settings.activeProfileId = source.activeProfileId as string;
  return settings;
}

/**
 * Один раз при переходе на широкую панель: прежнее вертикальное окно (460×640 и его вариант,
 * выросший на 32 px из-за первого захвата на macOS 26) не переносится. Любой размер после этого —
 * выбор пользователя, и он сохраняется, даже если снова вертикальный.
 */
export function migrateLayout(settings: Settings): Settings {
  if (settings.layoutVersion === LAYOUT_VERSION) return settings;
  const { bounds, ...rest } = settings;
  const keep = bounds && bounds.height <= bounds.width;
  return { ...rest, ...(keep ? { bounds } : {}), layoutVersion: LAYOUT_VERSION };
}

/** Угол рабочей области, дальний от окна: контрольное окно не должно перекрывать окно проверки. */
export function controlWindowPosition(workArea: Rect, windowBounds: Rect, size: number): { x: number; y: number } {
  const margin = 8;
  const corners = [
    { x: workArea.x + margin, y: workArea.y + margin },
    { x: workArea.x + workArea.width - size - margin, y: workArea.y + margin },
    { x: workArea.x + margin, y: workArea.y + workArea.height - size - margin },
    { x: workArea.x + workArea.width - size - margin, y: workArea.y + workArea.height - size - margin },
  ];
  const windowCenter = { x: windowBounds.x + windowBounds.width / 2, y: windowBounds.y + windowBounds.height / 2 };
  const distance = (c: { x: number; y: number }) => Math.hypot(c.x + size / 2 - windowCenter.x, c.y + size / 2 - windowCenter.y);
  return corners.reduce((best, c) => (distance(c) > distance(best) ? c : best));
}

export interface OverlayFlags {
  show: false;
  frame: false;
  transparent: true;
  backgroundColor: string;
  hasShadow: false;
  skipTaskbar: true;
  resizable: true;
  minimizable: false;
  maximizable: false;
  fullscreenable: false;
  minWidth: number;
  minHeight: number;
  type?: 'panel' | 'toolbar';
}

/** Единственное место, где флаги окна зависят от ОС. */
export function overlayWindowOptions(platform: string): OverlayFlags {
  const flags: OverlayFlags = {
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    skipTaskbar: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    minWidth: WINDOW_MIN.width,
    minHeight: WINDOW_MIN.height,
  };
  if (platform === 'darwin') flags.type = 'panel';
  if (platform === 'win32') flags.type = 'toolbar';
  return flags;
}

export const SETTINGS_WINDOW_SIZE = { width: 520, height: 560 };

/** Окно настроек. Прозрачность не нужна, остальное как у оверлея: на macOS панель не делает приложение активным. */
export function settingsWindowOptions(platform: string): {
  show: false;
  frame: false;
  skipTaskbar: true;
  resizable: false;
  minimizable: false;
  maximizable: false;
  fullscreenable: false;
  backgroundColor: string;
  width: number;
  height: number;
  type?: 'panel' | 'toolbar';
} {
  return {
    show: false,
    frame: false,
    skipTaskbar: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#14171f',
    ...SETTINGS_WINDOW_SIZE,
    ...(platform === 'darwin' ? { type: 'panel' as const } : {}),
    ...(platform === 'win32' ? { type: 'toolbar' as const } : {}),
  };
}
