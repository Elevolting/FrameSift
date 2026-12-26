import { digest } from '../core/image-review';
import { chooseDesktopDirectory, desktop, native } from '../core/runtime';
import type { GalleryItem } from '../core/types';
import { button, element } from './common';
import type { App } from './common';

export function joinFile(directory: string, key: string): string {
  return directory.replace(/[\\/]+$/, '') + '\\' + key.replaceAll('/', '\\');
}

export function galleryLocation(app: App, item: GalleryItem): HTMLElement {
  const box = element('div', 'stack small gallery-location', '');
  const path = element('span', 'grow', '');
  path.id = 'preview-image-path';
  const actions = element('div', 'row wrap', '');
  const note = element('p', 'error-text', '');
  note.setAttribute('role', 'status');
  const header = element('div', 'row wrap', '');
  header.append(element('strong', '', '图片位置'), path);
  box.append(header, actions, note);
  const source = item.provenance?.sourcePath;
  if (source && item.source.kind !== 'image') {
    const row = element('div', 'row wrap', '');
    row.append(element('strong', '', '源视频'), element('span', 'grow', source));
    if (desktop) row.append(action('preview-video', '定位源视频', () => native<void>('gallery_video', { path: source })));
    box.append(row);
  } else box.append(element('span', 'muted', (item.source.kind === 'image' ? '来源图片 · ' : '源视频 · ') + item.source.name));

  function action(id: string, title: string, handler: () => Promise<void>): HTMLButtonElement {
    const control = button(id, title, 'btn');
    control.onclick = () => {
      note.textContent = '';
      control.disabled = true;
      void handler().catch((error: Error) => { note.textContent = error.message; })
        .finally(() => { control.disabled = false; });
    };
    return control;
  }

  function show(directory: string, key: string): void {
    path.textContent = joinFile(directory, key);
    const locate = action('preview-reveal', '定位图片', () => native<void>('library_reveal', { directory, key }));
    const copy = action('preview-copy', '复制路径', async () => {
      await navigator.clipboard.writeText(joinFile(directory, key));
      copy.textContent = '已复制';
    });
    actions.replaceChildren(locate, copy);
  }

  const projectKey = app.project?.imagePath(item.id);
  const root = app.project?.root;
  if (projectKey && root) {
    if (typeof root === 'string') show(root, projectKey);
    else path.textContent = root.name + '/' + projectKey;
    return box;
  }
  path.textContent = '本机图库 · 图片保存在应用内';
  if (!desktop) return box;
  const savedKey = 'framesift.png.' + item.id;
  const output = typeof app.state.directory === 'string' ? app.state.directory : null;
  const saved = localStorage.getItem(savedKey);
  const hash = digestFromBlob(item.png);

  function options(): void {
    const save = action('preview-save-location', '另存 PNG 并定位', async () => {
      const directory = await chooseDesktopDirectory('选择这张 PNG 的保存目录');
      if (!directory) return;
      const bytes = await new Blob([JSON.stringify(directory) + '\n', item.png]).arrayBuffer();
      const key = await native<string>('gallery_save', bytes);
      localStorage.setItem(savedKey, joinFile(directory, key));
      show(directory, key);
      await native<void>('library_reveal', { directory, key });
    });
    const search = action('preview-find', '在目录中查找此图', async () => {
      const directory = await chooseDesktopDirectory('查找内容完全相同的 PNG（包含子目录）');
      if (!directory) return;
      const key = await native<string | null>('gallery_find', { directory, created: null, size: item.png.size, hash: await hash });
      if (!key) throw new Error('所选目录中没有找到内容一致的 PNG。');
      localStorage.setItem(savedKey, joinFile(directory, key));
      show(directory, key);
    });
    actions.append(save, search);
    if (output) {
      const open = action('preview-output', '打开输出目录', () => native<void>('workspace_open', { directory: output, child: '' }));
      open.title = output;
      actions.append(open);
    }
  }

  async function resolve(): Promise<void> {
    const expected = await hash;
    if (saved) {
      const split = saved.lastIndexOf('\\');
      const directory = saved.slice(0, split + 1);
      const key = saved.slice(split + 1);
      const valid = await native<boolean>('gallery_matches', { directory, key, size: item.png.size, hash: expected });
      if (valid) return show(directory, key);
    }
    const previous = localStorage.getItem('framesift.export.' + item.id);
    for (const directory of new Set([output, previous])) {
      if (!directory) continue;
      const key = await native<string | null>('gallery_find', { directory, created: item.createdAt, size: item.png.size, hash: expected });
      if (key) return show(directory, key);
    }
    path.textContent = '本机图库 · 应用内保存，未找到已记录的磁盘副本';
    options();
  }
  path.textContent = '正在核对已保存的 PNG…';
  void resolve().catch((error: Error) => {
    path.textContent = '本机图库 · 应用内保存';
    note.textContent = error.message;
    options();
  });
  return box;
}

export async function digestFromBlob(blob: Blob): Promise<string> {
  return digest(await blob.arrayBuffer());
}
