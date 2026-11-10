import { describe, expect, it } from 'vitest';
import { placeTooltip } from './tooltip-position';

const viewport = { width: 320, height: 240 };

describe('placeTooltip', () => {
  it('есть место снизу → под якорем, по центру', () => {
    const anchor = { left: 100, top: 20, right: 140, bottom: 40 };
    expect(placeTooltip(anchor, { width: 100, height: 50 }, viewport)).toEqual({ left: 70, top: 46 });
  });

  it('снизу не помещается → над якорем', () => {
    const anchor = { left: 100, top: 180, right: 140, bottom: 200 };
    expect(placeTooltip(anchor, { width: 100, height: 50 }, viewport)).toEqual({ left: 70, top: 124 });
  });

  it('у левого и правого края прижимается к отступу, а не вылезает', () => {
    const left = { left: 0, top: 20, right: 20, bottom: 40 };
    const right = { left: 300, top: 20, right: 320, bottom: 40 };
    expect(placeTooltip(left, { width: 100, height: 50 }, viewport).left).toBe(8);
    expect(placeTooltip(right, { width: 100, height: 50 }, viewport).left).toBe(212);
  });

  it('ни снизу, ни сверху не помещается → остаётся в окне, пусть и поверх якоря', () => {
    const anchor = { left: 100, top: 100, right: 140, bottom: 120 };
    expect(placeTooltip(anchor, { width: 300, height: 180 }, viewport)).toEqual({ left: 8, top: 52 });
  });
});
