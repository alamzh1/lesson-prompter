import { describe, expect, it } from 'vitest';
import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR, COLOR_TOLERANCE } from '../../shared/check-colors';
import { countColorShare, decide, osSupport, toFrameRect, toFractionRect, type PixelRect, type Rgb } from './analyze';

type Order = 'bgra' | 'rgba';
const DARK: Rgb = { r: 18, g: 20, b: 26 };

function frame(w: number, h: number, base: Rgb, paints: { rect: PixelRect; color: Rgb }[], order: Order = 'bgra') {
  const bitmap = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let c = base;
      for (const p of paints) {
        if (x >= p.rect.x && x < p.rect.x + p.rect.width && y >= p.rect.y && y < p.rect.y + p.rect.height) c = p.color;
      }
      const i = (y * w + x) * 4;
      bitmap[i] = order === 'bgra' ? c.b : c.r;
      bitmap[i + 1] = c.g;
      bitmap[i + 2] = order === 'bgra' ? c.r : c.b;
      bitmap[i + 3] = 255;
    }
  }
  return bitmap;
}

// Полный путь: кадр → доли → вердикт, как его считает самопроверка.
function verdict(bitmap: Uint8Array, w: number, h: number, win: PixelRect, control: PixelRect, order: Order = 'bgra') {
  return decide({
    windowShare: countColorShare(bitmap, w, h, win, CHECK_FILL_COLOR, order, COLOR_TOLERANCE),
    controlShare: countColorShare(bitmap, w, h, control, CHECK_CONTROL_COLOR, order, COLOR_TOLERANCE),
  });
}

describe('вердикт на синтетических кадрах', () => {
  const win: PixelRect = { x: 100, y: 40, width: 60, height: 80 };
  const control: PixelRect = { x: 10, y: 10, width: 48, height: 48 };

  it('окно есть в кадре → visible', () => {
    const f = frame(200, 150, DARK, [{ rect: win, color: CHECK_FILL_COLOR }, { rect: control, color: CHECK_CONTROL_COLOR }]);
    expect(verdict(f, 200, 150, win, control)).toBe('visible');
  });

  it('окна нет, контрольное окно есть → protected', () => {
    const f = frame(200, 150, DARK, [{ rect: control, color: CHECK_CONTROL_COLOR }]);
    expect(verdict(f, 200, 150, win, control)).toBe('protected');
  });

  it('чёрный кадр без контрольного окна → unverified, а не зелёный', () => {
    const f = frame(200, 150, { r: 0, g: 0, b: 0 }, []);
    expect(verdict(f, 200, 150, win, control)).toBe('unverified');
  });

  it('пустой кадр нулевого размера → unverified', () => {
    expect(verdict(new Uint8Array(0), 0, 0, win, control)).toBe('unverified');
  });

  it('обои без контрольного окна → unverified, даже если заливка попала в кадр', () => {
    const f = frame(200, 150, DARK, [{ rect: win, color: CHECK_FILL_COLOR }]);
    expect(verdict(f, 200, 150, win, control)).toBe('unverified');
  });

  it('порядок RGBA читается как RGBA', () => {
    const f = frame(200, 150, DARK, [{ rect: win, color: CHECK_FILL_COLOR }, { rect: control, color: CHECK_CONTROL_COLOR }], 'rgba');
    expect(verdict(f, 200, 150, win, control, 'rgba')).toBe('visible');
  });

  it('несовпадение порядка каналов не считается контрольным цветом', () => {
    const f = frame(10, 10, DARK, [{ rect: { x: 0, y: 0, width: 10, height: 10 }, color: CHECK_CONTROL_COLOR }], 'rgba');
    expect(countColorShare(f, 10, 10, { x: 0, y: 0, width: 10, height: 10 }, CHECK_CONTROL_COLOR, 'bgra', COLOR_TOLERANCE)).toBe(0);
  });

  it('сдвиг цвета на экране Display P3 укладывается в допуск', () => {
    // Значения посчитаны отдельно: sRGB → XYZ → Display P3 с гаммой sRGB.
    const fillP3: Rgb = { r: 198, g: 51, b: 186 };
    const controlP3: Rgb = { r: 223, g: 235, b: 100 };
    const f = frame(200, 150, DARK, [{ rect: win, color: fillP3 }, { rect: control, color: controlP3 }]);
    expect(verdict(f, 200, 150, win, control)).toBe('visible');
  });
});

