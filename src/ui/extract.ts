import { icon } from '../brand/logo';
import { createVisionClient } from '../core/ai-client';
import type { VisionTarget } from '../core/ai-client';
import { fitCrop, fromBox, RATIOS } from '../core/crop-math';
import { datasetItems, exportDesktopDirectory, exportDirectory, exportZip } from '../core/exporter';
import type { Action, Ratio, ReviewRow, ReviewStatus, Role } from '../core/types';
import { createDecoder, measureFrame, previewFrame, selectFrames } from '../core/video';
import type { FrameStats } from '../core/video';
import type { SelectedVideo } from './workbench';
import type { App } from './common';
import { blobImage, button, clearURLs, clock, element, galleryItem, keyLabel, query, rolePill, run, sectionHeading, selectOptions } from './common';

const STATUS: Record<ReviewStatus, string> = { pending: '待审核', accepted: '已接收', rejected: '已拒绝', missed: '未命中', error: '失败' };

export function extract(root: HTMLElement, app: App, openRoles: () => void) {
  root.innerHTML = `
    ${sectionHeading('AI 提取与审核', '先用本地场景、清晰度与相似度筛选，再让视觉模型定位并生成裁剪候选。')}
    <div class="extract-grid">
      <div class="stack extract-main">
        <section class="panel" aria-label="审核队列">
          <header class="panel-head"><div class="row"><h2>审核队列</h2><span id="review-count" class="count-pill">0</span></div>
            <div class="row"><button type="button" class="btn" id="review-prev" aria-label="上一条候选">${icon('left')}</button>
              <button type="button" class="btn" id="review-next" aria-label="下一条候选">${icon('right')}</button></div></header>
          <div id="pipeline-flow" class="pipeline" aria-label="提取进度"></div>
          <div class="filter-row">
            <label class="field">审核状态<select id="filter-status"><option value="">全部状态</option>
              ${Object.entries(STATUS).map(([id, text]) => `<option value="${id}">${text}</option>`).join('')}</select></label>
            <label class="field">角色<select id="filter-role"><option value="">全部角色</option></select></label>
            <label class="field">置信度下限<select id="filter-confidence"><option value="0">全部</option><option value="0.5">≥ 50%</option>
              <option value="0.7">≥ 70%</option><option value="0.9">≥ 90%</option></select></label>
            <label class="field">裁剪最小边<select id="filter-size"><option value="0">全部</option><option value="64">≥ 64 px</option>
              <option value="128">≥ 128 px</option><option value="256">≥ 256 px</option><option value="512">≥ 512 px</option></select></label>
          </div>
          <div class="review-body" id="review-body"></div>
          <div class="review-table-wrap">
            <table><thead><tr><th>时间戳</th><th>命中目标</th><th>置信度</th><th>状态</th></tr></thead><tbody id="review-table"></tbody></table>
          </div>
          <footer class="panel-foot review-foot"><div class="row" id="review-key-hints"></div>
            <button type="button" class="btn" id="review-gallery">${icon('image')}接收项存入图库</button></footer>
        </section>
      </div>
      <aside class="stack">
        <section class="panel">
          <header class="panel-head"><h2>提取条件</h2><button type="button" class="btn" id="open-roles">${icon('plus')}角色库</button></header>
          <div class="panel-body stack">
            <div class="mode-tabs" role="group" aria-label="目标来源">
              <button type="button" id="mode-roles" aria-pressed="true">按角色库</button>
              <button type="button" id="mode-text" aria-pressed="false">按文字描述</button>
            </div>
            <div id="extract-role-targets" class="row wrap"></div>
            <label class="field" id="text-target-field" hidden>目标描述<textarea id="extract-description" rows="3" placeholder="例如：戴红色帽子并背灰色背包的人"></textarea></label>
            <div class="source-line" id="extract-source">请先在手动取图载入视频</div>
            <div class="field-grid">
              <label class="field">采样间隔（秒）<input id="sample-interval" type="number" min="0.1" max="120" step="0.1" value="0.5"></label>
              <label class="field">场景变化阈值<input id="scene-threshold" type="number" min="0.01" max="1" step="0.01" value="0.08"></label>
              <label class="field">dHash 去重 ≤<input id="hash-threshold" type="number" min="0" max="64" step="1" value="6"></label>
              <label class="field">裁剪比例<select id="extract-ratio">${Object.keys(RATIOS).map(ratio => `<option value="${ratio}">${ratio === 'free' ? '自由' : ratio}</option>`).join('')}</select></label>
              <label class="field">外扩留白（%）<input id="extract-padding" type="number" min="0" max="50" step="1" value="0"></label>
              <label class="check scan-check"><input type="checkbox" id="enable-grid" checked>3×3 拼图粗扫</label>
            </div>
            <div class="row">
              <button type="button" class="btn plum flex" id="start-extract">${icon('sparkle')}开始提取</button>
              <button type="button" class="btn" id="cancel-extract" hidden>取消</button>
            </div>
            <p id="extract-progress" class="muted" role="status">等待开始</p>
          </div>
        </section>
        <section class="panel">
          <header class="panel-head"><h2>数据集导出</h2>${icon('folder')}</header>
          <div class="panel-body stack">
            <label class="field">导出最小边长（px）<input type="number" id="export-min-side" min="0" max="8192" step="1" value="0"></label>
            <div class="row" aria-label="导出方式">
              <button type="button" class="btn flex" id="export-folder">${icon('folder')}写入目录</button>
              <button type="button" class="btn ink flex" id="export-zip">${icon('save')}导出 ZIP</button>
            </div>
            <p class="muted" id="export-count"></p>
          </div>
        </section>
      </aside>
    </div>`;

  const control = <K extends HTMLElement>(id: string): K => query<K>(root, '#' + id);
  const statusFilter = control<HTMLSelectElement>('filter-status');
  const roleFilter = control<HTMLSelectElement>('filter-role');
  const confidenceFilter = control<HTMLSelectElement>('filter-confidence');
  const sizeFilter = control<HTMLSelectElement>('filter-size');
  const desc = control<HTMLTextAreaElement>('extract-description');
  const grid = control<HTMLInputElement>('enable-grid');
  const minSide = control<HTMLInputElement>('export-min-side');
  const progress = control('extract-progress');
  const placeholder = control('review-body');
  const table = control('review-table');
  const start = control<HTMLButtonElement>('start-extract');
  const cancel = control<HTMLButtonElement>('cancel-extract');
  const previous = control<HTMLButtonElement>('review-prev');
  const next = control<HTMLButtonElement>('review-next');
  const folder = control<HTMLButtonElement>('export-folder');
  const zip = control<HTMLButtonElement>('export-zip');
  const gallery = control<HTMLButtonElement>('review-gallery');
  const urls: string[] = [];
  let source: SelectedVideo | null = null;
  let mode: VisionTarget['mode'] = 'roles';
  let rows: ReviewRow[] = [];
  let selected: string | null = null;
  let controller: AbortController | null = null;
  let exporting = false;
  let counts = { samples: 0, scenes: 0, dedup: 0, shortlisted: 0, successes: 0, failed: 0 };

  function accepted() {
    return rows.flatMap(row => row.status === 'accepted' && row.item ? [row.item] : []);
  }

  function filtered(): ReviewRow[] {
    return rows.filter(row => (!statusFilter.value || row.status === statusFilter.value)
      && (!roleFilter.value || (row.item?.roleId ?? row.item?.label) === roleFilter.value)
      && (Number(confidenceFilter.value) === 0 || (row.confidence ?? -1) >= Number(confidenceFilter.value))
      && (Number(sizeFilter.value) === 0 || (row.item && Math.min(row.item.width, row.item.height) >= Number(sizeFilter.value))));
  }

  function review(id: string, status: 'accepted' | 'rejected'): void {
    rows = rows.map(row => row.id === id && row.item ? { ...row, status } : row);
    selected = id;
    render();
  }

  function reviewPreview(row: ReviewRow | undefined): void {
    clearURLs(urls);
    if (!row) {
      const empty = element('div', 'empty-state review-empty', '');
      empty.innerHTML = `<div class="empty-icon">${icon('image')}</div><h3>${rows.length ? '当前筛选无结果' : '暂无提取候选'}</h3>`;
      placeholder.replaceChildren(empty);
      return;
    }
    const body = element('div', 'review-detail', '');
    const imageArea = element('div', 'review-image', '');
    if (row.item) imageArea.append(blobImage(row.item.png, row.item.label, '', urls));
    else imageArea.innerHTML = `<div class="empty-icon">${icon('image')}</div>`;
    const text = element('div', 'review-info stack small', '');
    text.append(element('span', 'mono muted', clock(row.time)), element('h3', '', row.item?.label ?? STATUS[row.status]));
    if (row.item) {
      text.append(element('span', 'mono muted', `${row.item.width} × ${row.item.height} px`),
        element('p', 'caption-text', row.item.caption || '无正文标签'));
      const actions = element('div', 'row wrap', '');
      const accept = button('accept-review', '接收', 'btn plum');
      const reject = button('reject-review', '拒绝', 'btn');
      accept.disabled = row.status === 'accepted';
      reject.disabled = row.status === 'rejected';
      accept.onclick = () => review(row.id, 'accepted');
      reject.onclick = () => review(row.id, 'rejected');
      actions.append(accept, reject);
      text.append(actions);
    }
    if (row.detail) text.append(element('p', row.status === 'error' ? 'error-text' : 'muted', row.detail));
    body.append(imageArea, text);
    placeholder.replaceChildren(body);
  }

  function updateExport(): void {
    const kept = accepted();
    const limit = minSide.valueAsNumber;
    const valid = Number.isInteger(limit) && limit >= 0 && limit <= 8192;
    const count = valid ? datasetItems(kept, limit).length : 0;
    control('export-count').textContent = valid
      ? `已接收 ${kept.length} 张 · 符合导出条件 ${count} 张`
      : '请输入 0–8192 的整数边长';
    zip.disabled = exporting || count === 0;
    folder.disabled = exporting || count === 0;
    gallery.disabled = exporting || kept.length === 0;
  }

  function render(): void {
    const choices = new Map<string, string>();
    for (const row of rows) if (row.item) choices.set(row.item.roleId ?? row.item.label, row.item.label);
    selectOptions(roleFilter, [['', '全部角色'], ...choices]);
    const visible = filtered();
    const picked = visible.find(row => row.id === selected) ?? visible[0];
    selected = picked?.id ?? null;
    control('review-count').textContent = `${visible.length} / ${rows.length}`;
    previous.disabled = next.disabled = visible.length < 2;
    table.replaceChildren(...visible.map(row => {
      const tr = element('tr', 'review-row', '');
      tr.dataset.reviewId = row.id;
      tr.dataset.status = row.status;
      tr.setAttribute('aria-selected', String(row.id === selected));
      const time = element('td', 'mono', '');
      const pick = button('review-' + row.id, clock(row.time), 'table-link mono');
      pick.onclick = () => { selected = row.id; render(); query<HTMLButtonElement>(table, '#review-' + row.id).focus(); };
      time.append(pick);
      tr.onclick = event => { if (event.target !== pick) pick.click(); };
      const label = element('td', '', '');
      if (row.item) label.append(rolePill(row.item.label, row.item.color));
      else label.textContent = '—';
      const state = element('td', '', '');
      state.append(element('span', `status-pill status-${row.status}`, STATUS[row.status]));
      tr.append(time, label, element('td', 'mono', row.confidence === null ? '—' : Math.round(row.confidence * 100) + '%'), state);
      return tr;
    }));
    reviewPreview(picked);
    updateExport();
  }

  function flow(): void {
    const metric: [string, number][] = [['本地采样', counts.samples], ['场景优选', counts.scenes], ['去重保留', counts.dedup],
      ['粗扫候选', counts.shortlisted], ['精裁完成', counts.successes], ['失败帧', counts.failed]];
    control('pipeline-flow').replaceChildren(...metric.map(([label, count]) => {
      const cell = element('div', 'pipeline-cell', '');
      cell.append(element('span', 'muted', label), element('strong', 'mono', String(count)));
      return cell;
    }));
  }

  function refresh(): void {
    const roles = app.state.roles.filter(role => role.enabled);
    control('extract-role-targets').replaceChildren(...(roles.length
      ? roles.map(role => rolePill(role.name, role.color))
      : [element('span', 'muted', '请在角色库中添加并启用角色。')]));
    control('extract-source').textContent = source ? `${source.info.name} · ${clock(source.info.duration)}` : '请先在手动取图载入视频';
    control('extract-role-targets').hidden = mode !== 'roles';
    control('text-target-field').hidden = mode !== 'text';
    start.disabled = !source || controller !== null || (mode === 'roles' ? !roles.length : !desc.value.trim());
    cancel.hidden = controller === null;
    control('mode-roles').setAttribute('aria-pressed', String(mode === 'roles'));
    control('mode-text').setAttribute('aria-pressed', String(mode === 'text'));
    const keys = app.state.shortcuts;
    control('review-key-hints').replaceChildren(...[keys.previousReview, keys.nextReview, keys.accept, keys.reject, keys.export]
      .map(code => element('kbd', '', keyLabel(code))));
    updateExport();
  }

  function readNumber(id: string, min: number, max: number, integer: boolean): number {
    const node = control<HTMLInputElement>(id);
    const value = node.valueAsNumber;
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new RangeError(`${node.labels?.[0]?.textContent?.trim() ?? id} 必须在 ${min}–${max} 范围内`);
    }
    return value;
  }

  function targetFor(roles: readonly Role[]): VisionTarget {
    return mode === 'roles' ? { mode, roles: roles.filter(role => role.enabled) }
      : { mode, description: desc.value.trim() };
  }

  const errorRow = (time: number, stage: string, detail: string): ReviewRow => ({
    id: crypto.randomUUID(), time, status: 'error', item: null, confidence: null, detail: `${stage} · ${detail}`,
  });

  async function batch(): Promise<void> {
    const current = source;
    if (!current || controller) return;
    if (rows.some(row => row.item) && !window.confirm('开始新批次会替换当前审核队列。继续提取？')) return;
    const interval = readNumber('sample-interval', 0.1, 120, false);
    const threshold = readNumber('scene-threshold', 0.01, 1, false);
    const hash = readNumber('hash-threshold', 0, 64, true);
    const padding = readNumber('extract-padding', 0, 50, true) / 100;
    const ratio = control<HTMLSelectElement>('extract-ratio').value as Ratio;
    const target = targetFor(app.state.roles);
    const useGrid = grid.checked;
    const protocol = app.state.protocol;
    const config = app.state.configs[protocol];
    if (!config.model.trim()) throw new Error('请先在设置中填写视觉模型 ID');
    controller = new AbortController();
    const { signal } = controller;
    const media = document.createElement('video');
    media.className = 'probe-video';
    media.muted = true;
    media.playsInline = true;
    document.body.append(media);
    const decoder = createDecoder(media);
    rows = [];
    selected = null;
    counts = { samples: 0, scenes: 0, dedup: 0, shortlisted: 0, successes: 0, failed: 0 };
    progress.textContent = '正在读取源视频…';
    flow();
    render();
    refresh();
    const release = current.playback instanceof File ? null : current.playback.retain();
    try {
      await decoder.open(current.playback, signal);
      const samples: FrameStats[] = [];
      const seen = new Set<number>();
      const steps = Math.ceil(current.info.duration / interval);
      for (let n = 0; n < steps; n++) {
        signal.throwIfAborted();
        const time = await decoder.seek(n * interval, signal);
        if (seen.has(time)) continue;
        seen.add(time);
        samples.push(measureFrame(media, time));
        counts.samples++;
        if (n % 8 === 0) {
          progress.textContent = `本地采样 ${n + 1} / ${steps} · ${clock(time)}`;
          flow();
        }
      }
      const { frames, scenes } = selectFrames(samples, threshold, Math.max(3, interval * 4), hash);
      counts.scenes = scenes;
      counts.dedup = frames.length;
      const client = await createVisionClient({ protocol, config, signal }, target);
      const selectedTimes: number[] = [];
      if (useGrid) {
        for (let offset = 0; offset < frames.length; offset += 9) {
          signal.throwIfAborted();
          const group = frames.slice(offset, offset + 9);
          progress.textContent = `拼图粗扫 ${Math.floor(offset / 9) + 1} / ${Math.ceil(frames.length / 9)}`;
          try {
            const images: HTMLCanvasElement[] = [];
            for (const frame of group) {
              await decoder.seek(frame.time + 0.0002, signal);
              images.push(previewFrame(media, config.uploadSide));
            }
            const hits = await client.scanGrid(images);
            selectedTimes.push(...hits.map(index => group[index - 1]!.time));
            counts.shortlisted = selectedTimes.length;
          } catch (error) {
            signal.throwIfAborted();
            rows.push(...group.map(frame => errorRow(frame.time, '拼图粗扫', error instanceof Error ? error.message : String(error))));
            counts.failed += group.length;
            render();
          }
          flow();
        }
      } else {
        selectedTimes.push(...frames.map(frame => frame.time));
        counts.shortlisted = selectedTimes.length;
        flow();
      }
      for (const [index, time] of selectedTimes.entries()) {
        signal.throwIfAborted();
        progress.textContent = `逐帧精裁 ${index + 1} / ${selectedTimes.length} · ${clock(time)}`;
        try {
          const locatedAt = await decoder.seek(time + 0.0002, signal);
          const result = await client.locate(previewFrame(media, config.uploadSide));
          signal.throwIfAborted();
          const nextRows: ReviewRow[] = [];
          for (const match of result.matches) {
            const crop = fitCrop(fromBox(match.bbox, current.info), current.info, ratio, padding);
            const item = await galleryItem(media, current.playback, current.info, locatedAt, crop, match.role, match.label, match.caption);
            signal.throwIfAborted();
            nextRows.push({ id: item.id, time: locatedAt, status: 'pending', item, confidence: match.confidence, detail: result.summaryReason });
          }
          if (!nextRows.length) nextRows.push({ id: crypto.randomUUID(), time: locatedAt, status: 'missed', item: null,
            confidence: null, detail: result.summaryReason || '模型未找到目标' });
          rows.push(...nextRows);
          counts.successes++;
        } catch (error) {
          signal.throwIfAborted();
          rows.push(errorRow(time, '逐帧精裁', error instanceof Error ? error.message : String(error)));
          counts.failed++;
        }
        flow();
        render();
      }
      progress.textContent = `完成 · 成功 ${counts.successes} 帧 · 失败 ${counts.failed} 帧 · ${rows.filter(row => row.item).length} 张候选`;
      app.notice(progress.textContent, counts.failed ? 'info' : 'ok');
    } catch (error) {
      progress.textContent = signal.aborted ? `已取消 · 成功 ${counts.successes} 帧 · 失败 ${counts.failed} 帧` : '提取中断，请查看错误详情。';
      if (!signal.aborted) throw error;
    } finally {
      decoder.close();
      media.remove();
      if (release) run(app, release);
      controller = null;
      refresh();
    }
  }

  function changeReview(direction: -1 | 1): void {
    const items = filtered();
    if (!items.length) return;
    const index = Math.max(0, items.findIndex(row => row.id === selected));
    const nextRow = items[(index + direction + items.length) % items.length]!;
    selected = nextRow.id;
    render();
    table.querySelector(`[data-review-id="${nextRow.id}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  async function send(kind: 'folder' | 'zip' | 'gallery'): Promise<void> {
    if (exporting) return;
    const items = kind === 'gallery' ? accepted() : datasetItems(accepted(), minSide.valueAsNumber);
    if (!items.length) throw new Error('没有符合条件的已接收裁剪');
    exporting = true;
    updateExport();
    try {
      if (kind === 'gallery') await app.saveGallery(items);
      else if (kind === 'zip') await exportZip(items);
      else {
        if (!app.state.directory) throw new Error('请先在「文件」中选择本地保存目录');
        if (typeof app.state.directory === 'string') await exportDesktopDirectory(app.state.directory, items);
        else await exportDirectory(app.state.directory, items);
      }
      app.notice(`已${kind === 'gallery' ? '存入图库' : '导出'} ${items.length} 张裁剪`, 'ok');
    } finally {
      exporting = false;
      updateExport();
    }
  }

  control<HTMLButtonElement>('open-roles').onclick = openRoles;
  control<HTMLButtonElement>('mode-roles').onclick = () => { mode = 'roles'; refresh(); };
  control<HTMLButtonElement>('mode-text').onclick = () => { mode = 'text'; refresh(); };
  desc.oninput = refresh;
  start.onclick = () => run(app, batch);
  cancel.onclick = () => controller?.abort();
  for (const filter of [statusFilter, roleFilter, confidenceFilter, sizeFilter]) filter.onchange = render;
  previous.onclick = () => changeReview(-1);
  next.onclick = () => changeReview(1);
  minSide.oninput = updateExport;
  folder.onclick = () => run(app, () => send('folder'));
  zip.onclick = () => run(app, () => send('zip'));
  gallery.onclick = () => run(app, () => send('gallery'));

  function shortcut(action: Action): boolean {
    if (action === 'previousReview' || action === 'nextReview') changeReview(action === 'previousReview' ? -1 : 1);
    else if (action === 'export') { if (!zip.disabled) zip.click(); }
    else if (action === 'accept' || action === 'reject') {
      const row = rows.find(item => item.id === selected);
      if (row?.item) review(row.id, action === 'accept' ? 'accepted' : 'rejected');
    } else return false;
    return true;
  }

  flow();
  render();
  refresh();
  return { refresh, shortcut, setSource: (selected: SelectedVideo | null) => { source = selected; refresh(); } };
}
