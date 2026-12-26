import { createVisionClient } from '../core/ai-client';
import { fitCrop, fromBox, RATIOS } from '../core/crop-math';
import { cropPNG, moving } from '../core/image-review';
import type { LibraryFile } from '../core/library';
import type { GalleryItem, Ratio, Source } from '../core/types';
import { resizeImage } from '../core/video';
import { createDialog, itemFromCrop, query, run, toBox } from './common';
import type { App } from './common';

export function imageCrop(app: App, review: (items: GalleryItem[]) => Promise<void>, showGallery: () => void) {
  const dialog = createDialog('image-crop', 'AI 裁剪');
  dialog.insertAdjacentHTML('beforeend', `
    <div class="panel-body stack">
      <p id="image-crop-summary"></p>
      <label class="field">定位目标<select id="image-crop-mode"><option value="text">文字描述</option><option value="roles">已启用的角色及参考图</option></select></label>
      <label class="field">目标描述<input id="image-crop-description" placeholder="例如，画面中的每一架飞机"></label>
      <div class="row">
        <label class="field flex">比例<select id="image-crop-ratio">${Object.keys(RATIOS).map(r => `<option value="${r}">${r === 'free' ? '自由' : r}</option>`).join('')}</select></label>
        <label class="field flex">外扩留白（%）<input type="number" min="0" max="50" value="0" id="image-crop-padding"></label>
      </div>
      <p class="muted" id="image-crop-status" role="status"></p>
      <div class="row wrap">
        <button class="btn plum" id="image-crop-start">开始裁剪并存入图库</button>
        <button class="btn" id="image-crop-cancel" hidden>停止</button>
        <button class="btn" id="image-crop-view" hidden>查看图库</button>
        <button class="btn" id="image-crop-review" hidden>终审本次结果</button>
      </div>
    </div>`);
  const field = <T extends HTMLElement>(id: string) => query<T>(dialog, '#image-crop-' + id);
  const mode = field<HTMLSelectElement>('mode');
  const description = field<HTMLInputElement>('description');
  const ratio = field<HTMLSelectElement>('ratio');
  const padding = field<HTMLInputElement>('padding');
  const status = field('status');
  const start = field<HTMLButtonElement>('start');
  const stop = field('cancel');
  const view = field('view');
  const send = field('review');
  let inputs: readonly LibraryFile[] = [];
  let results: GalleryItem[] = [];
  let controller: AbortController | null = null;

  mode.onchange = () => { description.parentElement!.hidden = mode.value === 'roles'; };
  dialog.oncancel = event => { if (controller) event.preventDefault(); };
  dialog.onclose = () => { inputs = []; results = []; };
  stop.onclick = () => controller?.abort();
  view.onclick = () => { dialog.close(); showGallery(); };
  send.onclick = () => {
    const items = results;
    dialog.close();
    run(app, () => review(items));
  };

  function controls(): void {
    const busy = !!controller;
    for (const control of [start, mode, description, ratio, padding, field<HTMLButtonElement>('close')]) control.disabled = busy;
    stop.hidden = !busy;
    send.hidden = view.hidden = busy || !results.length;
    start.hidden = !!results.length && !busy;
  }

  start.onclick = () => run(app, async () => {
    const protocol = app.state.protocol;
    const config = app.state.configs[protocol];
    const roles = app.state.roles.filter(role => role.enabled);
    const text = description.value.trim();
    const fail = (message: string) => { status.textContent = message; };
    if (!config.model.trim()) return fail('请先在设置中填写视觉模型 ID。');
    if (mode.value === 'roles' && !roles.length) return fail('请先在 AI 提取页启用角色。');
    if (mode.value === 'text' && !text) return fail('请填写要裁剪的目标。');
    if (!padding.checkValidity() || !Number.isFinite(padding.valueAsNumber)) return fail('外扩留白须为 0–50 的整数。');
    controller = new AbortController();
    const { signal } = controller;
    controls();
    let skipped = 0;
    let current = '';
    try {
      const client = await createVisionClient({ config, protocol, signal }, mode.value === 'roles'
        ? { mode: 'roles', roles } : { mode: 'text', description: text });
      for (const [i, file] of inputs.entries()) {
        signal.throwIfAborted();
        current = file.path;
        status.textContent = `处理 ${i + 1} / ${inputs.length} · ${current}`;
        const { blob } = await file.load();
        if (moving(current, await blob.slice(0, 4096).arrayBuffer())) { skipped++; continue; }
        const bitmap = await createImageBitmap(blob);
        const source: Source = { kind: 'image', id: crypto.randomUUID(), name: current, duration: 0,
          width: bitmap.width, height: bitmap.height };
        bitmap.close();
        const response = await client.locate(await resizeImage(blob, config.uploadSide));
        for (const { role, bbox, label, caption } of response.matches) {
          signal.throwIfAborted();
          const rect = fitCrop(fromBox(bbox, source), source, ratio.value as Ratio, role?.padding ?? padding.valueAsNumber / 100);
          const png = await cropPNG(blob, rect);
          results.push(itemFromCrop({ rect, png, provenance: { cropPath: 'canvas', finalBox: toBox(rect, source) } },
            source, 0, role, label, caption, bbox));
        }
      }
      signal.throwIfAborted();
      stop.hidden = true;
      status.textContent = '正在保存裁剪…';
      if (results.length) await app.saveGallery(results, 'gallery');
      status.textContent = `已存入图库 ${results.length} 张 · 跳过动图 ${skipped} 张`;
    } catch (error) {
      results = [];
      status.textContent = signal.aborted ? '已停止，本批未入库。' : `${current} · ${String(error)}`;
    } finally {
      controller = null;
      controls();
    }
  });
  return {
    busy: () => !!controller,
    open(files: readonly LibraryFile[]) {
      inputs = files;
      results = [];
      const config = app.state.configs[app.state.protocol];
      field('summary').textContent = `共 ${files.length} 张。开始后将缩略图与所选参考图发送到 ${config.model || '设置中的视觉模型'}。裁剪另存为 PNG，保留原文件。`;
      status.textContent = '动图跳过。仅保存命中目标的裁剪，无需审核。';
      controls();
      dialog.showModal();
    },
  };
}
