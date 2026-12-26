import JSZip from 'jszip';
import { canvasOf, contextOf, imageBlob } from './video';
import { chooseDesktopDirectory, desktop, native } from './runtime';
import { download, numbered, normalizeCaption } from './exporter';
import type { GalleryItem, Rect } from './types';

export const target = 40;
type Tier = '主选' | '导入' | '备选';
export interface InputImage { galleryKey?: string; path: string; blob: Blob; caption?: Blob; folder?: string }
type Candidate = ReviewInput & { tag: string; tier: Tier };
export interface Picture {
  legacy?:string; galleryKey?: string; path: string; tag: string; tier: Tier; id: string; animated: boolean;
  caption?: Blob; readCaption?: () => Promise<Blob>; read: () => Promise<Blob>;
}
export interface Group { sharedWorkspace?: string; name: string; tag: string; images: Picture[]; key: string; scope: string }
export interface Mark { decision: '通过' | '拒绝' | '待审' | '待定' | '修图' | '重裁' | '重标' | '疑似重复'; crop: Rect | null }
export type Decisions = Record<string, Mark>;

export const image = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;
const valid = /^[A-Za-z0-9][A-Za-z0-9_()-]{0,119}$/;
const reserved = /^(con|aux|prn|nul|com[1-9]|lpt[1-9])$/i;
const order = { '主选': 0, '导入': 1, '备选': 2 };
const sorter = new Intl.Collator('zh-CN', { numeric: true });

function checkTag(tag: string): string {
  if (!valid.test(tag) || reserved.test(tag)) {
    throw new Error('标签须以英文字母或数字开头，限 120 位，可含 _ - ( )，请避开系统保留名。当前标签为 ' + tag);
  }
  return tag;
}

export function galleryInputs(items: readonly GalleryItem[]): InputImage[] {
  return items.map((item, index) => {
    const caption = normalizeCaption(item.trigger, item.caption);
    return { galleryKey: item.id, path: (index + 1) + '-' + item.label + '.png', blob: item.png,
      ...(caption ? { caption: new Blob([caption], { type: 'text/plain' }) } : {}) };
  });
}

export function fileInputs(files: readonly File[]): InputImage[] {
  const entries = files.map(blob => ({ path: blob.webkitRelativePath || blob.name, blob }));
  const texts = new Map(entries.filter(f => /\.txt$/i.test(f.path)).map(f => [f.path.toLowerCase(), f.blob]));
  return entries.map(entry => {
    const caption = texts.get(captionKey(entry.path));
    return image.test(entry.path) && caption ? { ...entry, caption } : entry;
  });
}

export function captionKey(path: string): string {
  return path.toLowerCase().replace(/\.[^.]+$/, '.txt');
}

async function* expand(input: InputImage, signal: AbortSignal): AsyncGenerator<InputImage> {
  if (!/\.zip$/i.test(input.path)) {
    if (image.test(input.path)) yield input;
    return;
  }
  const archive = await JSZip.loadAsync(input.blob);
  const texts = new Map(Object.values(archive.files).filter(f => !f.dir && /\.txt$/i.test(f.name)).map(f => [f.name.toLowerCase(), f]));
  for (const file of Object.values(archive.files).sort((a, b) => sorter.compare(a.name, b.name))) {
    signal.throwIfAborted();
    if (file.dir || !image.test(file.name) || file.name.startsWith('__MACOSX/')) continue;
    const blob = await file.async('blob');
    const text = texts.get(captionKey(file.name));
    yield { path: input.path + '/' + file.name, blob, ...(text ? { caption: await text.async('blob') } : {}) };
  }
}

export async function digest(data: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}

export function moving(path: string, data: ArrayBuffer): boolean {
  if (/\.gif$/i.test(path)) return true;
  const header = new TextDecoder('latin1').decode(data.slice(0, 4096));
  return header.includes('ANIM') || header.includes('acTL') || header.includes('avis');
}

type Report = (processed: number, total: number, unique: number) => void;

