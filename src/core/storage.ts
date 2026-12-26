import { sharedReview } from './shared-review';
import type { Group, Mark, Decisions } from './image-review';
import type { Project } from './project';
import type { Root } from './project-files';
import type { Action, AIConfig, Directory, GalleryItem, Json, JsonObject, Protocol, ReviewSession, Role, Shortcuts } from './types';

const PREFIX = 'framesift.';
const DB_NAME = 'FrameSift';
export const DEFAULT_SHORTCUTS: Readonly<Shortcuts> = {
  play: 'Space', previousFrame: 'ArrowLeft', nextFrame: 'ArrowRight', save: 'KeyS',
  previousReview: 'ArrowLeft', nextReview: 'ArrowRight', accept: 'KeyA', reject: 'KeyD', export: 'KeyE',
};

export const ACTIONS: Record<Action, { label: string; scope: '手动取图' | 'AI 提取' }> = {
  play: { label: '播放 / 暂停', scope: '手动取图' },
  previousFrame: { label: '上一帧', scope: '手动取图' },
  nextFrame: { label: '下一帧', scope: '手动取图' },
  save: { label: '保存当前帧 / 裁剪', scope: '手动取图' },
  previousReview: { label: '上一条候选', scope: 'AI 提取' },
  nextReview: { label: '下一条候选', scope: 'AI 提取' },
  accept: { label: '接收候选', scope: 'AI 提取' },
  reject: { label: '拒绝候选', scope: 'AI 提取' },
  export: { label: '导出已接收候选', scope: 'AI 提取' },
};

export const ACTION_IDS = Object.keys(ACTIONS) as Action[];
export const PROTOCOLS: readonly Protocol[] = ['openai', 'gemini'];
const CONFIG_DEFAULTS: Record<Protocol, AIConfig> = {
  openai: { baseUrl: 'https://api.openai.com/v1', key: '', model: '', uploadSide: 960, extraPrompt: '' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', key: '', model: '', uploadSide: 960, extraPrompt: '' },
};

function readObject(key: string): JsonObject | null {
  const data = localStorage.getItem(PREFIX + key);
  if (data === null) return null;
  const value: Json = JSON.parse(data);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`本地设置 ${key} 必须为 JSON 对象`);
  }
  return value;
}

export function readConfig(protocol: Protocol): AIConfig {
  const data = readObject(`ai.${protocol}`);
  if (!data) return { ...CONFIG_DEFAULTS[protocol] };
  const { baseUrl, key, model, uploadSide, extraPrompt } = data;
  if ([baseUrl, key, model, extraPrompt].some(value => typeof value !== 'string')
    || typeof uploadSide !== 'number' || !Number.isInteger(uploadSide) || uploadSide < 256 || uploadSide > 2048) {
    throw new TypeError(`${protocol} 本地配置字段无效，请检查 FrameSift 浏览器存储`);
  }
  return { baseUrl: String(baseUrl), key: String(key), model: String(model), uploadSide, extraPrompt: String(extraPrompt) };
}

export function saveConfig(protocol: Protocol, config: AIConfig): void {
  localStorage.setItem(PREFIX + 'ai.' + protocol, JSON.stringify(config));
}

export function readProtocol(): Protocol {
  return localStorage.getItem(PREFIX + 'protocol') === 'gemini' ? 'gemini' : 'openai';
}

export function saveProtocol(protocol: Protocol): void {
  localStorage.setItem(PREFIX + 'protocol', protocol);
}

export function readShortcuts(): Shortcuts {
  const data = readObject('shortcuts');
  return Object.fromEntries(ACTION_IDS.map(action => {
    const code = data?.[action];
    return [action, typeof code === 'string' ? code : DEFAULT_SHORTCUTS[action]];
  })) as Shortcuts;
}

export function saveShortcuts(shortcuts: Shortcuts): void {
  localStorage.setItem(PREFIX + 'shortcuts', JSON.stringify(shortcuts));
}

export interface Projects { active: Root | null; recent: Root[] }

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('roles')) db.createObjectStore('roles', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('gallery')) db.createObjectStore('gallery', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      if (!db.objectStoreNames.contains('review_sessions')) db.createObjectStore('review_sessions', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('无法打开 FrameSift 数据库'));
    request.onblocked = () => reject(new Error('FrameSift 数据库被其他窗口占用，请关闭其他窗口后刷新'));
  });
}

interface SavedMark { mark: Mark | null; label: string }

function markKey(scope: string, id: string): string {
  return 'proof-item:' + scope + ':' + id;
}

function readReview(db: IDBDatabase, group: Group): Promise<{ marks: Decisions; label: string }> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    const store = transaction.objectStore('files');
    const previous: IDBRequest<Decisions | undefined> = store.get('image-review:' + group.key);
    const label: IDBRequest<string | undefined> = store.get('proof-label:' + group.scope + group.key);
    const marks: Decisions = {};
    const labels = new Set<string>();
    for (const { id, legacy } of group.images) {
      const key = markKey(group.scope, id);
      const request: IDBRequest<SavedMark | undefined> = store.get(key);
      request.onsuccess = () => {
        const entry = request.result;
        if (entry?.mark) {
          marks[id] = entry.mark;
          labels.add(entry.label);
        } else if (!entry && legacy && legacy!==id) {
          const old:IDBRequest<SavedMark|undefined>=store.get(markKey(group.scope,legacy));
          old.onsuccess=()=>{
            if(!old.result?.mark) return;
            marks[id]=old.result.mark;
            labels.add(old.result.label);
            store.put(old.result,key);
          };
        } else if (!entry && previous.result?.[id]) {
          // Import an exact development-build batch once. Reset markers take precedence.
          marks[id] = previous.result[id];
          store.put({ mark: marks[id], label: group.tag }, key);
        }
      };
    }
    transaction.oncomplete = () => resolve({ marks,
      label: label.result || (labels.size === 1 ? [...labels][0]! : group.tag) });
    transaction.onabort = () => reject(transaction.error ?? new Error('读取终审进度失败'));
  });
}

