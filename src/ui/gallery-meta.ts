import type { GalleryItem } from '../core/types';
import type { LibraryFile } from '../core/library';
import type { Mark } from '../core/image-review';
import { frameStem } from '../core/exporter';
import { joinFile } from './gallery-location';
import { element, query } from './common';
import type { App } from './common';

export type Asset = GalleryItem | LibraryFile;
export const assetKey = (a: Asset) => 'png' in a ? a.id : a.asset ?? a.stamp ?? a.path;
export const assetName = (a: Asset) => 'png' in a ? frameStem(a) + '.png' : a.path.split('/').at(-1)!;
export const assetPath = (a: Asset) => 'png' in a ? assetName(a) : joinFile(a.directory ?? '', a.path);
interface Details { star: boolean; rating: number; tags: string; group: string; state: Mark['decision'] }
const empty: Details = { star: false, rating: 0, tags: '', group: '', state: '待审' };

export async function galleryMeta(app: App) {
  const prefix = 'framesift.labels.' + (app.project?.id ?? 'local') + '.';
  const labels=new Map((await app.storage.labels()).map(row=>[row.id,row.data]));
  const pending=new Map<string,string>();
  function save(id:string,data:string):void{
    labels.set(id,data);
    if(!pending.size)queueMicrotask(()=>{
      const rows=[...pending].map(([id,data])=>({id,data}));
      pending.clear();
      void app.storage.storeLabels(rows).catch((e:Error)=>app.notice('保存图片标记失败 · '+e.message,'error'));
    });
    pending.set(id,data);
  }
  const values = new Map<string, Details>();
  const decisions = new Map<string, Mark['decision']>();
  let scope: string | null = null;
  function activate(name:string,keys:string[]):void {
    decisions.clear();
    for(const key of keys)decisions.set(key,'待审');
    scope=name;
    const label=document.getElementById('desk-scope');
    if (label) {label.textContent='审核 · '+name; label.title=name;label.hidden=false;}
  }
  function migrate(file:LibraryFile):void {
    if(!file.asset || !file.stamp || values.has(file.asset)) return;
    const old=localStorage.getItem(prefix+file.stamp);
    if(old && !labels.has(file.asset)) save(file.asset,old);
  }
  function scoped(key:string,row:Details):Details {
    return scope === null ? row : {...row,state:decisions.get(key) ?? '待审'};
  }
  function get(key: string): Details {
    const value = values.get(key);
    if (value) return scoped(key,value);
    const raw = labels.get(key) ?? localStorage.getItem(prefix + key);
    if (!raw) return scoped(key,empty);
    const row: Details = JSON.parse(raw);
    if (!row || typeof row.star !== 'boolean' || typeof row.tags !== 'string' || typeof row.group !== 'string'
      || !Number.isInteger(row.rating) || row.rating < 0 || row.rating > 5 || !['通过','拒绝','待审'].includes(row.state)) {
      throw new Error('图片标记格式无效 · ' + key);
    }
    values.set(key, row);
    return scoped(key,row);
  }
  function patch(key: string, changes: Partial<Details>): void {
    const next = { ...get(key), ...changes, state:'待审' as const };
    save(key,JSON.stringify(next));
    values.set(key, next);
  }
  function status(key: string, state: Mark['decision']): void {
    decisions.set(key,state);
  }
  function badge(card: HTMLElement, asset: Asset): void {
    const d = get(assetKey(asset));
    const label = [d.star ? '★' : '', d.rating ? d.rating + '分' : '', d.state === '待审' ? '' : d.state, d.group, d.tags].filter(Boolean).join(' · ');
    if (!label) return;
    const mark = element('span', 'asset-badge truncate', label);
    mark.title = label;
    card.append(mark);
  }
  return { get, patch, status, badge,activate,migrate, inQueue:(key:string)=>scope===null||decisions.has(key) };
}

export type Meta = Awaited<ReturnType<typeof galleryMeta>>;

export function galleryView(root: HTMLElement, meta: Meta, redraw: () => void) {
  const select = query<HTMLSelectElement>(root,'#desk-sort');
  const filter = query<HTMLSelectElement>(root,'#desk-filter');
  const search = query<HTMLInputElement>(root,'#desk-search');
  const scale = query<HTMLInputElement>(root,'#desk-scale');
  const fonts = query<HTMLSelectElement>(root,'#desk-font');
  const layout = query(root,'.library-layout');
  const width=query<HTMLInputElement>(root,'#desk-width');
  const theme=query<HTMLSelectElement>(root,'#desk-theme');
  const view=query<HTMLSelectElement>(root,'#desk-view');
  const system=matchMedia('(prefers-color-scheme: dark)');
  theme.value=localStorage.getItem('framesift.theme')??'auto';
  view.value=localStorage.getItem('framesift.gallery.view')??'gallery';
  width.value=localStorage.getItem('framesift.gallery.width')??'264';
  function appearance():void{
    document.documentElement.classList.toggle('night',theme.value==='dark'||(theme.value==='auto'&&system.matches));
    layout.dataset.view=view.value;
    root.style.setProperty('--side',width.value+'px');
    localStorage.setItem('framesift.theme',theme.value);
    localStorage.setItem('framesift.gallery.view',view.value);
    localStorage.setItem('framesift.gallery.width',width.value);
    window.dispatchEvent(new Event('gallery-layout'));
  }
  system.addEventListener('change',appearance);
  width.oninput=theme.onchange=view.onchange=appearance;
  appearance();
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
  if(localStorage.getItem('framesift.gallery.fold')==='1'){layout.classList.add('no-side');fold.textContent='展开目录';}
  fold.onclick = () => {
    const hidden = layout.classList.toggle('no-side');
    localStorage.setItem('framesift.gallery.fold',hidden?'1':'0');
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
        case 'outside': return !meta.inQueue(assetKey(a));
        case '待审': return meta.inQueue(assetKey(a)) && d.state==='待审';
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