interface Deferred { path: string; folder: string; load: () => Promise<InputImage> }
export type ReviewInput = InputImage | Deferred;
export interface Batch {
  name: string;
  count: number;
  read: (signal: AbortSignal, report: Report) => Promise<Group>;
}

function handoff(parts: string[]): boolean {
  return parts[1] === 'review' && ['fst', 'scd'].includes(parts[3]!) || parts[1] === 'import' && parts[2] === 'active';
}

export async function batches(inputs: readonly ReviewInput[], label: string, signal: AbortSignal, report: Report): Promise<Batch[]> {
  if (label !== 'folders' || inputs.some(item => handoff(item.path.split('/')))) {
    const groups = await collect(inputs, label === 'folders' ? 'my_set' : label, signal, report);
    return groups.map(group => ({ name: group.name, count: group.images.length, read: async () => group }));
  }
  const folders = new Map<string, ReviewInput[]>();
  for (const item of inputs) {
    const parts = item.path.split('/');
    if (parts.some(part => ['.framesift', '.framesift-plans', '.web-review', '.git', '__MACOSX'].includes(part))) continue;
    if (!image.test(item.path) && !/\.zip$/i.test(item.path)) continue;
    const parent = parts.slice(0, -1).join('/');
    const entries = folders.get(parent) ?? [];
    entries.push(item);
    folders.set(parent, entries);
  }
  if (!folders.size) throw new Error('文件夹中没有支持的图片或 ZIP');
  return [...folders].sort(([a], [b]) => sorter.compare(a, b)).map(([parent, files]) => {
    const leaf = parent.split('/').at(-1)!;
    const name = parent.split('/').slice(1).join('/') || leaf || 'my_set';
    const tag = valid.test(leaf) && !reserved.test(leaf) ? leaf : 'my_set';
    return { name, count: files.length, async read(signal, report) {
      const entries = files.map(file => ({ ...file, folder: leaf, path: leaf + '/' + file.path.split('/').at(-1) }));
      const [group] = await collect(entries, 'my_set', signal, report);
      return { ...group!, name, tag };
    } };
  });
}

async function collect(inputs: readonly ReviewInput[], label: string, signal: AbortSignal,
  report: (processed: number, total: number, unique: number) => void): Promise<Group[]> {
  const names = new Map<string, string>();
  const queue: Candidate[] = [];
  const paths = inputs.map(file => ({ ...file, parts: file.path.split('/') }));
  const project = paths.some(({ parts }) => handoff(parts));
  const first = inputs[0];
  const folder = first?.folder ?? (first && 'blob' in first && first.blob instanceof File ? first.blob.webkitRelativePath.split('/')[0] : '');
  const tags = new Map<string, string>();
  if (project) {
    for (const input of paths) {
      if (!('blob' in input)) continue;
      const { parts, blob } = input;
      if (parts.length !== 4 || parts[1] !== 'review' || !/\.txt$/i.test(parts[3]!)) continue;
      const name = parts[2]!;
      if (tags.has(name)) throw new Error(name + ' 有多份标签文件，请只保留一份');
      const tag = checkTag((await blob.text()).trim());
      tags.set(name, tag);
      names.set(tag, name);
    }
  }
  for (const input of paths) {
    const { parts, path } = input;
    if (parts.includes('.framesift') || parts.includes('.framesift-plans') || parts.includes('.web-review') || parts.includes('__MACOSX')) continue;
    if (!image.test(path) && !/\.zip$/i.test(path)) continue;
    let tier: Tier = '导入';
    let tag = label;
    if (project) {
      if (parts[1] === 'review' && ['fst', 'scd'].includes(parts[3]!)) {
        const name = parts[2]!;
        if (!tags.has(name)) throw new Error('缺少标签文本：' + name);
        tag = tags.get(name)!;
        tier = parts[3] === 'fst' ? '主选' : '备选';
      } else if (parts[1] === 'import' && parts[2] === 'active' && parts.length >= 5) {
        tag = checkTag(parts[3]!);
      } else continue;
    }
    queue.push({ ...input, tag, tier });
  }
  if (!queue.length) throw new Error('未找到可审图片。请选择图片、ZIP 或含 review / import/active 的项目根目录。');
  queue.sort((a, b) => order[a.tier] - order[b.tier] || sorter.compare(a.path, b.path));
  const sets = new Map<string, Map<string, Picture>>();
  let unique = 0;
  let lastUpdate = 0;
  for (const [i, input] of queue.entries()) {
    signal.throwIfAborted();
    const { tier, tag } = input;
    const set = sets.get(tag) ?? new Map<string, Picture>();
    const file = 'load' in input ? await input.load() : input;
    for await (const entry of expand(file, signal)) {
      signal.throwIfAborted();
      const data = await entry.blob.arrayBuffer();
      const id = await digest(data);
      if (!set.has(id)) {
        const read = 'load' in input ? verifiedReader(input, id) : storedReader(entry.blob);
        set.set(id, { ...(entry.galleryKey ? { galleryKey: entry.galleryKey } : {}), path: entry.path, id, tag, tier, animated: moving(entry.path, data), read,
          ...(entry.caption ? { caption: entry.caption } : {}) });
        unique++;
      }
      if (performance.now() - lastUpdate > 100) {
        report(i + 1, queue.length, unique);
        lastUpdate = performance.now();
      }
    }
    if (set.size) sets.set(tag, set);
  }
  signal.throwIfAborted();
  if (!unique) throw new Error('所选文件或压缩包中没有支持的图片');
  const groups: Group[] = [];
  for (const [tag, set] of sets) {
    const key = await digest(new TextEncoder().encode(JSON.stringify([tag, ...Array.from(set.keys()).sort()])).buffer);
    const scope = JSON.stringify([label, folder, tag]);
    groups.push({ name: names.get(tag) ?? tag, tag, key, scope, images: [...set.values()] });
  }
  return groups;
}