export async function createStorage(project: Project | null) {
  const db = await openDatabase(project ? DB_NAME + ':' + project.id : DB_NAME);
  const bridges = new Map<string, ReturnType<typeof sharedReview>>();
  function bridge(group: Group): ReturnType<typeof sharedReview> | null {
    const workspace = group.sharedWorkspace ?? project?.workspace;
    if (typeof workspace !== 'string') return null;
    const shared = bridges.get(workspace) ?? sharedReview(workspace);
    bridges.set(workspace, shared);
    return shared;
  }

  function transact<T>(name: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(name, mode);
      const request = run(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error(`数据库事务已中止（${name}）`));
    });
  }

  function updateGallery(update: (store: IDBObjectStore) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('gallery', 'readwrite');
      const store = transaction.objectStore('gallery');
      try { update(store); }
      catch (error) { transaction.abort(); throw error; }
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error('图库内容已变化，整批操作未执行，请刷新后重新选择。'));
    });
  }

  const metadataKey='asset-labels:';
  return {
    labels: () => transact<{id:string;data:string}[]>('files','readonly',store=>store.getAll(IDBKeyRange.bound(metadataKey,metadataKey+'\uffff'))),
    storeLabels: (items:readonly {id:string;data:string}[]) => transact('files','readwrite',store=>{
      for (const item of items) store.put(item,metadataKey+item.id);
      return store.count();
    }),
    readPlanList:()=>transact<string|undefined>('files','readonly',store=>store.get('gallery-plan-list')),
    writePlanList:(data:string)=>transact('files','readwrite',store=>store.put(data,'gallery-plan-list')),
    projects: () => transact<Projects | undefined>('files', 'readonly', store => store.get('projects')),
    setProjects: (list: Projects) => transact('files', 'readwrite', store => store.put(list, 'projects')),
    getRoles: () => project ? project.getRoles() : transact<Role[]>('roles', 'readonly', store => store.getAll()),
    putRole: (role: Role) => project ? project.putRole(role) : transact('roles', 'readwrite', store => store.put(role)),
    deleteRole: (id: string) => project ? project.deleteRole(id) : transact('roles', 'readwrite', store => store.delete(id)),
    getGallery: () => project ? project.getGallery() : transact<GalleryItem[]>('gallery', 'readonly', store => store.getAll()),
    writeGallery: (items: readonly GalleryItem[], folder: 'captures' | 'gallery') =>
      project ? project.store(items, folder) : updateGallery(store => { for (const item of items) store.put(item); }),
    async removeImages(items: readonly GalleryItem[]): Promise<() => Promise<void>> {
      if (project) return project.removeImages(new Set(items.map(item => item.id)));
      await updateGallery(store => {
        for (const item of items) {
          const read: IDBRequest<GalleryItem | undefined> = store.get(item.id);
          read.onsuccess = () => {
            const current = read.result;
            if (!current || current.createdAt !== item.createdAt || current.png.size !== item.png.size) {
              store.transaction.abort();
              return;
            }
            store.delete(item.id);
          };
        }
      });
      return () => updateGallery(store => { for (const item of items) store.add(item); });
    },
    output: (name: string) => transact<Directory | undefined>('files', 'readonly', store => store.get('output:' + name)),
    setOutput: (name: string, dir: Directory) => transact('files', 'readwrite', store => store.put(dir, 'output:' + name)),
    resetOutput: (name: string) => transact('files', 'readwrite', store => store.delete('output:' + name)),
    getDirectory: () => transact<Directory | undefined>('files', 'readonly', store => store.get('directory')),
    putDirectory: (directory: Directory) => transact('files', 'readwrite', store => store.put(directory, 'directory')),
    resetDirectory: () => transact('files', 'readwrite', store => store.delete('directory')),
    imageReview: async (group: Group) => {
      const local = await readReview(db, group);
      return bridge(group)?.open(group, local) ?? local;
    },
    checkReview: (group: Group) => bridge(group)?.check(group) ?? Promise.resolve(null),
    saveMark: (group: Group, id: string, mark: Mark | null, label: string) =>
      bridge(group)?.save(group, { [id]: mark }, label) ??
        transact('files', 'readwrite', store => store.put({ mark, label }, markKey(group.scope, id))),
    saveReviewLabel: (group: Group, label: string) =>
      bridge(group)?.save(group, {}, label) ?? transact('files', 'readwrite', store => store.put(label, 'proof-label:' + group.scope + group.key)),
    resetReview: (group: Group) => bridge(group)?.save(group, Object.fromEntries(group.images.map(item => [item.id, null])), group.tag)
      ?? transact('files', 'readwrite', store => {
      for (const image of group.images) store.put({ mark: null, label: group.tag }, markKey(group.scope, image.id));
      return store.delete('proof-label:' + group.scope + group.key);
    }),
    getReviewSessions: () => transact<ReviewSession[]>('review_sessions', 'readonly', store => store.getAll()),
    getReviewSession: (id: string) => transact<ReviewSession | undefined>('review_sessions', 'readonly', store => store.get(id)),
    putReviewSession: (session: ReviewSession) => transact<IDBValidKey>('review_sessions', 'readwrite', store => store.put(session)),
    deleteReviewSession: (id: string): Promise<void> => transact('review_sessions', 'readwrite', store => store.delete(id)),
  };
}

export type Storage = Awaited<ReturnType<typeof createStorage>>;
