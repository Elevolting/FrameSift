import { fileInputs, image } from './image-review';
import type { InputImage } from './image-review';
import { native } from './runtime';

export interface LibraryFile { path: string; directory?: string; asset?: string; version?: string; stamp?: string; paired?: boolean; folder?: string; load: () => Promise<InputImage> }
export interface Library { directory: string; folders: string[]; files: LibraryFile[] }

const key = 'framesift.library.folders.v1';

export function folders(): string[] {
  const saved: string[] = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(saved) || saved.some(path => typeof path !== 'string' || !path)) throw new Error('外置目录列表损坏');
  return saved;
}

export function remember(paths: string[]): void {
  localStorage.setItem(key, JSON.stringify(paths));
}

export function browserLibrary(files: File[]): Library {
  const directory = files[0]!.webkitRelativePath.split('/')[0]!;
  const entries = fileInputs(files).filter(f => image.test(f.path) && !/(^|\/)(\.framesift|\.framesift-plans|\.web-review|__MACOSX|\.git)\//.test(f.path));
  return { directory, folders: [], files: entries.map(file => ({ path: file.path.slice(directory.length + 1), folder: directory, load: async () => file })) };
}

export interface DiskEntry { directory:string; key:string; id:string; caption:boolean; asset:string; version:string }
export function diskFile(entry:DiskEntry): LibraryFile {
  const {directory,key:path,id,caption:paired,asset,version}=entry;
  if(!directory || !path || !image.test(path) || ![id,asset,version].every(s=>/^[a-f0-9]{64}$/.test(s)) || typeof paired !== 'boolean') throw new Error('图片清单字段无效');
  const folder = directory.split(/[\\/]/).at(-1) || 'images';
  return {
    path, directory, folder, stamp:id, paired, asset, version,
    async load() {
      const read = async (caption: boolean) => new Blob([await native<ArrayBuffer>('library_read', { directory, key:path, caption, expected:id })]);
      const blob = await read(false);
      const caption = paired ? await read(true) : null;
      return {path:folder+'/'+path, folder, galleryKey:asset,blob,...(caption ? {caption}: {})};
    },
  };
}

export async function desktopLibrary(directory: string): Promise<Library> {
  const result = await native<{ files: DiskEntry[]; folders: string[] }>('library_list', { directory });
  if (!result || !Array.isArray(result.folders) || result.folders.some(s => typeof s !== 'string' || !s)) throw new Error('子目录清单无效');
  const { files } = result;
  if (!Array.isArray(files) || files.some(f => !f || typeof f.key !== 'string' || !image.test(f.key)
    || !/^[a-f0-9]{64}$/.test(f.id) || typeof f.caption !== 'boolean')) throw new Error('图片目录清单无效');
  const sorter = new Intl.Collator('zh-CN', { numeric: true });
  return {directory,folders:result.folders.sort(sorter.compare),files:files.sort((a,b)=>sorter.compare(a.key,b.key)).map(diskFile)};
}
