import { native } from './runtime';
import type { Directory } from './types';

export type Root = string | Directory;
export const folders = ['sources', 'references', 'captures', 'gallery', 'dataset', 'exports'] as const;
export type Output = 'dataset' | 'exports';

async function entries(root: Directory): Promise<Set<string>> {
  const listing = root as Directory & { keys(): AsyncIterableIterator<string> };
  const names = new Set<string>();
  for await (const key of listing.keys()) {
    names.add(key);
    if (names.has('project.json') && names.has('.framesift')) break;
  }
  return names;
}

export async function resolveRoot(directory: Root, create: boolean): Promise<Root> {
  if (typeof directory === 'string') return native<string>('workspace_resolve', { directory, create });
  if (await directory.queryPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('请重新授权工作区读写权限');
  const names = await entries(directory);
  if (names.has('project.json')) {
    const data = await (await directory.getFileHandle('project.json')).getFile();
    const content = await data.text();
    if (/"format"\s*:\s*"FrameSift\/1"/.test(content)) return directory;
  }
  if (names.has('.framesift')) return await directory.getDirectoryHandle('.framesift') as Directory;
  if (!create) throw new Error('找不到项目，请重新选择工作区');
  const root = names.size ? await directory.getDirectoryHandle('.framesift', { create: true }) as Directory : directory;
  for (const name of folders) await root.getDirectoryHandle(name, { create: true });
  const manifest = { format: 'FrameSift/1', id: crypto.randomUUID(), revision: crypto.randomUUID(),
    gallery: [], roles: [], sources: [] };
  await write(root, 'project.json', new Blob([JSON.stringify(manifest)]), null);
  return root;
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
