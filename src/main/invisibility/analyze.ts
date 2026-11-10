// Чистая логика вердикта самопроверки. Без Electron: проверяется юнит-тестами на синтетических кадрах.

export interface Rgb { r: number; g: number; b: number }
export interface PixelRect { x: number; y: number; width: number; height: number }

const DEFAULT_TOLERANCE = 12;
const MIN_CONTROL_SHARE = 0.5;
const VISIBLE_WINDOW_SHARE = 0.01;

/** Доля пикселей области `rect`, совпавших с `color` в пределах допуска по каждому каналу. */
export function countColorShare(
  bitmap: Uint8Array,
  frameW: number,
  frameH: number,
  rect: PixelRect,
  color: Rgb,
  order: 'bgra' | 'rgba',
  tolerance: number = DEFAULT_TOLERANCE,
): number {
  if (frameW <= 0 || frameH <= 0 || bitmap.length < frameW * frameH * 4) return 0;

  const left = Math.max(0, Math.floor(rect.x));
  const top = Math.max(0, Math.floor(rect.y));
  const right = Math.min(frameW, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(frameH, Math.ceil(rect.y + rect.height));
  if (right <= left || bottom <= top) return 0;

  const redOffset = order === 'bgra' ? 2 : 0;
  const blueOffset = order === 'bgra' ? 0 : 2;
  let matched = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * frameW + x) * 4;
      if (
        Math.abs((bitmap[i + redOffset] ?? 0) - color.r) <= tolerance &&
        Math.abs((bitmap[i + 1] ?? 0) - color.g) <= tolerance &&
        Math.abs((bitmap[i + blueOffset] ?? 0) - color.b) <= tolerance
      ) {
        matched++;
      }
    }
  }
  return matched / ((right - left) * (bottom - top));
}

/** Без контрольного окна в кадре захват ничего не доказывает: зелёный здесь был бы ложным. */
export function decide(input: { windowShare: number; controlShare: number }): 'protected' | 'visible' | 'unverified' {
  const { windowShare, controlShare } = input;
  if (!(controlShare >= MIN_CONTROL_SHARE) || Number.isNaN(windowShare)) return 'unverified';
  return windowShare >= VISIBLE_WINDOW_SHARE ? 'visible' : 'protected';
}

export function osSupport(platform: string, release: string): { supported: boolean; caveatSck: boolean } {
  const parts = release.split('.').map(Number);
  if (platform === 'win32') {
    const build = parts[2] ?? Number.NaN;
    return { supported: build >= 19041, caveatSck: false };
  }
  if (platform === 'darwin') {
    const darwin = parts[0] ?? Number.NaN;
    return { supported: darwin >= 22, caveatSck: darwin >= 24 };
  }
  return { supported: false, caveatSck: false };
}

/** Логические координаты окна → пиксели кадра с учётом масштаба и положения дисплея. */
export function toFrameRect(bounds: PixelRect, display: PixelRect, frameW: number, frameH: number): PixelRect {
  const scaleX = frameW / display.width;
  const scaleY = frameH / display.height;
  return {
    x: Math.round((bounds.x - display.x) * scaleX),
    y: Math.round((bounds.y - display.y) * scaleY),
    width: Math.round(bounds.width * scaleX),
    height: Math.round(bounds.height * scaleY),
  };
}

export function toFractionRect(rect: PixelRect, frameW: number, frameH: number): PixelRect {
  return { x: rect.x / frameW, y: rect.y / frameH, width: rect.width / frameW, height: rect.height / frameH };
}
