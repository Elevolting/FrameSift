import { folderDialog, folderUndo } from './gallery-folders';
import { galleryScroll } from './gallery-scroll';
import { gallerySelection, confirmRemoval } from './gallery-selection';
import { gallerySources } from '../core/gallery-sources';
import { imageBlob, resizeImage } from '../core/video';
import { icon } from '../brand/logo';
import { browserLibrary, desktopLibrary, folders, remember } from '../core/library';
import type { Library, LibraryFile } from '../core/library';
import { chooseDesktopDirectory, desktop, native, saveDesktopDirectory } from '../core/runtime';
import { digestFromBlob, joinFile } from './gallery-location';
import { confirmAction, blobImage, button, clearURLs, createDialog, element, query, run } from './common';
import type { PickedImages } from './review-plan';
import type { Directory } from '../core/types';
import type { App } from './common';

const PAGE_SIZE = 48;

export function library(root: HTMLElement, app: App, refresh: () => void,
  review: (files: LibraryFile[]) => Promise<void>, plan: (paths: string[], ids: string[]) => void,
  pickedPlan: (images: PickedImages) => void, crop: (files: LibraryFile[]) => void) {
  const sidebar = query(root, '#library-side');
  const local = query(root, '#gallery-local');
  const panel = query(root, '#library-panel');
  sidebar.innerHTML = `
    <header class="panel-head wrap"><h2>图库来源</h2>
      <div class="row wrap"><button class="btn" id="library-add">${icon('folder')}添加文件夹</button>
        <button class="btn" id="library-new" title="新建文件夹 (Ctrl+Shift+N)" ${desktop ? '' : 'hidden'}>新建文件夹</button></div>
    </header>
    <input id="library-picker" type="file" webkitdirectory multiple hidden>
    <div class="library-body">
      <label class="field"><input type="search" id="library-find" placeholder="搜索来源或文件夹" aria-label="搜索来源或文件夹"></label>
      <div id="library-list"></div>
    </div>`;
  panel.innerHTML = `
    <header class="panel-head wrap">
      <button class="btn" id="library-up" hidden>上一级</button>
      <strong class="truncate grow" id="library-path"></strong>
      <div class="row wrap">
        <button class="btn" id="library-plan" ${desktop ? '' : 'hidden'} title="加入当前目录和所有子目录中的图片">新建终审计划</button>
        <button class="btn" id="library-open">打开目录</button>
        <button class="btn" id="library-reload">刷新</button>
        <button class="btn" id="library-forget" title="只移除图库中的入口，保留原文件">移除入口</button>
      </div>
    </header>
    <div class="panel-head wrap">
      <label class="field grow"><input type="search" id="library-filter" placeholder="按文件名或子目录筛选" aria-label="按文件名或子目录筛选"></label>
      <div class="row wrap">
        <span class="mono muted" id="library-total"></span>
        <button class="btn" id="library-crop">${icon('sparkle')}AI 裁剪</button>
        <button class="btn plum" id="library-review">快速终审</button>
      </div>
    </div>
    <div class="masonry" id="library-grid"></div>
    <footer class="panel-foot gallery-pagination muted" id="library-progress" hidden></footer>`;
  const field = <T extends HTMLElement>(id: string) => query<T>(root, '#library-' + id);
  const list = field('list');
  const find = field<HTMLInputElement>('find');
  const filter = field<HTMLInputElement>('filter');
  const grid = field('grid');
  const planButton = field<HTMLButtonElement>('plan');
  const selection = desktop ? gallerySelection<LibraryFile>(app, 'library', grid, '批量回收', recycleBatch, amount => {
    planButton.textContent = amount ? `用所选 ${amount} 张建计划` : '新建终审计划';
    planButton.title = amount ? '仅加入选中的图片' : filter.value.trim() ? '请先选择筛选结果中的图片' : '加入当前目录和所有子目录中的图片';
    planButton.disabled = !amount && !!filter.value.trim();
  }) : null;
  const pagination = galleryScroll(field('progress'), () => run(app, () => append(PAGE_SIZE)));
  const picker = field<HTMLInputElement>('picker');
  const proof = field<HTMLButtonElement>('review');
  const ai = field<HTMLButtonElement>('crop');
  const modal = createDialog('library-preview', '图片预览');
  const body = element('div', 'panel-body stack', '');
  modal.append(body);
  const urls: string[] = [];
  const previewURLs: string[] = [];
  const browser = new Map<string, Library>();
  const localLabel = app.project ? '工作区图库' : '本机图库';
  const checked = new Set<string>();
  let paths = desktop ? folders() : [];
  let current = '';
  let subfolder = '';
  let source = '';
  let selected: Library | null = null;
  let files: LibraryFile[] = [];
  let generation = 0;
  let shown = 0;
  let active = false;

  function showLocal(id: string): void {
    generation++;
    current = '';
    subfolder = '';
    selected = null;
    source = id;
    clear();
    refresh();
  }

  let imageCount = 0;
  function updatePlan(amount: number): void {
    imageCount = amount;
    query(root, '#gallery-plan').textContent = amount ? `用所选 ${amount} 张建计划`
      : checked.size ? `用所选 ${checked.size} 类建计划` : '新建终审计划';
  }

  function createPlan(): void {
    plan([], checked.size ? [...checked] : source ? [source] : []);
  }

  function renderList(): void {
    local.hidden = !!current;
    panel.hidden = !current;
    field('up').hidden = !subfolder;
    field('forget').hidden = !!subfolder;
    const keyword = find.value.trim().toLowerCase();
    list.replaceChildren();
    function entry(id: string, label: string, count: string, chosen: boolean, select: () => void): HTMLButtonElement {
      const action = button('library-' + id, '', 'source-entry');
      action.title = label;
      action.setAttribute('aria-pressed', String(chosen));
      action.append(element('span', 'source-name', label), element('span', 'mono muted', count));
      action.onclick = () => { select(); window.scrollTo(0, 0); };
      list.append(action);
      return action;
    }
    entry('home', localLabel, String(app.state.gallery.length), !current && !source, () => showLocal(''));
    list.append(element('h3', '', '外置文件夹'));
    paths.forEach((path, i) => {
      if (path.toLowerCase().includes(keyword)) entry('folder-' + i, path, '›', current === path && !subfolder, () => run(app, () => open(path, '')));
      if (path !== current || !selected) return;
      const groups = new Map<string, number>(selected.folders.map(name => [name, 0]));
      for (const file of selected.files) {
        const part = file.path.split('/');
        for (let depth = 1; depth < part.length; depth++) {
          const key = part.slice(0, depth).join('/');
          groups.set(key, (groups.get(key) ?? 0) + 1);
        }
      }
      [...groups].forEach(([name, n], j) => {
        if (!name.toLowerCase().includes(keyword)) return;
        const parts = name.split('/');
        const parent = parts.slice(0, -1).join('/');
        if (parent && !keyword && subfolder !== parent && !subfolder.startsWith(parent + '/')) return;
        entry('child-' + j, name, String(n), name === subfolder, () => {
          navigate(name);
        });
        const node = list.lastElementChild as HTMLElement;
        node.style.paddingLeft = Math.min(60, 8 + parts.length * 14) + 'px';
        if (!keyword) query(node, '.source-name').textContent = parts.at(-1)!;
      });
    });
    if (!paths.length) list.append(element('p', 'muted', desktop ? '关联原目录，添加时不复制图片。' : '仅在本次打开期间可用。'));
    const sources = gallerySources(app.state.gallery);
    const heading = element('div', 'row spaced', '');
    const create = button('library-create-plan', '新建终审计划', 'table-link');
    create.hidden = !desktop || !sources.length;
    const update = () => {
      create.textContent = checked.size ? `建计划 · ${checked.size} 类` : '新建终审计划';
      updatePlan(imageCount);
    };
    for (const id of checked) if (!sources.some(s => s.id === id)) checked.delete(id);
    create.onclick = createPlan;
    update();
    heading.append(element('h3', '', '视频与图片'), create);
    list.append(heading);
    sources.forEach(({ id, name, items }, i) => {
      if (!name.toLowerCase().includes(keyword)) return;
      const action = entry('source-' + i, name, String(items.length), !current && source === id, () => showLocal(id));
      if (!desktop) return;
      const row = element('div', 'row gallery-source', '');
      const check = element('input', '', '');
      check.type = 'checkbox';
      check.id = 'library-check-' + i;
      check.setAttribute('aria-label', '加入终审计划 · ' + name);
      check.title = '勾选加入终审计划';
      check.checked = checked.has(id);
      check.onchange = () => {
        if (check.checked) checked.add(id);
        else checked.delete(id);
        update();
      };
      action.replaceWith(row);
      row.append(check, action);
    });
  }

  function clear(): void {
    pagination.pause();
    grid.style.removeProperty('min-height');
    clearURLs(urls);
    grid.replaceChildren();
    selection?.reset([]);
    shown = 0;
    files = [];
  }

  function reveal(file: LibraryFile, id: string): HTMLButtonElement {
    const action = button(id, '定位文件', 'table-link');
    action.hidden = !desktop;
    action.onclick = () => run(app, () => native<void>('library_reveal', { directory: current, key: file.path }));
    return action;
  }

  function recycle(file: LibraryFile, id: string, expected: Promise<string>): HTMLButtonElement {
    const action = button(id, '删除文件', 'table-link gallery-delete');
    action.hidden = !desktop;
    const directory = current;
    const token = generation;
    action.onclick = () => run(app, async () => {
      if (!await confirmAction('将这张图片移入 Windows 回收站？配对 TXT 会保留。\n' + joinFile(directory, file.path))) return;
      if (modal.open) modal.close();
      await native<void>('gallery_recycle', { directory, key: file.path, hash: await expected });
      if (token === generation && selected) {
        selected = { ...selected, files: selected.files.filter(entry => entry.path !== file.path) };
        renderList();
        renderFiles(Math.max(PAGE_SIZE, shown));
      }
      app.notice('已移入回收站 · ' + file.path, 'ok');
    });
    return action;
  }

  async function recycleBatch(chosen: readonly LibraryFile[]): Promise<void> {
    const directory = current;
    const token = generation;
    const entries = chosen.map(file => {
      if (!file.stamp) throw new Error('图片缺少目录版本信息，请刷新后重选。');
      return { key: file.path, id: file.stamp };
    });
    const names = entries.map(entry => joinFile(directory, entry.key));
    if (!await confirmRemoval('批量移入 Windows 回收站', '只回收下列图片。配对 TXT 保留在原处，恢复请使用系统回收站。', names)) return;
    if (token !== generation) throw new Error('图库范围已改变，请重新选择。');
    try {
      await native<void>('gallery_recycle_many', { directory, items: entries });
    } finally {
      if (token === generation) {
        const updated = await desktopLibrary(directory);
        if (token === generation) { selected = updated; renderList(); renderFiles(Math.max(PAGE_SIZE, shown)); }
      }
    }
    app.notice(`已移入回收站 · ${chosen.length} 张图片，配对 TXT 已保留`, 'ok');
  }

  async function append(limit: number): Promise<void> {
    const token = generation;
    const page = files.slice(shown, shown + limit);
    for (const file of page) {
      const i = shown;
      const card = element('article', 'gallery-card', '');
      const media = button('library-image-' + i, '', 'gallery-image-button');
      const meta = element('div', 'gallery-meta row spaced', '');
      const name = element('span', 'truncate muted', file.path);
      name.title = file.path;
      meta.append(name, reveal(file, 'library-reveal-' + i));
      card.append(media, meta);
      try {
        const item = await file.load();
        if (token !== generation) return;
        const canvas = await resizeImage(item.blob, 520);
        const thumb = await imageBlob(canvas, 'image/png');
        if (token !== generation) return;
        if (desktop) meta.append(recycle(file, 'library-delete-' + i, digestFromBlob(item.blob)));
        const img = blobImage(thumb, file.path, '', urls);
        img.width = canvas.width;
        img.height = canvas.height;
        img.loading = 'lazy';
        img.onerror = () => { media.textContent = '无法解码 · ' + file.path; };
        media.append(img);
        media.onclick = () => run(app, async () => {
          const original = await file.load();
          if (token !== generation || modal.open) return;
          const actions = element('div', 'row wrap', '');
          const one = button('library-one-crop', 'AI 裁剪', 'btn');
          one.onclick = () => { modal.close(); crop([file]); };
          actions.append(one, reveal(file, 'library-one-reveal'));
          if (desktop) actions.append(recycle(file, 'library-one-delete', digestFromBlob(original.blob)));
          const path = desktop ? joinFile(current, file.path) : current + '/' + file.path;
          body.replaceChildren(blobImage(original.blob, file.path, 'preview-large', previewURLs), element('p', 'muted', path), actions);
          modal.showModal();
        });
      } catch (error) {
        if (token !== generation) return;
        media.textContent = String(error);
      }
      selection?.attach(card, i, file.path);
      grid.append(card);
      shown++;
    }
    pagination.ready(shown, files.length);
  }

  function renderFiles(limit: number): void {
    const token = ++generation;
    const height = shown && limit >= shown ? grid.offsetHeight : 0;
    clear();
    if (height) grid.style.minHeight = height + 'px';
    const keyword = filter.value.trim().toLowerCase();
    const path = currentPath();
    field('path').textContent = field('path').title = path;
    field<HTMLButtonElement>('plan').disabled = !!keyword;
    files = selected?.files.filter(file => (!subfolder || file.path.startsWith(subfolder + '/')) && file.path.toLowerCase().includes(keyword)) ?? [];
    selection?.reset(files);
    field('total').textContent = files.length + ' 张';
    proof.disabled = ai.disabled = !files.length;
    if (!files.length) grid.append(element('p', 'empty-state', '未找到匹配图片。ZIP 和交接项目请在「人工终审」打开。'));
    run(app, async () => {
      try { await append(limit); }
      finally { if (token === generation) grid.style.removeProperty('min-height'); }
    });
  }

  function currentPath(): string {
    if (!subfolder) return current;
    return desktop ? joinFile(current, subfolder) : current + '/' + subfolder;
  }

  function navigate(name: string): void {
    subfolder = name;
    filter.value = '';
    renderList();
    renderFiles(PAGE_SIZE);
    window.scrollTo(0, 0);
  }

  async function open(path: string, child: string): Promise<void> {
    const token = ++generation;
    current = path;
    subfolder = child;
    source = '';
    selected = null;
    filter.value = '';
    clear();
    renderList();
    field('path').textContent = field('path').title = currentPath();
    field<HTMLButtonElement>('plan').disabled = proof.disabled = ai.disabled = true;
    field('total').textContent = '读取中…';
    try {
      const result = desktop ? await desktopLibrary(path) : browser.get(path);
      if (token !== generation) return;
      if (!result) throw new Error('请重新选择文件夹');
      selected = result;
      if (desktop && child && !selected.folders.includes(child)) {
        app.notice('子目录已不存在，已返回关联目录。', 'info');
        subfolder = '';
      }
      renderList();
      renderFiles(PAGE_SIZE);
    } catch (error) {
      if (token !== generation) return;
      field('total').textContent = '目录不可用';
      grid.replaceChildren(element('p', 'empty-state', String(error)));
    }
  }

  async function add(path: string): Promise<void> {
    paths = [path, ...paths.filter(p => p.toLowerCase() !== path.toLowerCase())];
    if (desktop) remember(paths);
    await open(path, '');
  }

  field('add').onclick = () => {
    if (!desktop) { picker.value = ''; picker.click(); return; }
    run(app, async () => {
      const path = await chooseDesktopDirectory('添加外置图片文件夹');
      if (path) await add(path);
    });
  };
  picker.onchange = () => {
    if (!picker.files?.length) return;
    const result = browserLibrary([...picker.files]);
    browser.set(result.directory, result);
    run(app, () => add(result.directory));
  };
  modal.onclose = () => { clearURLs(previewURLs); body.replaceChildren(); };
  find.oninput = renderList;
  filter.oninput = () => { if (selected) renderFiles(PAGE_SIZE); };
  proof.onclick = () => run(app, () => review(selection?.targets() ?? files));
  ai.onclick = () => crop(selection?.targets() ?? files);
  field('open').hidden = field('reload').hidden = !desktop;
  planButton.onclick = () => run(app, async () => {
    const chosen = selection?.picked() ?? [];
    if (!chosen.length) return plan([currentPath()], []);
    const files = chosen.map(file => {
      if (!file.stamp || file.paired === undefined) throw new Error('图片信息缺失，请刷新目录。');
      return { directory: current, key: file.path, id: file.stamp, caption: file.paired };
    });
    pickedPlan({ ids: [], files });
  });
  field('open').onclick = () => run(app, () => native<void>('workspace_open', { directory: currentPath(), child: '' }));
  field('reload').onclick = () => run(app, () => open(current, subfolder));
  field('up').onclick = () => navigate(subfolder.split('/').slice(0, -1).join('/'));
  field('forget').onclick = () => {
    const previous = current;
    paths = paths.filter(path => path !== previous);
    if (desktop) remember(paths);
    browser.delete(previous);
    showLocal('');
    if (desktop) folderUndo(app, '已移除入口，原文件保留 · ' + previous, '撤销移除入口', () => add(previous));
  };

  if (desktop) {
    const key = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
    const create = folderDialog(app, async path => {
      find.value = '';
      window.scrollTo(0, 0);
      const parent = paths.filter(root => key(path).startsWith(key(root) + '\\')).sort((a, b) => b.length - a.length)[0];
      if (parent) {
        const child = path.slice(key(parent).length + 1).replaceAll('\\', '/');
        await open(parent, child);
      } else await add(path);
    }, async path => {
      const here = currentPath();
      paths = paths.filter(root => key(root) !== key(path));
      remember(paths);
      if (key(current) === key(path)) showLocal('');
      else if (current && key(path).startsWith(key(current) + '\\')) {
        const child = key(here) === key(path) ? subfolder.split('/').slice(0, -1).join('/') : subfolder;
        await open(current, child);
      } else renderList();
      app.notice('已撤销新建 · ' + path, 'ok');
    });
    field('new').onclick = () => create(currentPath() || (typeof app.state.directory === 'string' ? app.state.directory : ''));
    window.addEventListener('keydown', event => {
      if (!active || event.defaultPrevented || event.repeat || event.altKey || event.metaKey || document.querySelector('dialog[open]')) return;
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyN') {
        event.preventDefault();
        field('new').click();
      }
    });
  }
  return {
    busy: () => selection?.busy() ?? false,
    source: () => source,
    createPlan, updatePlan,
    local: () => showLocal(''),
    refresh() {
      if (source && !app.state.gallery.some(item => (item.source.kind === 'image' ? 'images' : item.source.id) === source)) source = '';
      renderList();
      if (!active && current) {
        if (selected) renderFiles(PAGE_SIZE);
        else run(app, () => open(current, subfolder));
      }
      active = true;
      return !current;
    },
    hide() { active = false; generation++; clear(); },
  };
}

export async function localOutput(app: App): Promise<string | Directory | null> {
  if (desktop && !app.project && !app.state.directory) {
    const directory = await chooseDesktopDirectory('选择数据集输出目录');
    if (!directory) return null;
    saveDesktopDirectory(directory);
    app.state.directory = directory;
  }
  return app.output('dataset');
}
