import { inspectImage } from './inspection';
import { galleryThumbs } from './gallery-thumbs';
import { galleryDesk, toolbar } from './gallery-desk';
import type { Meta } from './gallery-meta';
import { previewKeys, actions, recordUndo } from './gallery-actions';
import { galleryScroll } from './gallery-scroll';
import { gallerySelection, confirmRemoval } from './gallery-selection';
import { galleryLocation } from './gallery-location';
import type { LibraryFile } from '../core/library';
import { desktop, native } from '../core/runtime';
import { library, localOutput } from './library';
import type { imageReview } from './image-review';
import { icon } from '../brand/logo';
import { computeConceptRepeats, datasetItems, exportFolder, savePNG } from '../core/exporter';
import { exportZipSelection } from './zip-export';
import type { GalleryItem } from '../core/types';
import { canvasOf, contextOf } from '../core/video';
import type { App } from './common';
import { blobImage, button, clearURLs, clock, createDialog, element, query, rolePill, run, selectOptions } from './common';

const PAGE_SIZE = 60;
const SCAN_CHUNK_SIZE = 12;
const MAX_CONCEPT_REPEATS = 10;
const MAX_HASH_DISTANCE = 6;

interface DuplicateResult {
  readonly ids: ReadonlySet<string>;
  readonly groups: number;
}

function roleKey(item: GalleryItem): string {
  return typeof item.roleId === 'string' ? `id:${item.roleId}` : `label:${item.label}`;
}

async function cropHash(png: Blob, context: CanvasRenderingContext2D): Promise<bigint> {
  const bitmap = await createImageBitmap(png, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'high' });
  try {
    context.clearRect(0, 0, 9, 8);
    context.drawImage(bitmap, 0, 0);
  } finally {
    bitmap.close();
  }
  const pixels = context.getImageData(0, 0, 9, 8).data;
  const luma = (offset: number): number => 0.2126 * pixels[offset]! + 0.7152 * pixels[offset + 1]! + 0.0722 * pixels[offset + 2]!;
  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = 4 * (y * 9 + x);
      hash = (hash << 1n) | BigInt(luma(left) > luma(left + 4));
    }
  }
  return hash;
}

function nearDuplicate(a: bigint, b: bigint): boolean {
  let differences = a ^ b;
  for (let bit = 0; bit < MAX_HASH_DISTANCE && differences !== 0n; bit++) {
    differences &= differences - 1n;
  }
  return differences === 0n;
}

function clusterRoot(parents: readonly number[], index: number): number {
  while (parents[index] !== index) index = parents[index]!;
  return index;
}

