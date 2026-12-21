import { native } from './runtime';
import type { Directory } from './types';

export type Root = string | Directory;
export const folders = ['sources', 'references', 'captures', 'gallery', 'dataset', 'exports'] as const;
export type Folder = typeof folders[number];

export async function initialize(root: Root): Promise<void> {
  if (typeof root === 'string') return native<void>('workspace_init', { directory: root });
  const listing = root as Directory & { keys(): AsyncIterableIterator<string> };
  if (!(await listing.keys().next()).done) throw new Error('新项目需要空目录，已有项目请用「打开工作区」');
  for (const name of folders) await root.getDirectoryHandle(name, { create: true });
}

export async function subfolder(root: Root, child: Folder): Promise<Root> {
  return typeof root === 'string' ? root + '\\' + child : await root.getDirectoryHandle(child) as Directory;
}

async function location(root: Directory, key: string): Promise<[FileSystemDirectoryHandle, string]> {
  const parts = key.split('/');
  if (parts.length === 1) return [root, key];
  return [await root.getDirectoryHandle(parts[0]!), parts[1]!];
}

export async function read(root: Root, key: string, type: string): Promise<Blob> {
  if (typeof root === 'string') {
    const data = await native<ArrayBuffer>('workspace_read', { directory: root, key });
    return new Blob([data], { type });
  }
  const [parent, name] = await location(root, key);
  const file = await (await parent.getFileHandle(name)).getFile();
  return file.slice(0, file.size, type);
}

export async function write(root: Root, key: string, blob: Blob, revision: string | null): Promise<void> {
  if (typeof root === 'string') {
    const header = JSON.stringify({ directory: root, key, revision }) + '\n';
    return native<void>('workspace_write', await new Blob([header, blob]).arrayBuffer());
  }
  const [parent, name] = await location(root, key);
  await navigator.locks.request('framesift-write-' + key, async () => {
    if (revision !== null) {
      const old = JSON.parse(await (await (await parent.getFileHandle(name)).getFile()).text());
      if (old?.format !== 'FrameSift/1' || old.revision !== revision) throw new Error('项目已改变，请重新打开工作区');
    } else {
      try {
        await parent.getFileHandle(name);
        throw new Error('文件已存在，拒绝覆盖：' + key);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
    }
    const file = await parent.getFileHandle(name, { create: true });
    const stream = await file.createWritable();
    await blob.stream().pipeTo(stream);
  });
}
