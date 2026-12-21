import { native } from './runtime';
import type { Output, Root } from './project-files';
import type { Storage } from './storage';
import type { Directory } from './types';

export type Destination = Output | 'cache';
export type DesktopPaths = Record<Destination, string>;

export function desktopPaths(directory: string): Promise<DesktopPaths> {
  return native<DesktopPaths>('workspace_paths', { directory, update: null });
}

export async function destination(directory: Root, storage: Storage, name: Output): Promise<Root> {
  if (typeof directory === 'string') return native<string>('workspace_destination', { directory, name });
  const handle = await storage.output(name) ?? await directory.getDirectoryHandle(name, { create: true }) as Directory;
  if (await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('未取得目录写入权限：' + handle.name);
  return handle;
}
