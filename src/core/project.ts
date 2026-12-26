import { read, resolveRoot, write } from './project-files';
import type { Root } from './project-files';
import type { GalleryItem, Role, Source } from './types';

type StoredImage = Omit<GalleryItem, 'png'> & { file: string };
type StoredRole = Omit<Role, 'references'> & { files: { file: string; type: string }[] };
interface Manifest {
  format: 'FrameSift/1';
  id: string;
  revision: string;
  roles: StoredRole[];
  gallery: StoredImage[];
  sources: (Source & { file: string })[];
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const text = (value: string) => typeof value === 'string';
const validSize = (size: Source | StoredImage) => size && Number.isInteger(size.width) && size.width > 0
  && Number.isInteger(size.height) && size.height > 0;
const validSource = (s: Source) => validSize(s) && text(s.id) && text(s.name) && Number.isFinite(s.duration);
const json = (value: Manifest | Source) => new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });

function validate(data: Manifest): void {
  if (data?.format !== 'FrameSift/1' || !uuid.test(data.id) || !uuid.test(data.revision)
    || !Array.isArray(data.gallery) || !Array.isArray(data.roles) || !Array.isArray(data.sources)
    || !data.sources.every(s => validSource(s) && /^sources\/[a-f0-9-]{36}\.json$/.test(s.file))
    || !data.gallery.every(i => validSize(i) && text(i.id) && validSource(i.source)
      && [i.label, i.color, i.caption, i.trigger].every(text) && (i.roleId === null || text(i.roleId))
      && Number.isFinite(i.time) && Number.isFinite(i.createdAt) && /^(captures|gallery)\/[a-f0-9-]{36}\.png$/.test(i.file))
    || !data.roles.every(r => r && [r.id, r.name, r.color, r.description, r.trigger].every(text)
      && typeof r.enabled === 'boolean' && Array.isArray(r.files) && r.files.length
      && r.files.every(f => f && /^references\/[a-f0-9-]{36}\.(jpg|webp|png|bin)$/.test(f.file) && text(f.type)))
    || [data.roles, data.gallery, data.sources].some(list => new Set(list.map(row => row.id)).size !== list.length)) {
    throw new Error('project.json 不是有效的 FrameSift 项目，请检查版本、素材路径和记录。');
  }
}

export async function openProject(workspace: Root, create: boolean) {
  const root = await resolveRoot(workspace, create);
  if (typeof root !== 'string') {
    for (const name of ['sources', 'references', 'captures', 'gallery']) await root.getDirectoryHandle(name);
  }
  let manifest: Manifest = JSON.parse(await (await read(root, 'project.json', 'application/json')).text());
  validate(manifest);
  const assets = new Map<string, Blob>();
  async function asset(key: string, type: string): Promise<Blob> {
    const cached = assets.get(key);
    if (cached) return cached;
    const blob = await read(root, key, type);
    if (!blob.size) throw new Error('项目素材为空：' + key);
    assets.set(key, blob);
    return blob;
  }
  let busy = false;
  async function change(build: (current: Manifest) => Promise<Manifest>): Promise<void> {
    if (busy) throw new Error('工作区正在保存，请稍后再试');
    busy = true;
    try {
      const next = { ...await build(manifest), revision: crypto.randomUUID() };
      validate(next);
      await write(root, 'project.json', json(next), manifest.revision);
      manifest = next;
    } finally { busy = false; }
  }

  async function recordSource(source: Source): Promise<void> {
    if (manifest.sources.some(s => s.id === source.id)) return;
    await change(async current => {
      const file = 'sources/' + crypto.randomUUID() + '.json';
      await write(root, file, json(source), null);
      return { ...current, sources: [...current.sources, { ...source, file }] };
    });
  }

  async function store(items: readonly GalleryItem[], folder: 'captures' | 'gallery'): Promise<void> {
    for (const item of items) await recordSource(item.source);
    await change(async current => {
      const rows = new Map(current.gallery.map(row => [row.id, row]));
      for (const { png, ...item } of items) {
        const file = folder + '/' + crypto.randomUUID() + '.png';
        await write(root, file, png, null);
        assets.set(file, png);
        rows.set(item.id, { ...item, file });
      }
      return { ...current, gallery: [...rows.values()] };
    });
  }

  return {
    workspace, root, id: manifest.id, recordSource, store,
    busy: () => busy,
    sourceCount: () => manifest.sources.length,
    imagePath: (id: string) => manifest.gallery.find(item => item.id === id)?.file,
    async getGallery(): Promise<GalleryItem[]> {
      const images: GalleryItem[] = [];
      for (const { file, ...item } of manifest.gallery) images.push({ ...item, png: await asset(file, 'image/png') });
      return images;
    },
    async getRoles(): Promise<Role[]> {
      return Promise.all(manifest.roles.map(async ({ files, ...role }) =>
        ({ ...role, references: await Promise.all(files.map(f => asset(f.file, f.type))) })));
    },
    async putRole({ references, ...role }: Role): Promise<string> {
      await change(async current => {
        const files = [];
        for (const blob of references) {
          const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'bin';
          const file = 'references/' + crypto.randomUUID() + '.' + ext;
          await write(root, file, blob, null);
          assets.set(file, blob);
          files.push({ file, type: blob.type });
        }
        return { ...current, roles: [...current.roles.filter(r => r.id !== role.id), { ...role, files }] };
      });
      return role.id;
    },
    deleteRole: (id: string) => change(async current => ({ ...current, roles: current.roles.filter(r => r.id !== id) })),
    async removeImages(ids: ReadonlySet<string>): Promise<() => Promise<void>> {
      const removed = manifest.gallery.filter(item => ids.has(item.id));
      if (removed.length !== ids.size) throw new Error('图库已变化，请刷新后重选。');
      await change(async current => ({ ...current, gallery: current.gallery.filter(item => !ids.has(item.id)) }));
      return () => change(async current => {
        if (current.gallery.some(item => ids.has(item.id))) throw new Error('工作区已有同 ID 图片，已停止恢复。');
        return { ...current, gallery: [...current.gallery, ...removed] };
      });
    },
  };
}

export type Project = Awaited<ReturnType<typeof openProject>>;
