import type { GalleryItem } from '../core/types';
import type { LibraryFile } from '../core/library';
import type { Mark } from '../core/image-review';
import { frameStem } from '../core/exporter';
import { joinFile } from './gallery-location';
import { element, query } from './common';
import type { App } from './common';

export type Asset = GalleryItem | LibraryFile;
export const assetKey = (a: Asset) => 'png' in a ? a.id : a.stamp ?? a.path;
export const assetName = (a: Asset) => 'png' in a ? frameStem(a) + '.png' : a.path.split('/').at(-1)!;
export const assetPath = (a: Asset) => 'png' in a ? assetName(a) : joinFile(a.directory ?? '', a.path);
interface Details { star: boolean; rating: number; tags: string; group: string; state: Mark['decision'] }
const empty: Details = { star: false, rating: 0, tags: '', group: '', state: '待审' };

export function galleryMeta(app: App) {
  const prefix = 'framesift.labels.' + (app.project?.id ?? 'local') + '.';
  const values = new Map<string, Details>();
  function get(key: string): Details {
    const value = values.get(key);
    if (value) return value;
    const raw = localStorage.getItem(prefix + key);
    if (!raw) return empty;
    const row: Details = JSON.parse(raw);
    if (!row || typeof row.star !== 'boolean' || typeof row.tags !== 'string' || typeof row.group !== 'string'
      || !Number.isInteger(row.rating) || row.rating < 0 || row.rating > 5 || !['通过','拒绝','待审'].includes(row.state)) {
      throw new Error('图片标记格式无效 · ' + key);
    }
    values.set(key, row);
    return row;
  }
  function patch(key: string, changes: Partial<Details>): void {
    const next = { ...get(key), ...changes };
    localStorage.setItem(prefix + key, JSON.stringify(next));
    values.set(key, next);
  }
  function status(key: string, state: Mark['decision']): void {
    if (get(key).state !== state) patch(key, { state });
  }
  function badge(card: HTMLElement, asset: Asset): void {
    const d = get(assetKey(asset));
    const label = [d.star ? '★' : '', d.rating ? d.rating + '分' : '', d.state === '待审' ? '' : d.state, d.group, d.tags].filter(Boolean).join(' · ');
    if (!label) return;
    const mark = element('span', 'asset-badge truncate', label);
    mark.title = label;
    card.append(mark);
  }
  return { get, patch, status, badge };
}

export type Meta = ReturnType<typeof galleryMeta>;

export function galleryView(root: HTMLElement, meta: Meta, redraw: () => void) {
  const select = query<HTMLSelectElement>(root,'#desk-sort');
  const filter = query<HTMLSelectElement>(root,'#desk-filter');
  const search = query<HTMLInputElement>(root,'#desk-search');
  const scale = query<HTMLInputElement>(root,'#desk-scale');
  const fonts = query<HTMLSelectElement>(root,'#desk-font');
  const layout = query(root,'.library-layout');
  const numeric = new Intl.Collator('zh-CN',{numeric:true});
  select.value = localStorage.getItem('framesift.gallery.sort') ?? '';
  scale.value = localStorage.getItem('framesift.gallery.scale') ?? '224';
  fonts.value = localStorage.getItem('framesift.gallery.font') ?? '14';
  function size(): void {
    root.style.setProperty('--thumb', scale.value + 'px');
    document.documentElement.style.setProperty('--gallery-font', fonts.value + 'px');
    localStorage.setItem('framesift.gallery.scale',scale.value);
    localStorage.setItem('framesift.gallery.font',fonts.value);
  }
  scale.oninput = fonts.onchange = size;
  size();
  const fold = query(root,'#desk-toggle');
  fold.onclick = () => {
    const hidden = layout.classList.toggle('no-side');
    fold.textContent = hidden ? '展开目录' : '收起目录';
  };
  select.onchange = () => { localStorage.setItem('framesift.gallery.sort',select.value); redraw(); };
  filter.onchange = redraw;
  let timer = 0;
  search.oninput = () => { clearTimeout(timer); timer = window.setTimeout(redraw,180); };
  function arrange<T extends Asset>(list: T[]): T[] {
    const term = search.value.trim().toLowerCase();
    const info = (a: T) => meta.get(assetKey(a));
    const rows = list.filter(a => {
      const d = info(a);
      if (term && ![assetPath(a),d.group,d.tags].some(s=>s.toLowerCase().includes(term))) return false;
      switch (filter.value) {
        case 'star': return d.star;
        case 'top': return d.rating >= 4;
        case 'txt': return 'png' in a ? !!(a.trigger || a.caption) : !!a.paired;
        case 'bare': return 'png' in a ? !(a.trigger || a.caption) : !a.paired;
        case '': return true;
        default: return d.state === filter.value;
      }
    });
    const byName = (a:T,b:T) => numeric.compare(assetName(a),assetName(b));
    switch (select.value) {
      case 'name': return rows.sort(byName);
      case 'reverse': return rows.sort((a,b)=>byName(b,a));
      case 'rating': return rows.sort((a,b)=>info(b).rating-info(a).rating || byName(a,b));
      case 'group': return rows.sort((a,b)=>numeric.compare(info(a).group,info(b).group) || byName(a,b));
      case 'state': return rows.sort((a,b)=>numeric.compare(info(a).state,info(b).state) || byName(a,b));
      default: return rows;
    }
  }
  return { arrange, filtered: () => !!(filter.value || search.value.trim()), clear: () => { search.value = filter.value = ''; } };
}
