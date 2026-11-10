// Пределы конспекта: одни и те же в main и в интерфейсе.

export const NOTES_MAX_BYTES = 1024 * 1024;
export const RECENT_NOTES_MAX = 10;
export const NOTES_EXTENSIONS = ['md', 'txt'] as const;
export const SCROLL_STEP_PX = 120;

export const FONT_SIZE_MIN = 10;
export const FONT_SIZE_MAX = 40;
export const FONT_SIZE_STEP = 2;
export const FONT_SIZE_DEFAULT = 14;

export const TELEPROMPTER_SPEED_MIN = 5;
export const TELEPROMPTER_SPEED_MAX = 200;
export const TELEPROMPTER_SPEED_STEP = 5;
export const TELEPROMPTER_SPEED_DEFAULT = 40;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampFontSize(value: unknown): number {
  return clampNumber(value, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_DEFAULT);
}

export function clampTeleprompterSpeed(value: unknown): number {
  return clampNumber(value, TELEPROMPTER_SPEED_MIN, TELEPROMPTER_SPEED_MAX, TELEPROMPTER_SPEED_DEFAULT);
}
