import JSZip from 'jszip';
import { canvasOf, contextOf, imageBlob } from './video';
import { chooseDesktopDirectory, desktop, native } from './runtime';
import { download, numbered } from './exporter';
import type { GalleryItem, Rect } from './types';

export const target = 40;
type Tier = '主选' | '导入' | '备选';
export interface InputImage { path: string; blob: Blob }
interface Candidate extends InputImage { tag: string; tier: Tier }
export interface Picture extends Candidate { id: string; animated: boolean }
export interface Group { name: string; tag: string; images: Picture[]; key: string }
export interface Mark { decision: '通过' | '拒绝' | '待审'; crop: Rect | null }
export type Decisions = Record<string, Mark>;

const image = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;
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
  return items.map((item, index) => ({ path: (index + 1) + '-' + item.label + '.png', blob: item.png }));
}

export function fileInputs(files: readonly File[]): InputImage[] {
  return files.map(blob => ({ path: blob.webkitRelativePath || blob.name, blob }));
}

async function expand(input: InputImage): Promise<InputImage[]> {
  if (!/\.zip$/i.test(input.path)) return image.test(input.path) ? [input] : [];
  const archive = await JSZip.loadAsync(input.blob);
  const images: InputImage[] = [];
  for (const file of Object.values(archive.files)) {
    if (file.dir || !image.test(file.name) || file.name.startsWith('__MACOSX/')) continue;
    const blob = await file.async('blob');
    images.push({ path: input.path + '/' + file.name, blob });
  }
  return images;
}

async function digest(data: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}

function moving(path: string, data: ArrayBuffer): boolean {
  if (/\.gif$/i.test(path)) return true;
  const header = new TextDecoder('latin1').decode(data.slice(0, 4096));
  return header.includes('ANIM') || header.includes('acTL') || header.includes('avis');
}

export async function collect(inputs: readonly InputImage[], label: string): Promise<Group[]> {
  const names = new Map<string, string>();
  const queue: Candidate[] = [];
  const paths = inputs.map(file => ({ ...file, parts: file.path.split('/') }));
  const project = paths.some(({ parts }) => parts[1] === 'review' || parts[1] === 'import' && parts[2] === 'active');
  const tags = new Map<string, string>();
  if (project) {
    for (const { parts, blob } of paths) {
      if (parts.length !== 4 || parts[1] !== 'review' || !/\.txt$/i.test(parts[3]!)) continue;
      const name = parts[2]!;
      if (tags.has(name)) throw new Error(name + ' 有多份标签文件，请只保留一份');
      const tag = checkTag((await blob.text()).trim());
      tags.set(name, tag);
      names.set(tag, name);
    }
  }
  for (const { parts, path, blob } of paths) {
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
    for (const entry of await expand({ path, blob })) queue.push({ ...entry, tag, tier });
  }
  if (!queue.length) throw new Error('未找到可审图片。请选择图片、ZIP 或含 review / import/active 的项目根目录。');
  queue.sort((a, b) => order[a.tier] - order[b.tier] || sorter.compare(a.path, b.path));
  const sets = new Map<string, Map<string, Picture>>();
  for (const entry of queue) {
    const data = await entry.blob.arrayBuffer();
    const id = await digest(data);
    const set = sets.get(entry.tag) ?? new Map<string, Picture>();
    if (!set.has(id)) set.set(id, { ...entry, id, animated: moving(entry.path, data) });
    sets.set(entry.tag, set);
  }
  const groups: Group[] = [];
  for (const [tag, set] of sets) {
    const key = await digest(new TextEncoder().encode(JSON.stringify([tag, ...Array.from(set.keys()).sort()])).buffer);
    groups.push({ name: names.get(tag) ?? tag, tag, key, images: [...set.values()] });
  }
  return groups;
}

async function cropPNG(blob: Blob, crop: Rect): Promise<Blob> {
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
    zip.file(name, png ? await cropPNG(picture.blob, crop) : picture.blob);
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
