import JSZip from 'jszip';
import { writeDesktopPair } from './runtime';
import type { Directory, GalleryItem } from './types';

export function normalizeCaption(trigger: string, caption: string): string {
  const prefix = trigger.trim().replace(/(?:\s*,)+\s*$/, '').trim();
  const body = caption.trim();
  return [prefix, body].filter(Boolean).join(', ');
}

function cleanName(value: string): string {
  const clean = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '').slice(0, 74).replace(/[. ]+$/, '');
  return !clean || /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(clean) ? '_' + (clean || '未分类') : clean;
}

export function datasetItems(items: readonly GalleryItem[], minSide: number): GalleryItem[] {
  if (!Number.isInteger(minSide) || minSide < 0) throw new RangeError('最小边长必须是非负整数');
  return items.filter(item => Math.min(item.width, item.height) >= minSide);
}

interface TargetItem {
  path: string;
  stem: string;
  item: GalleryItem;
}
function organize(items: readonly GalleryItem[]): TargetItem[] {
  const directoryByRole = new Map<string, string>();
  const occupied = new Set<string>();
  return items.map(item => {
    const key = item.roleId ?? `label:${item.label}`;
    let path = directoryByRole.get(key);
    if (path === undefined) {
      const base = cleanName(item.label);
      path = base;
      for (let suffix = 2; occupied.has(path.toLowerCase()); suffix++) path = `${base}_${suffix}`;
      directoryByRole.set(key, path);
      occupied.add(path.toLowerCase());
    }
    const source = cleanName(item.source.name.replace(/\.[^.]+$/, ''));
    return { path, stem: `${source}_${String(Math.round(item.time * 1_000_000)).padStart(9, '0')}`, item };
  });
}

function allocate(stem: string, occupied: Set<string>): string {
  let candidate = stem;
  for (let suffix = 2; [candidate + '.png', candidate + '.txt'].some(name => occupied.has(name.toLowerCase())); suffix++) {
    candidate = `${stem}_${suffix}`;
  }
  occupied.add(candidate.toLowerCase() + '.png');
  occupied.add(candidate.toLowerCase() + '.txt');
  return candidate;
}

export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 15000);
}

export async function exportZip(items: readonly GalleryItem[]): Promise<void> {
  const zip = new JSZip();
  const used = new Set<string>();
  for (const { path, stem, item } of organize(items)) {
    const name = allocate(`${path}/${stem}`, used);
    zip.file(name + '.png', item.png);
    zip.file(name + '.txt', normalizeCaption(item.trigger, item.caption));
  }
  download(await zip.generateAsync({ type: 'blob', compression: 'STORE' }), 'FrameSift-dataset.zip');
}

async function listNames(directory: FileSystemDirectoryHandle): Promise<Set<string>> {
  const names = new Set<string>();
  const enumerable = directory as FileSystemDirectoryHandle & { keys(): AsyncIterableIterator<string> };
  for await (const name of enumerable.keys()) names.add(name.toLowerCase());
  return names;
}

async function writeFile(directory: FileSystemDirectoryHandle, name: string, content: Blob | string): Promise<void> {
  const file = await directory.getFileHandle(name, { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(content);
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      if (!(abortError instanceof TypeError)) throw new AggregateError([error, abortError], `无法写入并关闭 ${name}`);
    }
    throw error;
  }
}

export async function exportDirectory(root: Directory, items: readonly GalleryItem[]): Promise<void> {
  const permission = await root.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') throw new DOMException('请授予所选数据集目录写入权限', 'NotAllowedError');
  const write = async (): Promise<void> => {
    const paths = new Map<string, { handle: FileSystemDirectoryHandle; used: Set<string> }>();
    let written = 0;
    for (const { path, stem, item } of organize(items)) {
      let target = paths.get(path);
      if (!target) {
        const handle = await root.getDirectoryHandle(path, { create: true });
        target = { handle, used: await listNames(handle) };
        paths.set(path, target);
      }
      const name = allocate(stem, target.used);
      const png = name + '.png';
      const txt = name + '.txt';
      const created: string[] = [];
      try {
        created.push(txt);
        await writeFile(target.handle, txt, normalizeCaption(item.trigger, item.caption));
        created.push(png);
        await writeFile(target.handle, png, item.png);
        written++;
      } catch (error) {
        const cleanup = await Promise.allSettled(created.map(async file => {
          try {
            await target.handle.removeEntry(file);
          } catch (cleanupError) {
            if (!(cleanupError instanceof DOMException && cleanupError.name === 'NotFoundError')) throw cleanupError;
          }
        }));
        const failed = cleanup.flatMap(result => result.status === 'rejected' ? [String(result.reason)] : []);
        throw new Error(`已写入 ${written} 对文件，写入 ${path}/${name} 失败：${String(error)}${failed.length ? '；清理失败：' + failed.join('、') : ''}`, { cause: error });
      }
    }
  };
  await navigator.locks.request('framesift-directory-export', write);
}

export async function exportDesktopDirectory(directory: string, items: readonly GalleryItem[]): Promise<void> {
  let written = 0;
  for (const { path: role, stem, item } of organize(items)) {
    try {
      await writeDesktopPair({ directory, role, stem, caption: normalizeCaption(item.trigger, item.caption) }, item.png);
      written++;
    } catch (error) {
      throw new Error(`已写入 ${written} 对文件，写入 ${role}/${stem} 失败：${String(error)}`, { cause: error });
    }
  }
}

export function savePNG(item: GalleryItem): void {
  download(item.png, `${cleanName(item.source.name.replace(/\.[^.]+$/, ''))}_${Math.round(item.time * 1_000_000)}.png`);
}