function storedReader(blob: Blob): () => Promise<Blob> {
  return async () => blob;
}

function verifiedReader(input: Deferred, id: string): () => Promise<Blob> {
  return async () => {
    const { blob } = await input.load();
    if (await digest(await blob.arrayBuffer()) !== id) throw new Error(input.path + ' 已变更，请刷新目录后重新送审');
    return blob;
  };
}

export async function cropPNG(blob: Blob, crop: Rect): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const { x, y, width, height } = crop;
    const canvas = canvasOf(width, height);
    contextOf(canvas, false).drawImage(bitmap, x, y, width, height, 0, 0, width, height);
    return await imageBlob(canvas, 'image/png');
  } finally { bitmap.close(); }
}

export async function exportImages(label: string, list: readonly Picture[], marks: Decisions, project: string | null): Promise<string | null> {
  const tag = checkTag(label.trim());
  if (!list.length) throw new Error('请先通过至少一张图片');
  const directory = desktop ? await chooseDesktopDirectory('选择终审输出根目录') : null;
  if (desktop && !directory) return null;
  const zip = new JSZip();
  const prefix = project ?? tag;
  for (const [index, picture] of list.entries()) {
    const crop = marks[picture.id]?.crop;
    const png = crop && !picture.animated;
    const ext = png ? 'png' : picture.path.split('.').at(-1)!.toLowerCase();
    const name = numbered(prefix, index + 1) + '.' + ext;
    const blob = await picture.read();
    zip.file(name, png ? await cropPNG(blob, crop) : blob);
    if (picture.caption) {
      const text = numbered(prefix, index + 1) + '.txt';
      if (text.toLowerCase() === tag.toLowerCase() + '.txt') throw new Error('标签名与配对文本重名，请修改导出标签');
      zip.file(text, picture.caption);
    }
  }
  zip.file(tag + '.txt', tag);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  if (desktop) {
    const header = JSON.stringify({ directory, tag, prefix }) + '\n';
    return native<string>('export_review', await new Blob([header, blob]).arrayBuffer());
  }
  download(blob, tag + '.zip');
  return tag + '.zip';
}
