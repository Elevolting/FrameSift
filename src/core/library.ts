import { captionKey, fileInputs, image } from './image-review';
import type { InputImage } from './image-review';
import { native } from './runtime';

export interface LibraryFile { path: string; folder?: string; load: () => Promise<InputImage> }
export interface Library { directory: string; files: LibraryFile[] }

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
  return { directory, files: entries.map(file => ({ path: file.path.slice(directory.length + 1), folder: directory, load: async () => file })) };
}

export async function desktopLibrary(directory: string): Promise<Library> {
  const paths = await native<string[]>('library_list', { directory });
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) throw new Error('图片目录清单无效');
  const names = new Set(paths.map(path => path.toLowerCase()));
  const folder = directory.split(/[\\/]/).at(-1) || 'images';
  const files = paths.filter(path => image.test(path)).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
  return { directory, files: files.map(path => ({
    path, folder,
    async load() {
      const read = async (caption: boolean) => new Blob([await native<ArrayBuffer>('library_read', { directory, key: path, caption })]);
      const blob = await read(false);
      const caption = names.has(captionKey(path)) ? await read(true) : null;
      return { path: folder + '/' + path, folder, blob, ...(caption ? { caption } : {}) };
    },
  })) };
}
