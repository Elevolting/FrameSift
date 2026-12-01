import type { Box, Point, Ratio, Rect, Size } from './types';

export const RATIOS: Readonly<Record<Ratio, number | null>> = {
  free: null, '1:1': 1, '4:3': 4 / 3, '3:4': 3 / 4, '16:9': 16 / 9,
  '9:16': 9 / 16, '3:2': 3 / 2, '2:3': 2 / 3, '2:1': 2,
};

export const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export function fullFrame(size: Size): Rect {
  return { x: 0, y: 0, width: size.width, height: size.height };
}

export function dragRect(start: Point, end: Point): Rect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y) };
}

export function fromBox(box: Box, size: Size): Rect {
  const [top, left, bottom, right] = box;
  return { x: left * size.width / 1000, y: top * size.height / 1000,
    width: (right - left) * size.width / 1000, height: (bottom - top) * size.height / 1000 };
}

export function fitCrop(rect: Rect, size: Size, ratio: Ratio, padding: number): Rect {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const width = rect.width * (1 + padding * 2);
  const height = rect.height * (1 + padding * 2);
  const value = RATIOS[ratio];

  if (value === null) {
    const x = clamp(Math.floor(cx - width / 2), 0, size.width - 1);
    const y = clamp(Math.floor(cy - height / 2), 0, size.height - 1);
    return { x, y, width: clamp(Math.ceil(cx + width / 2), x + 1, size.width) - x,
      height: clamp(Math.ceil(cy + height / 2), y + 1, size.height) - y };
  }

  const [unitW, unitH] = ratio.split(':').map(Number) as [number, number];
  const maxUnits = Math.floor(Math.min(size.width / unitW, size.height / unitH));
  if (!maxUnits) throw new RangeError(`源视频 ${size.width} × ${size.height} 无法容纳比例 ${ratio}`);
  const units = clamp(Math.ceil(Math.max(width / unitW, height / unitH)), 1, maxUnits);
  const outW = unitW * units;
  const outH = unitH * units;
  return { x: clamp(Math.round(cx - outW / 2), 0, size.width - outW),
    y: clamp(Math.round(cy - outH / 2), 0, size.height - outH), width: outW, height: outH };
}
