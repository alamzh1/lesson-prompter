const EDGE_MARGIN = 8;
const ANCHOR_GAP = 6;

export interface AnchorBox { left: number; top: number; right: number; bottom: number }
export interface Size { width: number; height: number }

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/** Подсказка не должна выйти за край окна: снаружи окна её рисовать негде. */
export function placeTooltip(anchor: AnchorBox, size: Size, viewport: Size): { left: number; top: number } {
  const maxTop = viewport.height - size.height - EDGE_MARGIN;
  const below = anchor.bottom + ANCHOR_GAP;
  const above = anchor.top - ANCHOR_GAP - size.height;
  const top = below <= maxTop ? below : above >= EDGE_MARGIN ? above : clamp(below, EDGE_MARGIN, maxTop);
  const left = clamp((anchor.left + anchor.right - size.width) / 2, EDGE_MARGIN, viewport.width - size.width - EDGE_MARGIN);
  return { left, top };
}