describe('countColorShare', () => {
  it('считает долю в области: ровно половина области закрашена', () => {
    const f = frame(10, 10, DARK, [{ rect: { x: 0, y: 0, width: 5, height: 10 }, color: CHECK_FILL_COLOR }]);
    expect(countColorShare(f, 10, 10, { x: 0, y: 0, width: 10, height: 10 }, CHECK_FILL_COLOR, 'bgra')).toBe(0.5);
  });

  it('область за краем кадра обрезается, пустая даёт 0', () => {
    const f = frame(10, 10, CHECK_FILL_COLOR, []);
    expect(countColorShare(f, 10, 10, { x: 5, y: 5, width: 100, height: 100 }, CHECK_FILL_COLOR, 'bgra')).toBe(1);
    expect(countColorShare(f, 10, 10, { x: 50, y: 50, width: 5, height: 5 }, CHECK_FILL_COLOR, 'bgra')).toBe(0);
  });

  it('буфер короче заявленного размера даёт 0, а не исключение', () => {
    expect(countColorShare(new Uint8Array(8), 10, 10, { x: 0, y: 0, width: 10, height: 10 }, DARK, 'bgra')).toBe(0);
  });
});

describe('decide: пороги', () => {
  it.each([
    [{ windowShare: 0, controlShare: 0.49 }, 'unverified'],
    [{ windowShare: 1, controlShare: 0 }, 'unverified'],
    [{ windowShare: 0.0099, controlShare: 0.5 }, 'protected'],
    [{ windowShare: 0.01, controlShare: 0.5 }, 'visible'],
    [{ windowShare: Number.NaN, controlShare: 1 }, 'unverified'],
    [{ windowShare: 0, controlShare: Number.NaN }, 'unverified'],
  ] as const)('%o → %s', (input, expected) => {
    expect(decide(input)).toBe(expected);
  });
});

describe('toFrameRect: масштаб и положение дисплея', () => {
  it('масштаб 2×: логические точки становятся пикселями кадра', () => {
    const display = { x: 0, y: 0, width: 1440, height: 900 };
    expect(toFrameRect({ x: 800, y: 130, width: 460, height: 640 }, display, 2880, 1800)).toEqual({ x: 1600, y: 260, width: 920, height: 1280 });
  });

  it('второй дисплей слева: отрицательные координаты считаются от его начала', () => {
    const display = { x: -1920, y: -200, width: 1920, height: 1080 };
    expect(toFrameRect({ x: -1000, y: 0, width: 100, height: 100 }, display, 1920, 1080)).toEqual({ x: 920, y: 200, width: 100, height: 100 });
  });

  it('кадр уменьшен относительно дисплея: координаты уменьшаются вместе с ним', () => {
    const display = { x: 0, y: 0, width: 2000, height: 1000 };
    expect(toFrameRect({ x: 1000, y: 500, width: 200, height: 100 }, display, 1000, 500)).toEqual({ x: 500, y: 250, width: 100, height: 50 });
  });

  it('разобранный вручную кадр 2×: окно найдено, смещённая на 1× область его не находит', () => {
    const display = { x: 0, y: 0, width: 100, height: 100 };
    const logical = { x: 60, y: 60, width: 20, height: 20 };
    const rect = toFrameRect(logical, display, 200, 200);
    const f = frame(200, 200, DARK, [{ rect: { x: 120, y: 120, width: 40, height: 40 }, color: CHECK_FILL_COLOR }]);
    expect(countColorShare(f, 200, 200, rect, CHECK_FILL_COLOR, 'bgra')).toBe(1);
    expect(countColorShare(f, 200, 200, logical, CHECK_FILL_COLOR, 'bgra')).toBe(0);
  });

  it('toFractionRect даёт доли кадра', () => {
    expect(toFractionRect({ x: 100, y: 50, width: 200, height: 100 }, 400, 200)).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
  });
});

describe('osSupport', () => {
  it.each([
    ['win32', '10.0.19041', true, false],
    ['win32', '10.0.22631', true, false],
    ['win32', '10.0.19040', false, false],
    ['win32', '6.3.9600', false, false],
    ['darwin', '22.0.0', true, false],
    ['darwin', '23.6.0', true, false],
    ['darwin', '24.0.0', true, true],
    ['darwin', '25.6.0', true, true],
    ['darwin', '21.6.0', false, false],
    ['linux', '6.8.0', false, false],
    ['win32', 'мусор', false, false],
  ] as const)('%s %s → supported=%s caveat=%s', (platform, release, supported, caveatSck) => {
    expect(osSupport(platform, release)).toEqual({ supported, caveatSck });
  });
});
