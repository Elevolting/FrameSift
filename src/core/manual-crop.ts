import { clamp, dragRect } from './crop-math';
import type { Point, Ratio, Rect, Size } from './types';

export const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
type Handle = typeof handles[number];
export interface Gesture { id: number; start: Point; before: Rect | null; mode: Handle | 'move' | 'draw' }

export function anchored(start: Point, end: Point, size: Size, ratio: Ratio): Rect | null {
  const free = dragRect(start, end);
  if (!free.width && !free.height) return null;
  if (ratio === 'free') return free.width && free.height ? free : null;
  const [w, h] = ratio.split(':').map(Number) as [number, number];
  const dx = end.x < start.x || end.x === start.x && start.x > size.width / 2 ? -1 : 1;
  const dy = end.y < start.y || end.y === start.y && start.y > size.height / 2 ? -1 : 1;
  const units = Math.min(Math.ceil(Math.max(free.width / w, free.height / h)),
    Math.floor((dx < 0 ? start.x : size.width - start.x) / w),
    Math.floor((dy < 0 ? start.y : size.height - start.y) / h));
  return units ? dragRect(start, { x: start.x + dx * units * w, y: start.y + dy * units * h }) : null;
}

export function adjust({ start, before: box, mode }: Gesture, point: Point, size: Size, ratio: Ratio): Rect | null {
  if (mode === 'draw' || !box) return anchored(start, point, size, ratio);
  const dx = point.x - start.x;
  const dy = point.y - start.y;
  if (mode === 'move') return { ...box, x: clamp(box.x + dx, 0, size.width - box.width),
    y: clamp(box.y + dy, 0, size.height - box.height) };
  const west = mode.includes('w');
  const north = mode.includes('n');
  const horizontal = west || mode.includes('e');
  const vertical = north || mode.includes('s');
  const anchor = { x: box.x + (west ? box.width : 0), y: box.y + (north ? box.height : 0) };
  const target = {
    x: clamp(box.x + (west ? 0 : box.width) + (horizontal ? dx : 0), 0, size.width),
    y: clamp(box.y + (north ? 0 : box.height) + (vertical ? dy : 0), 0, size.height),
  };
  if (ratio === 'free' || mode.length === 2) return anchored(anchor, target, size, ratio);
  const [w, h] = ratio.split(':').map(Number) as [number, number];
  const units = horizontal
    ? Math.min(Math.round(Math.abs(target.x - anchor.x) / w), Math.floor(size.height / h),
      Math.floor((target.x < anchor.x ? anchor.x : size.width - anchor.x) / w))
    : Math.min(Math.round(Math.abs(target.y - anchor.y) / h), Math.floor(size.width / w),
      Math.floor((target.y < anchor.y ? anchor.y : size.height - anchor.y) / h));
  if (!units) return null;
  const width = units * w;
  const height = units * h;
  return { width, height,
    x: horizontal ? anchor.x - (target.x < anchor.x ? width : 0) : clamp(Math.round(box.x + (box.width - width) / 2), 0, size.width - width),
    y: vertical ? anchor.y - (target.y < anchor.y ? height : 0) : clamp(Math.round(box.y + (box.height - height) / 2), 0, size.height - height) };
}
