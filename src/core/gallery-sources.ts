import type { GalleryItem } from './types';

export interface Category { id: string; name: string }
export interface GallerySource extends Category { items: GalleryItem[] }

export function gallerySources(gallery: readonly GalleryItem[]): GallerySource[] {
  const groups = new Map<string, GallerySource>();
  for (const item of gallery) {
    const image = item.source.kind === 'image';
    const id = image ? 'images' : item.source.id;
    const group = groups.get(id) ?? { id, name: image ? '图片裁剪' : item.source.name, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
}
