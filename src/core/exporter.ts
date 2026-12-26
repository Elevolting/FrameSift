import type { Project } from './project';
import { write } from './project-files';
import JSZip from 'jszip';
import { desktop, native, writeDesktopPair } from './runtime';
import type { Directory, ExportManifestEntry, GalleryItem, Json } from './types';

const MANIFEST_NAME = 'metadata.jsonl';
const DATASET_CONFIG_NAME = 'dataset_config.toml';
const MAX_CONCEPT_REPEATS = 10;
const DESKTOP_BATCH_BYTES = 16 * 1024 * 1024;
const DESKTOP_BATCH_ITEMS = 128;

export function normalizeCaption(trigger: string, caption: string): string {
  const prefix = trigger.trim().replace(/(?:\s*,)+\s*$/, '').trim();
  const body = caption.trim();
  return [prefix, body].filter(Boolean).join(', ');
}

type ManifestMetadata = Omit<ExportManifestEntry, 'file_name' | 'caption_file' | 'caption'>;
type Split = 'train' | 'val';
type SerializedManifestEntry = ExportManifestEntry & { split?: Split };
type DatasetEntry = Pick<SerializedManifestEntry, 'file_name' | 'role' | 'role_id' | 'split'> & { time?: number };

function manifestMetadata(item: GalleryItem): ManifestMetadata {
  const provenance = item.provenance;
  return {
    role: item.label,
    role_id: item.roleId,
    source_name: item.source.name,
    source_path: provenance?.sourcePath ?? null,
    time: item.time,
    pts: provenance?.pts ?? null,
    width: item.width,
    height: item.height,
    original_box: provenance?.originalBox ?? null,
    final_box: provenance?.finalBox ?? null,
    crop_path: provenance?.cropPath ?? null,
    edited: provenance?.edited ?? false,
    uncertain: provenance?.uncertain ?? false,
    created_at: item.createdAt,
  };
}

export function buildManifestEntry(item: GalleryItem, fileName: string, captionFile: string): ExportManifestEntry {
  return {
    file_name: fileName,
    caption_file: captionFile,
    ...manifestMetadata(item),
    caption: normalizeCaption(item.trigger, item.caption),
  };
}

export function serializeManifestJsonl(entries: readonly ExportManifestEntry[]): string {
  return entries.map(entry => JSON.stringify(entry) + '\n').join('');
}

function shotGroupKey(item: GalleryItem, shotWindowSec: number): string {
  return JSON.stringify([item.source.name, Math.floor(item.time / shotWindowSec)]);
}

