import type { Rgb } from '../main/invisibility/analyze';

// Контрольные цвета самопроверки. Яркая маджента и кислотный лайм редко встречаются на обычном
// экране и далеко отстоят друг от друга. Намеренно не чистые #FF00FF и #00FF00: на экранах с
// широким охватом (Display P3, все современные Mac) чистые цвета в кадре сдвигаются на 50–120
// единиц канала, а эти — не больше чем на 30, что укладывается в допуск COLOR_TOLERANCE.
export const CHECK_FILL_COLOR: Rgb = { r: 0xd8, g: 0x1b, b: 0xc0 };
export const CHECK_CONTROL_COLOR: Rgb = { r: 0xdc, g: 0xeb, b: 0x46 };
export const COLOR_TOLERANCE = 40;

export function rgbToCss({ r, g, b }: Rgb): string {
  return `rgb(${r}, ${g}, ${b})`;
}
