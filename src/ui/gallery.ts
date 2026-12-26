import { icon } from '../brand/logo';
import { computeConceptRepeats, datasetItems, exportFolder, savePNG } from '../core/exporter';
import { exportZipSelection } from './zip-export';
import type { GalleryItem } from '../core/types';
import { canvasOf, contextOf } from '../core/video';
import type { App } from './common';
import { confirmAction, blobImage, button, clearURLs, clock, createDialog, element, query, rolePill, run, sectionHeading, selectOptions } from './common';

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

export function gallery(root: HTMLElement, app: App, review: (list: GalleryItem[]) => Promise<void>) {
  root.innerHTML = `
    ${sectionHeading('图库', '按源视频与角色查看已保存的裁剪，或返回原始画面继续取图。')}
    <section class="panel">
      <header class="panel-head gallery-toolbar">
        <div class="row wrap">
          <label class="field">视频范围<select id="gallery-source"><option value="">全部视频</option></select></label>
          <label class="field">角色<select id="gallery-role"><option value="">全部角色</option></select></label>
        </div>
        <div class="row"><span id="gallery-count" class="mono muted"></span><button type="button" class="btn" id="gallery-review">送终审</button><button type="button" class="btn plum" id="gallery-folder">${app.project ? '写入数据集' : '导出到目录'}</button><button type="button" class="btn ink" id="gallery-zip">${icon('save')}${app.project ? '导出 ZIP' : '导出当前筛选 ZIP'}</button></div>
      </header>
      <section class="gallery-quality" aria-labelledby="gallery-quality-title">
        <h2 id="gallery-quality-title">数据集质量与平衡概览</h2>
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
      </section>
      <div id="gallery-grid" class="masonry"></div>
      <footer class="panel-foot gallery-pagination" hidden>
        <button type="button" class="btn" id="gallery-more" aria-controls="gallery-grid"></button>
      </footer>
    </section>`;
  const container = query(root, '#gallery-grid');
  const source = query<HTMLSelectElement>(root, '#gallery-source');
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
  const pagination = query(root, '.gallery-pagination');
  const more = query<HTMLButtonElement>(root, '#gallery-more');
  const modal = createDialog('gallery-preview', '裁剪预览');
  const body = element('div', 'panel-body stack', '');
  modal.append(body);
  const urls: string[] = [];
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
          for (let prior = 0; prior < index; prior++) {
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

  function jump(item: GalleryItem): void {
    if (modal.open) modal.close();
    run(app, () => app.openSource(item.source, item.time));
  }

  function preview(item: GalleryItem): void {
    clearURLs(previewURLs);
    const image = blobImage(item.png, item.label, 'preview-large', previewURLs);
    const meta = element('div', 'row wrap', '');
    meta.append(rolePill(item.label, item.color), element('span', 'mono muted', `${item.width} × ${item.height} px · ${clock(item.time)}`), duplicateBadge(item));
    const file = element('p', 'muted', item.source.name);
    const actions = element('div', 'row wrap', '');
    const back = button('preview-jump', '跳回源帧', 'btn plum');
    back.onclick = () => jump(item);
    const download = button('preview-download', '下载 PNG', 'btn');
    download.onclick = () => savePNG(item, app.project, items.indexOf(item) + 1);
    const remove = button('preview-delete', '移出图库', 'btn');
    remove.onclick = async () => {
      if (!await confirmAction('移出这张图库图像？')) return;
      run(app, async () => {
        await app.storage.deleteGallery(item.id);
        await app.refreshGallery();
        app.notice('已移出图库', 'ok');
      });
    };
    actions.append(back, download, remove);
    body.replaceChildren(image, meta);
    if (item.provenance) {
      const { edited, uncertain, originalBox, finalBox } = item.provenance;
      const badges = element('div', 'row wrap', '');
      if (edited) badges.append(element('span', 'provenance-badge', '已修订'));
      if (uncertain) badges.append(element('span', 'provenance-badge', '身份不确定'));
      if (originalBox || finalBox) badges.append(element('span', 'provenance-badge', '裁框信息'));
      if (badges.childElementCount) body.append(badges);
    }
    body.append(file, actions);
    modal.showModal();
  }

  function clearGallery(): void {
    if (modal.open) modal.close();
    clearURLs(previewURLs);
    clearURLs(urls);
    body.replaceChildren();
    container.replaceChildren();
    items = [];
    shownCount = 0;
    pagination.hidden = true;
  }

  function appendPage(): void {
    const page = items.slice(shownCount, shownCount + PAGE_SIZE);
    container.append(...page.map(item => {
      const card = element('article', 'gallery-card', '');
      card.dataset.galleryId = item.id;
      const media = button('gallery-preview-' + item.id, '', 'gallery-image-button');
      media.setAttribute('aria-label', `放大预览 ${item.label} ${clock(item.time)}`);
      const image = blobImage(item.png, item.label, '', urls);
      image.width = item.width;
      image.height = item.height;
      image.setAttribute('loading', 'lazy');
      media.append(image);
      media.onclick = () => preview(item);
      const meta = element('div', 'gallery-meta stack small', '');
      const row = element('div', 'row wrap spaced', '');
      const tags = element('div', 'row wrap', '');
      tags.append(rolePill(item.label, item.color), duplicateBadge(item));
      row.append(tags, element('span', 'mono muted', clock(item.time)));
      const details = element('div', 'row spaced', '');
      const file = element('span', 'truncate muted', item.source.name);
      file.title = item.source.name;
      const back = button('gallery-jump-' + item.id, '跳回源帧', 'table-link');
      back.onclick = () => jump(item);
      details.append(file, back);
      meta.append(row, details);
      card.append(media, meta);
      return card;
    }));
    shownCount += page.length;
    pagination.hidden = shownCount >= items.length;
    more.textContent = `加载更多（已显示 ${shownCount} / ${items.length}）`;
  }

  function render(): void {
    if (!active) return;
    clearGallery();
    const sources = new Map(app.state.gallery.map(item => [item.source.id, item.source.name]));
    selectOptions(source, [['', '全部视频'], ...sources]);
    const sourceItems = app.state.gallery.filter(item => !source.value || item.source.id === source.value);
    const roles = new Map(sourceItems.map(item => [roleKey(item), item.label]));
    selectOptions(role, [['', '全部角色'], ...roles]);
    const next = datasetItems(sourceItems.filter(item => !role.value || roleKey(item) === role.value), 0)
      .sort((a, b) => b.createdAt - a.createdAt);
    if (next.length !== scope.length || next.some((item, index) => item.id !== scope[index]!.id || item.png !== scope[index]!.png)) {
      scanning = null;
      duplicates = null;
      duplicateOnly.checked = false;
    }
    scope = next;
    const duplicateIds = duplicates?.ids;
    items = duplicateOnly.checked && duplicateIds ? scope.filter(item => duplicateIds.has(item.id)) : scope;
    count.textContent = `${items.length} 张`;
    sendReview.disabled = folder.disabled = zip.disabled = exporting || !items.length;
    renderQuality();
    renderScanControls();
    if (items.length) appendPage();
    else container.append(element('div', 'empty-state', app.state.gallery.length ? '当前筛选无图片。' : '手动保存的裁剪和接收后存入图库的候选会显示在这里。'));
  }

  source.onchange = render;
  role.onchange = render;
  duplicateOnly.onchange = render;
  scanButton.onclick = () => run(app, scanDuplicates);
  more.onclick = appendPage;
  function exportSelection(send: (list: GalleryItem[]) => Promise<void>): void {
    run(app, async () => {
      if (exporting || !items.length) return;
      const exported = items;
      exporting = true;
      sendReview.disabled = folder.disabled = zip.disabled = true;
      try { await send(exported); }
      finally { exporting = false; sendReview.disabled = folder.disabled = zip.disabled = !items.length; }
    });
  }
  sendReview.onclick = () => exportSelection(review);
  zip.onclick = () => exportSelection(list => exportZipSelection(app, list));
  folder.onclick = () => exportSelection(async list => {
    await exportFolder(await app.output('dataset'), list, app.project);
    app.notice(`已导出 ${list.length} 张图库图像 · ${app.project ? '数据集目录' : '本地目录'}`, 'ok');
  });
  modal.onclose = () => {
    if (modal.open) return;
    clearURLs(previewURLs);
    body.replaceChildren();
  };

  return { busy: () => exporting, refresh: render, show: () => { active = true; render(); },
    hide: () => { active = false; scanning = null; clearGallery(); } };
}