function hashGroupKey(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

export function assignGroupSplits(items: readonly GalleryItem[], valRatio: number, shotWindowSec: number): Map<string, Split> {
  if (valRatio <= 0) return new Map(items.map(item => [item.id, 'train']));
  if (!Number.isFinite(valRatio)) throw new RangeError('验证集比例必须是有限数字');
  if (!Number.isFinite(shotWindowSec) || shotWindowSec <= 0) throw new RangeError('镜头分组窗口必须是有限正数');
  const itemGroups = items.map(item => [item.id, shotGroupKey(item, shotWindowSec)] as const);
  const groups = new Set(itemGroups.map(([, key]) => key));
  if (groups.size < 2) return new Map(items.map(item => [item.id, 'train']));

  // Rank whole groups so crop counts do not affect the holdout size.
  const ranked = Array.from(groups, key => ({ key, hash: hashGroupKey(key) }));
  ranked.sort((a, b) => a.hash - b.hash || (a.key < b.key ? -1 : Number(a.key > b.key)));
  const valCount = valRatio >= 1 ? groups.size : Math.min(groups.size - 1, Math.max(1, Math.round(groups.size * valRatio)));
  const validation = new Set(ranked.slice(0, valCount).map(group => group.key));
  return new Map(itemGroups.map(([id, key]) => [id, validation.has(key) ? 'val' : 'train']));
}

export function buildSdScriptsToml(entries: readonly ExportManifestEntry[], imageRoot: string): string {
  return buildBalancedSdScriptsToml(entries, imageRoot, 1);
}

export function computeConceptRepeats(counts: ReadonlyMap<string, number>, maxRepeats: number): Map<string, number> {
  let maxCount = 0;
  for (const count of counts.values()) maxCount = Math.max(maxCount, count);

  const repeats = new Map<string, number>();
  for (const [role, count] of counts) {
    if (count > 0) repeats.set(role, Math.max(1, Math.min(maxRepeats, Math.round(maxCount / count))));
  }
  return repeats;
}

function roleKey(roleId: string | null, label: string): string {
  return roleId === null ? `label:${label}` : `id:${roleId}`;
}

function imageFolder(fileName: string): string {
  return fileName.slice(0, Math.max(0, fileName.lastIndexOf('/')));
}

function validationFolders(entries: readonly DatasetEntry[]): Set<string> {
  return new Set(entries.filter(entry => entry.split === 'val').map(entry => imageFolder(entry.file_name).toLowerCase()));
}

export function buildBalancedSdScriptsToml(entries: readonly SerializedManifestEntry[], imageRoot: string, maxRepeats: number): string {
  return buildDatasetConfig(entries, imageRoot, maxRepeats);
}

function buildDatasetConfig(entries: readonly DatasetEntry[], imageRoot: string, maxRepeats: number): string {
  const general = '[general]\ncaption_extension = ".txt"\nshuffle_caption = false\n';
  const validation = validationFolders(entries);
  const counts = new Map<string, number>();
  const rolesByFolder = new Map<string, Set<string>>();
  for (const entry of entries) {
    const folder = imageFolder(entry.file_name);
    if (validation.has(folder.toLowerCase())) continue;
    const role = roleKey(entry.role_id, entry.role);
    counts.set(role, (counts.get(role) ?? 0) + 1);
    const roles = rolesByFolder.get(folder) ?? new Set<string>();
    roles.add(role);
    rolesByFolder.set(folder, roles);
  }
  if (!rolesByFolder.size) return `datasets = []\n\n${general}`;

  const repeats = computeConceptRepeats(counts, maxRepeats);
  const root = imageRoot || '.';
  const prefix = /[\\/]$/.test(root) ? root : root + '/';
  const subsets = Array.from(rolesByFolder.keys()).sort().map(folder => {
    const directory = folder ? prefix + folder : root;
    const quoted = JSON.stringify(directory.replace(/[\ud800-\udfff]/gu, '\ufffd')).replace(/\u007f/g, '\\u007f');
    const roles = rolesByFolder.get(folder)!;
    // A legacy folder shared by several concepts can only have one repeat count.
    let numRepeats = Infinity;
    for (const role of roles) numRepeats = Math.min(numRepeats, repeats.get(role)!);
    return `[[datasets.subsets]]\nimage_dir = ${quoted}\nnum_repeats = ${numRepeats}\n`;
  });
  return general + '\n[[datasets]]\n\n' + subsets.join('\n');
}

export function projectName(project: Project | null): string | null {
  if (!project) return null;
  const root = project.workspace;
  const name = typeof root === 'string' ? root.split(/[\\/]/).filter(Boolean).filter(p => p !== '.framesift').at(-1) : root.name;
  return cleanName(name || 'FrameSift');
}

export function numbered(prefix: string, index: number): string {
  return prefix + '_' + String(index).padStart(4, '0');
}

function lastNumber(prefix: string, names: Iterable<string>): number {
  let last = 0;
  for (const path of names) {
    const stem = path.split('/').at(-1)!.replace(/\.[^.]+$/, '').toLowerCase();
    if (!stem.startsWith(prefix.toLowerCase() + '_')) continue;
    const suffix = stem.slice(prefix.length + 1);
    if (/^(?:\d{4}|[1-9]\d{4,11})$/.test(suffix)) last = Math.max(last, Number(suffix));
  }
  return last;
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
function organize(items: readonly GalleryItem[], reservedNames: Iterable<string>, entries: readonly DatasetEntry[]): TargetItem[] {
  const directoryByRole = new Map<string, string>();
  const occupied = new Set(Array.from(reservedNames, name => name.toLowerCase()));
  const claimed = new Set<string>();
  const validation = validationFolders(entries);
  for (const entry of entries) {
    const folder = imageFolder(entry.file_name);
    const rootFolder = folder.split('/')[0];
    if (!rootFolder) continue;
    const normalized = rootFolder.toLowerCase();
    occupied.add(normalized);
    if (folder !== rootFolder || validation.has(normalized) || claimed.has(normalized)) continue;
    claimed.add(normalized);
    const key = roleKey(entry.role_id, entry.role);
    if (!directoryByRole.has(key)) directoryByRole.set(key, folder);
  }
  return items.map(item => {
    const key = roleKey(item.roleId, item.label);
    let path = directoryByRole.get(key);
    if (path === undefined) {
      const base = cleanName(item.label);
      path = base;
      for (let suffix = 2; occupied.has(path.toLowerCase()); suffix++) path = `${base}_${suffix}`;
      directoryByRole.set(key, path);
      occupied.add(path.toLowerCase());
    }
    return { path, stem: frameStem(item), item };
  });
}

export function frameStem(item: GalleryItem): string {
  const source = cleanName(item.source.name.replace(/\.[^.]+$/, ''));
  return `${source}_${String(Math.round(item.time * 1_000_000)).padStart(9, '0')}`;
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

type ZipResult = { kind: 'saved'; path: string } | { kind: 'cancelled' } | { kind: 'web' };

export async function exportZip(items: readonly GalleryItem[], directory: Directory | string | null, project: Project | null): Promise<ZipResult> {
  const zip = new JSZip();
  const used = new Set<string>();
  const prefix = projectName(project);
  const entries: SerializedManifestEntry[] = [];
  const shotWindowSec = 3;
  const groupCount = new Set(items.map(item => shotGroupKey(item, shotWindowSec))).size;
  const splits = groupCount >= 10 ? assignGroupSplits(items, 0.1, shotWindowSec) : null;
  for (const { path, stem, item } of organize(items, [MANIFEST_NAME, DATASET_CONFIG_NAME], [])) {
    const split = splits?.get(item.id);
    const name = allocate(`${split ? split + '/' : ''}${path}/${prefix ? numbered(prefix, entries.length + 1) : stem}`, used);
    const entry = buildManifestEntry(item, name + '.png', name + '.txt');
    zip.file(entry.file_name, item.png);
    zip.file(entry.caption_file, entry.caption);
    entries.push(split === undefined ? entry : { ...entry, split });
  }
  zip.file(MANIFEST_NAME, serializeManifestJsonl(entries));
  zip.file(DATASET_CONFIG_NAME, buildBalancedSdScriptsToml(entries, '.', MAX_CONCEPT_REPEATS));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  if (directory) {
    if (!prefix) throw new Error('缺少工作区项目名');
    if (typeof directory === 'string') {
      const header = JSON.stringify({ directory, prefix }) + '\n';
      const path = await native<string>('save_project_zip', await new Blob([header, blob]).arrayBuffer());
      return { kind: 'saved', path };
    }
    const name = numbered(prefix, lastNumber(prefix, [...await listNames(directory)].filter(n => n.endsWith('.zip'))) + 1) + '.zip';
    await write(directory, name, blob, null);
  } else if (desktop) {
    const path = await native<string | null>('save_zip_as', await blob.arrayBuffer());
    if (path === null) return { kind: 'cancelled' };
    if (typeof path !== 'string' || !path.toLowerCase().endsWith('.zip')) throw new Error('桌面端返回的 ZIP 路径无效');
    return { kind: 'saved', path };
  } else download(blob, 'FrameSift-dataset.zip');
  return { kind: 'web' };
}

async function listNames(directory: FileSystemDirectoryHandle): Promise<Set<string>> {
  const names = new Set<string>();
  const enumerable = directory as FileSystemDirectoryHandle & { keys(): AsyncIterableIterator<string> };
  for await (const name of enumerable.keys()) names.add(name.toLowerCase());
  return names;
}

async function writeFile(file: FileSystemFileHandle, options: FileSystemCreateWritableOptions, content: FileSystemWriteChunkType): Promise<void> {
  const writer = await file.createWritable(options);
  try {
    await writer.write(content);
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch (abortError) {
      if (!(abortError instanceof TypeError)) throw new AggregateError([error, abortError], `无法写入并关闭 ${file.name}`);
    }
    throw error;
  }
}

async function appendManifest(root: Directory, entry: ExportManifestEntry): Promise<void> {
  const handle = await root.getFileHandle(MANIFEST_NAME, { create: true });
  const existing = await handle.getFile();
  const separator = existing.size > 0 && await existing.slice(-1).text() !== '\n' ? '\n' : '';
  await writeFile(handle, { keepExistingData: true }, {
    type: 'write', position: existing.size, data: separator + serializeManifestJsonl([entry]),
  });
}

async function existingExportFile(root: Directory, name: string): Promise<FileSystemFileHandle | null> {
  try {
    return await root.getFileHandle(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return null;
    throw error;
  }
}

async function readManifest(root: Directory): Promise<DatasetEntry[]> {
  const handle = await existingExportFile(root, MANIFEST_NAME);
  if (!handle) return [];
  const manifest = await (await handle.getFile()).text();
  return manifest.split('\n').flatMap((line, index) => {
    if (!line.trim()) return [];
    const invalid = (): TypeError => new TypeError(`${MANIFEST_NAME} 第 ${index + 1} 行包含无效的导出记录`);
    let value: Json;
    try {
      value = JSON.parse(line) as Json;
    } catch (error) {
      throw new SyntaxError(`${MANIFEST_NAME} 第 ${index + 1} 行不是有效的 JSON`, { cause: error });
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const { file_name, role, split } = value;
    const role_id = value.role_id ?? null;
    if (typeof file_name !== 'string' || typeof role !== 'string' || (role_id !== null && typeof role_id !== 'string') ||
        (split !== undefined && split !== 'train' && split !== 'val') ||
        file_name.split('/').some(part => !part || /[<>:"\\|?*\u0000-\u001f]|[. ]$/.test(part))) throw invalid();
    const entry = { file_name, role, role_id, ...(typeof value.time === 'number' ? { time: value.time } : {}) };
    return [split === undefined ? entry : { ...entry, split }];
  });
}

export async function exportFolder(root: Directory | string | null, items: readonly GalleryItem[], project: Project | null): Promise<void> {
  if (!root) throw new Error('请先在「文件」新建工作区，或选择输出目录');
  if (typeof root === 'string') await exportDesktopDirectory(root, items, projectName(project));
  else await exportDirectory(root, items, projectName(project));
}

export async function exportDirectory(root: Directory, items: readonly GalleryItem[], prefix: string | null): Promise<void> {
  const permission = await root.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') throw new DOMException('请授予所选数据集目录写入权限', 'NotAllowedError');
  if (!items.length) return;
  const write = async (): Promise<void> => {
    const entries = await readManifest(root);
    const numberedFiles = entries.filter(entry => entry.time === undefined || entry.time < 100
      || !entry.file_name.endsWith('_' + Math.round(entry.time * 1_000_000) + '.png'));
    let sequence = prefix ? lastNumber(prefix, numberedFiles.map(entry => entry.file_name)) : 0;
    const existingConfig = await existingExportFile(root, DATASET_CONFIG_NAME);
    if (existingConfig) {
      const text = await (await existingConfig.getFile()).text();
      if (!entries.length || text.replace(/\r\n/g, '\n') !== buildDatasetConfig(entries, '.', MAX_CONCEPT_REPEATS)) {
        throw new Error('目录中已有自定义 dataset_config.toml，请另选训练集导出目录，未覆盖原文件');
      }
    }
    const names = await listNames(root);
    names.add(MANIFEST_NAME);
    names.add(DATASET_CONFIG_NAME);
    const paths = new Map<string, { handle: FileSystemDirectoryHandle; used: Set<string> }>();
    let written = 0;
    let exportError: Error | undefined;
    try {
      for (const { path, stem, item } of organize(items, names, entries)) {
        let target = paths.get(path);
        if (!target) {
          const handle = await root.getDirectoryHandle(path, { create: true });
          target = { handle, used: await listNames(handle) };
          paths.set(path, target);
        }
        if (prefix) {
          while (['.png', '.txt'].some(ext => target.used.has(numbered(prefix, sequence + 1).toLowerCase() + ext))) sequence++;
        }
        const name = allocate(prefix ? numbered(prefix, ++sequence) : stem, target.used);
        const png = name + '.png';
        const txt = name + '.txt';
        const entry = buildManifestEntry(item, `${target.handle.name}/${png}`, `${target.handle.name}/${txt}`);
        const created: string[] = [];
        try {
          created.push(txt);
          await writeFile(await target.handle.getFileHandle(txt, { create: true }), {}, entry.caption);
          created.push(png);
          await writeFile(await target.handle.getFileHandle(png, { create: true }), {}, item.png);
          await appendManifest(root, entry);
          entries.push(entry);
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
    } catch (error) {
      exportError = error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    if (written > 0) {
      try {
        const config = existingConfig ?? await root.getFileHandle(DATASET_CONFIG_NAME, { create: true });
        await writeFile(config, {}, buildDatasetConfig(entries, '.', MAX_CONCEPT_REPEATS));
      } catch (error) {
        const configError = new Error(`已写入 ${written} 对文件，写入 ${DATASET_CONFIG_NAME} 失败：${String(error)}`, { cause: error });
        if (exportError) throw new AggregateError([exportError, configError], `${exportError.message}；${configError.message}`);
        throw configError;
      }
    }
    if (exportError) throw exportError;
  };
  await navigator.locks.request('framesift-directory-export', write);
}

export async function exportDesktopDirectory(directory: string, items: readonly GalleryItem[], prefix: string | null): Promise<void> {
  let written = 0;
  let batch: GalleryItem[] = [];
  let batchSize = 0;
  const flush = async (): Promise<void> => {
    const [first, ...rest] = batch;
    if (!first) return;
    const frame = (item: GalleryItem) => ({
      role: cleanName(item.label), stem: frameStem(item), caption: normalizeCaption(item.trigger, item.caption),
      manifest: manifestMetadata(item),
    });
    const target = { directory, prefix, ...frame(first) };
    try {
      if (rest.length) {
        const request = { ...target, batch: {
          first_png_size: first.png.size,
          frames: rest.map(item => ({ ...frame(item), png_size: item.png.size })),
        } };
        await writeDesktopPair(request, new Blob(batch.map(item => item.png)));
      } else {
        await writeDesktopPair(target, first.png);
      }
      if (prefix === null) {
        for (const item of batch) localStorage.setItem('framesift.export.' + item.id, directory);
      }
      written += batch.length;
    } catch (error) {
      throw new Error(`此前批次已写入 ${written} 对文件，当前批次导出失败：${String(error)}`, { cause: error });
    }
  };
  for (const item of items) {
    if (batch.length >= DESKTOP_BATCH_ITEMS || (batch.length && batchSize + item.png.size > DESKTOP_BATCH_BYTES)) {
      await flush();
      batch = [];
      batchSize = 0;
    }
    batch.push(item);
    batchSize += item.png.size;
  }
  await flush();
}

export function savePNG(item: GalleryItem, project: Project | null, index: number): void {
  const prefix = projectName(project);
  if (prefix) return download(item.png, numbered(prefix, index) + '.png');
  download(item.png, `${cleanName(item.source.name.replace(/\.[^.]+$/, ''))}_${Math.round(item.time * 1_000_000)}.png`);
}