export function gallery(root: HTMLElement, app: App, review: ReturnType<typeof imageReview>, crop: (files: LibraryFile[]) => void, meta: Meta) {
  root.innerHTML = `
    ${toolbar}
    <div class="library-layout">
    <aside id="library-side" class="panel"></aside>
    <section id="library-panel" class="panel" hidden></section>
    <section id="gallery-local" class="panel">
      <div class="panel-head wrap"><strong class="truncate grow" id="gallery-location"></strong>
        <div class="row wrap" id="gallery-places"></div>
      </div>
      <header class="panel-head gallery-toolbar">
        <div class="row wrap">
          <label class="field">角色<select id="gallery-role"><option value="">全部角色</option></select></label>
        </div>
        <div class="row wrap"><span id="gallery-count" class="mono muted"></span><button type="button" class="btn" id="gallery-crop">${icon('sparkle')}AI 裁剪</button><button type="button" class="btn plum" id="gallery-plan" ${desktop ? '' : 'hidden'}>新建终审计划</button><button type="button" class="btn" id="gallery-review">快速终审</button><button type="button" class="btn" id="gallery-folder">${app.project ? '写入数据集' : '导出到目录'}</button><button type="button" class="btn ink" id="gallery-zip">${icon('save')}导出 ZIP</button></div>
      </header>
      <details class="gallery-quality">
        <summary id="gallery-quality-title">质量概览与近重复扫描</summary>
        <div class="gallery-quality-columns">
          <div class="stack small">
            <h3>角色分布与建议重复次数</h3>
            <ul id="gallery-quality-roles" class="gallery-quality-roles"></ul>
          </div>
          <div class="stack small">
            <h3>分辨率分布（短边）</h3>
            <dl class="gallery-quality-resolution mono">
              <div class="row spaced"><dt>&lt;512px</dt><dd id="gallery-resolution-small"></dd></div>
              <div class="row spaced"><dt>512–1023px</dt><dd id="gallery-resolution-medium"></dd></div>
              <div class="row spaced"><dt>≥1024px</dt><dd id="gallery-resolution-large"></dd></div>
            </dl>
          </div>
          <div class="stack small">
            <h3>跨图近重复扫描</h3>
            <div class="row wrap">
              <button type="button" class="btn" id="gallery-scan" aria-controls="gallery-grid">扫描近重复</button>
              <label class="row gallery-duplicate-filter"><input type="checkbox" id="gallery-duplicate-only" aria-controls="gallery-grid" disabled>仅看疑似重复</label>
            </div>
            <p id="gallery-scan-status" class="mono muted" role="status"></p>
          </div>
        </div>
      </details>
      <div id="gallery-grid" class="masonry"></div>
      <footer class="panel-foot gallery-pagination muted" id="gallery-progress" hidden></footer>
    </section></div>`;
  const container = query(root, '#gallery-grid');
  const desk = galleryDesk(root, app, meta, {
    path: ():string => sources.path(),
    refresh: async ():Promise<void> => sources.reload(),
    redraw: ():void => sources.redraw(),
    create: () => query(root,'#library-new').click(),
  }, review.pickedPlan);
  const sources = library(root, app, render, review.fromFolder, review.plan, review.pickedPlan, crop, desk);
  container.oncontextmenu = e => actions(e,[{id:'refresh',label:'刷新',click:render},
    ...(desktop?[{id:'new',label:'新建文件夹',click:()=>query(root,'#library-new').click()}]:[])]);
  const ai = query<HTMLButtonElement>(root, '#gallery-crop');
  const role = query<HTMLSelectElement>(root, '#gallery-role');
  const count = query(root, '#gallery-count');
  const folder = query<HTMLButtonElement>(root, '#gallery-folder');
  const sendReview = query<HTMLButtonElement>(root, '#gallery-review');
  const zip = query<HTMLButtonElement>(root, '#gallery-zip');
  const qualityRoles = query(root, '#gallery-quality-roles');
  const resolutionCounts = ['small', 'medium', 'large'].map(size => query(root, `#gallery-resolution-${size}`));
  const scanButton = query<HTMLButtonElement>(root, '#gallery-scan');
  const duplicateOnly = query<HTMLInputElement>(root, '#gallery-duplicate-only');
  const scanStatus = query(root, '#gallery-scan-status');
  const selection = gallerySelection<GalleryItem>(desk, app, 'gallery', container, app.project ? '批量移出' : '批量删除', removeImages, sources.updatePlan);
  const pagination = galleryScroll(query(root, '#gallery-progress'), appendPage);
  const modal = createDialog('gallery-preview', '裁剪预览');
  const body = element('div', 'panel-body stack', '');
  modal.append(body);
  const thumbs = galleryThumbs();
  const previewURLs: string[] = [];
  const hashCache = new WeakMap<Blob, bigint>();
  let active = false;
  let exporting = false;
  let scope: GalleryItem[] = [];
  let items: GalleryItem[] = [];
  let shownCount = 0;
  let scanning: readonly GalleryItem[] | null = null;
  let duplicates: DuplicateResult | null = null;

  function renderQuality(): void {
    const roles = new Map<string, { label: string; color: string; count: number }>();
    const resolutions: [number, number, number] = [0, 0, 0];
    for (const item of items) {
      const key = roleKey(item);
      const group = roles.get(key);
      if (group) group.count++;
      else roles.set(key, { label: item.label, color: item.color, count: 1 });
      const side = Math.min(item.width, item.height);
      resolutions[side < 512 ? 0 : side < 1024 ? 1 : 2]++;
    }
    const repeats = computeConceptRepeats(new Map(Array.from(roles, ([key, group]) => [key, group.count])), MAX_CONCEPT_REPEATS);
    const rows = [...roles].sort((a, b) => b[1].count - a[1].count).map(([key, group]) => {
      const repeat = repeats.get(key)!;
      const row = element('li', 'row wrap spaced', '');
      row.append(rolePill(group.label, group.color),
        element('span', 'mono muted', `${group.count} 张 · ×${repeat} · 有效 ${group.count * repeat} 张`));
      return row;
    });
    qualityRoles.replaceChildren(...(rows.length ? rows : [element('li', 'muted', '当前筛选无图片')]));
    for (const [index, total] of resolutions.entries()) resolutionCounts[index]!.textContent = `${total} 张`;
  }

  function renderScanControls(): void {
    scanButton.disabled = scanning !== null || !scope.length;
    duplicateOnly.disabled = duplicates === null;
    if (scanning !== null) return;
    scanStatus.textContent = duplicates ? `发现 ${duplicates.groups} 组 / ${duplicates.ids.size} 张疑似重复` : '扫描当前视频与角色范围。';
  }

  function duplicateBadge(item: GalleryItem): HTMLElement {
    const badge = element('span', 'gallery-duplicate-badge', '疑似重复');
    badge.dataset.duplicateFor = item.id;
    badge.hidden = !duplicates?.ids.has(item.id);
    return badge;
  }

  async function scanDuplicates(): Promise<void> {
    if (scanning !== null || !scope.length) return;
    const candidates = scope;
    scanning = candidates;
    scanStatus.textContent = `扫描中 0 / ${candidates.length}`;
    renderScanControls();
    try {
      const context = contextOf(canvasOf(9, 8), true);
      const hashes: bigint[] = [];
      const bands=new Map<number,number[]>();
      const identical=new Map<bigint,number>();
      const parents = candidates.map((_, index) => index);
      const clusterSizes = candidates.map(() => 1);
      for (let start = 0; start < candidates.length; start += SCAN_CHUNK_SIZE) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        if (scanning !== candidates) return;
        const end = Math.min(start + SCAN_CHUNK_SIZE, candidates.length);
        for (let index = start; index < end; index++) {
          const item = candidates[index]!;
          let hash = hashCache.get(item.png);
          if (hash === undefined) {
            try {
              hash = await cropHash(item.png, context);
            } catch (error) {
              throw new Error(`无法扫描裁剪 PNG（${item.source.name} · ${clock(item.time)} · ${item.label}）：${String(error)}`, { cause: error });
            }
            hashCache.set(item.png, hash);
            if (scanning !== candidates) return;
          }
          const same=identical.get(hash);
          const possible=new Set<number>();
          if(same!==undefined)possible.add(same);
          else{
            identical.set(hash,index);
            for(let n=0;n<=MAX_HASH_DISTANCE;n++){
              const code=n*1024+Number((hash>>BigInt(n*10))&1023n);
              const group=bands.get(code)??[];
              for(const prior of group)possible.add(prior);
              group.push(index);
              bands.set(code,group);
            }
          }
          for (const prior of possible) {
            if (!nearDuplicate(hash, hashes[prior]!)) continue;
            const a = clusterRoot(parents, index);
            const b = clusterRoot(parents, prior);
            if (a === b) continue;
            const [larger, smaller] = clusterSizes[a]! >= clusterSizes[b]! ? [a, b] : [b, a];
            parents[smaller] = larger;
            clusterSizes[larger] = clusterSizes[larger]! + clusterSizes[smaller]!;
          }
          hashes.push(hash);
        }
        scanStatus.textContent = `扫描中 ${end} / ${candidates.length}`;
      }
      const ids = new Set<string>();
      let groups = 0;
      for (const [index, item] of candidates.entries()) {
        const root = clusterRoot(parents, index);
        if (clusterSizes[root]! < 2) continue;
        ids.add(item.id);
        if (root === index) groups++;
      }
      duplicates = { ids, groups };
      for (const parent of [container, body]) {
        for (const badge of parent.querySelectorAll<HTMLElement>('[data-duplicate-for]')) {
          badge.hidden = !ids.has(badge.dataset.duplicateFor!);
        }
      }
    } finally {
      if (scanning === candidates) {
        scanning = null;
        renderScanControls();
      }
    }
  }

  function places(): void {
    const bar = query(root, '#gallery-places');
    const label = query(root, '#gallery-location');
    const base = app.project?.root;
    const directory = app.state.directory;
    bar.replaceChildren();
    label.textContent = label.title = app.state.gallery.find(row => row.source.id === sources.source())?.source.name
      ?? (sources.source() === 'images' ? '图片裁剪' : typeof base === 'string' ? base : base?.name ?? '本机图库 · 保存在应用内');
    if (!desktop) return;
    function open(id: string, title: string, path: string, child: string): void {
      const action = button('gallery-open-' + id, title, 'btn');
      action.title = child ? path + '\\' + child : path;
      action.onclick = () => run(app, () => native<void>('workspace_open', { directory: path, child }));
      bar.append(action);
    }
    if (typeof base === 'string') {
      open('captures', '截图目录', base, 'captures');
      open('gallery', '裁剪目录', base, 'gallery');
    } else if (typeof directory === 'string') open('output', '打开输出目录', directory, '');
    else {
      const choose = button('gallery-choose', '设置输出目录', 'btn');
      choose.onclick = () => run(app, async () => { await localOutput(app); places(); });
      bar.append(choose);
    }
    const manage = button('gallery-manage', '工作区与文件', 'btn');
    manage.onclick = () => app.go('files');
    bar.append(manage);
  }

  function locate(item: GalleryItem, actions: HTMLElement, id: string): void {
    const directory = app.project?.root;
    const key = app.project?.imagePath(item.id);
    if (typeof directory !== 'string' || !key) return;
    const action = button(id, '定位文件', 'table-link');
    action.onclick = () => run(app, () => native<void>('library_reveal', { directory, key }));
    actions.append(action);
  }

  function input(item: GalleryItem): LibraryFile {
    const path = item.source.name + '-' + clock(item.time) + '.png';
    return { path, load: async () => ({ path, blob: item.png }) };
  }

  function jump(item: GalleryItem): void {
    if (modal.open) modal.close();
    run(app, () => app.openSource(item.source, item.time));
  }

  async function removeImages(selected: readonly GalleryItem[]): Promise<void> {
    if (exporting) throw new Error('请等待本次导出或送审结束。');
    const warning = app.project ? '只移除工作区图库记录，保留磁盘文件。'
      : '删除应用内图片，可能是唯一副本。源视频和已导出文件会保留。可从本次会话的最近 20 条操作中撤销。';
    const names = selected.map(item => `${item.source.name} · ${clock(item.time)} · ${item.width}×${item.height} · ${item.label}`);
    if (!await confirmRemoval(app.project ? '移出工作区图库' : '删除本机图库图片', warning, names)) return;
    const previous = shownCount;
    const source = sources.source();
    async function reload(): Promise<void> {
      await app.refreshGallery();
      if (active && source === sources.source()) {
        while (shownCount < Math.min(previous, items.length)) appendPage();
      }
    }
    const index=modal.open && selected.length===1 ? items.indexOf(selected[0]!) : -1;
    const restore = await app.storage.removeImages(selected);
    desk.remove(selected.map(item => item.id));
    await reload();
    if(index>=0 && items.length && active) preview(items[Math.min(index,items.length-1)]!);
    const undo = button('gallery-undo-' + crypto.randomUUID(), '撤销删除', 'btn');
    undo.onclick = () => run(app, async () => {
      undo.disabled = true;
      try {
        await restore();
        undo.dispatchEvent(new Event('completed'));
        undo.closest('.notice')?.remove();
        await reload();
        app.notice(`已恢复 ${selected.length} 张图库图片`, 'ok');
      } finally { undo.disabled = false; }
    });
    recordUndo(app,`${app.project ? '已移出工作区图库' : '已删除本机图库图片'} · ${selected.length} 张`,undo);
  }

  function removeAction(item: GalleryItem, id: string): HTMLButtonElement {
    const remove = button(id, app.project ? '移出图库' : '删除图库图片', 'table-link gallery-delete');
    remove.onclick = () => run(app, () => removeImages([item]));
    return remove;
  }

  function preview(item: GalleryItem): void {
    const pinned=modal.querySelector<HTMLImageElement>('.inspection-fixed')?.src;
    for(const url of previewURLs.splice(0)) if(url===pinned)previewURLs.push(url);else URL.revokeObjectURL(url);
    const image = blobImage(item.png, item.label, 'preview-large', previewURLs);
    const meta = element('div', 'row wrap', '');
    meta.append(rolePill(item.label, item.color), element('span', 'mono muted', `${item.width} × ${item.height} px · ${clock(item.time)}`), duplicateBadge(item));
    const file = galleryLocation(app, item);
    const actions = element('div', 'row wrap', '');
    const back = button('preview-jump', '跳回源帧', 'btn plum');
    back.onclick = () => jump(item);
    const download = button('preview-download', '下载 PNG', 'btn');
    download.onclick = () => savePNG(item, app.project, items.indexOf(item) + 1);
    const remove = removeAction(item, 'preview-delete');
    const one = button('preview-crop', 'AI 裁剪', 'btn');
    one.onclick = () => { modal.close(); crop([input(item)]); };
    if (item.source.kind !== 'image') actions.append(back);
    actions.append(one, download, remove);
    body.replaceChildren(inspectImage(modal,image,item.png.size), meta);
    if (item.provenance) {
      const { edited, uncertain, originalBox, finalBox } = item.provenance;
      const badges = element('div', 'row wrap', '');
      if (edited) badges.append(element('span', 'provenance-badge', '已修订'));
      if (uncertain) badges.append(element('span', 'provenance-badge', '身份不确定'));
      if (originalBox || finalBox) badges.append(element('span', 'provenance-badge', '裁框信息'));
      if (badges.childElementCount) body.append(badges);
    }
    body.append(file, actions);
    const i = items.indexOf(item);
    previewKeys(modal,step=>preview(items[i+step]!),i,items.length);
    if (!modal.open) modal.showModal();
  }

  function clearGallery(): void {
    if (modal.open) modal.close();
    clearURLs(previewURLs);
    thumbs.reset();
    body.replaceChildren();
    container.replaceChildren();
    selection.reset([]);
    items = [];
    shownCount = 0;
    pagination.pause();
  }

  function appendPage(): void {
    const page = items.slice(shownCount, shownCount + PAGE_SIZE);
    container.append(...page.map((item,index)=>makeCard(item,shownCount+index)));
    shownCount+=page.length;
    pagination.ready(shownCount,items.length);
  }
  function makeCard(item:GalleryItem,i:number):HTMLElement {
      const card = element('article', 'gallery-card', '');
      card.dataset.galleryId = item.id;
      selection.attach(card, i, item.source.name + ' · ' + clock(item.time));
      const media = button('gallery-preview-' + item.id, '', 'gallery-image-button');
      media.setAttribute('aria-label', `放大预览 ${item.label} ${clock(item.time)}`);
      const image = element('img','','');
      image.alt=item.label;
      image.width = item.width;
      image.height = item.height;
      thumbs.attach(image,async()=>({blob:item.png,width:item.width,height:item.height}));
      image.setAttribute('loading', 'lazy');
      media.append(image);
      media.onclick = () => preview(item);
      const meta = element('div', 'gallery-meta stack small', '');
      const row = element('div', 'row wrap spaced', '');
      const tags = element('div', 'row wrap', '');
      tags.append(rolePill(item.label, item.color), duplicateBadge(item));
      row.append(tags, element('span', 'mono muted', item.source.kind === 'image' ? '图片' : clock(item.time)));
      const details = element('div', 'row spaced', '');
      const file = element('span', 'truncate muted', item.source.name);
      file.title = item.source.name;
      const back = button('gallery-jump-' + item.id, '跳回源帧', 'table-link');
      back.onclick = () => jump(item);
      details.append(file);
      const links = element('div', 'row wrap spaced', '');
      if (item.source.kind !== 'image') links.append(back);
      if (app.project) locate(item, links, 'gallery-reveal-' + item.id);
      else {
        const position = button('gallery-path-' + item.id, '查看位置', 'table-link');
        position.onclick = () => preview(item);
        links.append(position);
      }
      links.append(removeAction(item, 'gallery-remove-' + item.id));
      meta.append(row, details, links);
      card.append(media, meta);
      desk.card(card,item,selection.picked,()=>selection.selected(i),()=>selection.focus(i),()=>[
        {id:'preview',label:'预览',click:()=>media.click()},
        {id:'locate',label:'查看位置',click:()=>preview(item)},
        {id:'crop',label:'AI 裁剪',click:()=>ai.click()},
        {id:'remove',label:'删除当前列表所选 · ' + selection.picked().length,click:()=>query(root,'#gallery-remove-selected').click()},
      ]);
      return card;

  }

  function render(): void {
    if (!active) return;
    clearGallery();
    if (!sources.refresh()) { scanning = null; return; }
    places();
    const id = sources.source();
    const sourceItems = app.state.gallery.filter(item => !id || (id === 'images' ? item.source.kind === 'image' : item.source.id === id));
    const roles = new Map(sourceItems.map(item => [roleKey(item), item.label]));
    selectOptions(role, [['', '全部角色'], ...roles]);
    const next = desk.view.arrange(datasetItems(sourceItems.filter(item => !role.value || roleKey(item) === role.value), 0)
      .sort((a, b) => b.createdAt - a.createdAt));
    if (next.length !== scope.length || next.some((item, index) => item.id !== scope[index]!.id || item.png !== scope[index]!.png)) {
      scanning = null;
      duplicates = null;
      duplicateOnly.checked = false;
    }
    scope = next;
    const duplicateIds = duplicates?.ids;
    items = duplicateOnly.checked && duplicateIds ? scope.filter(item => duplicateIds.has(item.id)) : scope;
    selection.reset(items);
    count.textContent = `${items.length} 张`;
    ai.disabled = sendReview.disabled = folder.disabled = zip.disabled = exporting || !items.length;
    renderQuality();
    renderScanControls();
    if(items.length>360){
      shownCount=items.length;
      selection.windowed(items.length,i=>makeCard(items[i]!,i));
    } else if (items.length) appendPage();
    else container.append(element('div', 'empty-state', app.state.gallery.length ? '当前筛选无图片。' : '手动保存的裁剪和接收后存入图库的候选会显示在这里。'));
  }

  ai.onclick = () => crop(selection.targets().map(input));
  role.onchange = render;
  duplicateOnly.onchange = render;
  scanButton.onclick = () => run(app, scanDuplicates);
  function exportSelection(send: (list: GalleryItem[]) => Promise<void>): void {
    run(app, async () => {
      if (exporting || !items.length) return;
      const exported = selection.targets();
      exporting = true;
      ai.disabled = sendReview.disabled = folder.disabled = zip.disabled = true;
      try { await send(exported); }
      finally { exporting = false; ai.disabled = sendReview.disabled = folder.disabled = zip.disabled = !items.length; }
    });
  }
  query(root, '#gallery-plan').onclick = () => {
    const ids = selection.picked().map(item => item.id);
    if (ids.length) review.pickedPlan({ ids, files: [] });
    else sources.createPlan();
  };
  sendReview.onclick = () => exportSelection(review.fromGallery);
  zip.onclick = () => exportSelection(list => exportZipSelection(app, list));
  folder.onclick = () => exportSelection(async list => {
    const destination = await localOutput(app);
    if (desktop && !destination) return;
    await exportFolder(destination, list, app.project);
    places();
    app.notice(`已导出 ${list.length} 张图库图像 · ${app.project ? '数据集目录' : '本地目录'}`, 'ok');
  });
  modal.onclose = () => {
    if (modal.open) return;
    clearURLs(previewURLs);
    body.replaceChildren();
  };

  let position = 0;
  let loaded = 0;
  return { link: async (path:string) => { app.go('gallery'); await sources.link(path); }, local: () => { role.value = ''; duplicateOnly.checked = false; sources.local(); }, busy: () => desk.busy() || exporting || selection.busy() || sources.busy(), refresh: render, show: () => {
      active = true;
      render();
      while (shownCount < Math.min(loaded,items.length)) appendPage();
      if (!sources.path()) requestAnimationFrame(()=>window.scrollTo(0,position));
    },
    hide: () => { position = scrollY; loaded = shownCount; sources.hide(); active = false; scanning = null; clearGallery(); } };
}
