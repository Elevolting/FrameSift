import { icon } from '../brand/logo';
import { datasetItems, exportZip, savePNG } from '../core/exporter';
import type { GalleryItem } from '../core/types';
import type { App } from './common';
import { blobImage, button, clearURLs, clock, createDialog, element, query, rolePill, run, sectionHeading, selectOptions } from './common';

export function gallery(root: HTMLElement, app: App) {
  root.innerHTML = `
    ${sectionHeading('图库', '按源视频与角色查看已保存的裁剪，或返回原始画面继续取图。')}
    <section class="panel">
      <header class="panel-head gallery-toolbar">
        <div class="row wrap">
          <label class="field">视频范围<select id="gallery-source"><option value="">全部视频</option></select></label>
          <label class="field">角色<select id="gallery-role"><option value="">全部角色</option></select></label>
        </div>
        <div class="row"><span id="gallery-count" class="mono muted"></span><button type="button" class="btn ink" id="gallery-zip">${icon('save')}导出当前筛选 ZIP</button></div>
      </header>
      <div id="gallery-grid" class="masonry"></div>
    </section>`;
  const container = query(root, '#gallery-grid');
  const source = query<HTMLSelectElement>(root, '#gallery-source');
  const role = query<HTMLSelectElement>(root, '#gallery-role');
  const zip = query<HTMLButtonElement>(root, '#gallery-zip');
  const modal = createDialog('gallery-preview', '裁剪预览');
  const body = element('div', 'panel-body stack', '');
  modal.append(body);
  const urls: string[] = [];
  const previewURLs: string[] = [];
  let active = false;
  let exporting = false;

  function visible(): GalleryItem[] {
    return app.state.gallery.filter(item => (!source.value || item.source.id === source.value)
      && (!role.value || (item.roleId ?? item.label) === role.value)).sort((a, b) => b.createdAt - a.createdAt);
  }

  function jump(item: GalleryItem): void {
    if (modal.open) modal.close();
    run(app, () => app.openSource(item.source, item.time));
  }

  function preview(item: GalleryItem): void {
    clearURLs(previewURLs);
    const image = blobImage(item.png, item.label, 'preview-large', previewURLs);
    const meta = element('div', 'row wrap', '');
    meta.append(rolePill(item.label, item.color), element('span', 'mono muted', `${item.width} × ${item.height} px · ${clock(item.time)}`));
    const file = element('p', 'muted', item.source.name);
    const actions = element('div', 'row wrap', '');
    const back = button('preview-jump', '跳回源帧', 'btn plum');
    back.onclick = () => jump(item);
    const download = button('preview-download', '下载 PNG', 'btn');
    download.onclick = () => savePNG(item);
    const remove = button('preview-delete', '移出图库', 'btn');
    remove.onclick = () => {
      if (!window.confirm('移出这张图库图像？')) return;
      run(app, async () => {
        await app.storage.deleteGallery(item.id);
        await app.refreshGallery();
        modal.close();
        app.notice('已移出图库', 'ok');
      });
    };
    actions.append(back, download, remove);
    body.replaceChildren(image, meta, file, actions);
    modal.showModal();
  }

  function render(): void {
    if (!active) return;
    clearURLs(urls);
    const sources = new Map(app.state.gallery.map(item => [item.source.id, item.source.name]));
    const roles = new Map(app.state.gallery.filter(item => !source.value || item.source.id === source.value)
      .map(item => [item.roleId ?? item.label, item.label]));
    selectOptions(source, [['', '全部视频'], ...sources]);
    selectOptions(role, [['', '全部角色'], ...roles]);
    const items = visible();
    query(root, '#gallery-count').textContent = `${items.length} 张`;
    zip.disabled = exporting || !items.length;
    if (!items.length) {
      container.replaceChildren(element('div', 'empty-state', app.state.gallery.length ? '当前筛选无图片。' : '手动保存的裁剪和接收后存入图库的候选会显示在这里。'));
      return;
    }
    container.replaceChildren(...items.map(item => {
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
      const row = element('div', 'row spaced', '');
      row.append(rolePill(item.label, item.color), element('span', 'mono muted', clock(item.time)));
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
  }

  source.onchange = render;
  role.onchange = render;
  zip.onclick = () => run(app, async () => {
    if (exporting) return;
    const items = datasetItems(visible(), 0);
    if (!items.length) return;
    exporting = true;
    zip.disabled = true;
    try { await exportZip(items); app.notice(`已导出 ${items.length} 张图库图像`, 'ok'); }
    finally { exporting = false; zip.disabled = !visible().length; }
  });
  modal.onclose = () => clearURLs(previewURLs);

  return { refresh: render, show: () => { active = true; render(); },
    hide: () => { active = false; clearURLs(urls); container.replaceChildren(); } };
}
