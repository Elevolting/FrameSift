import { icon } from '../brand/logo';
import { createVisionClient, VisionHTTPError } from '../core/ai-client';
import type { CaptionStyle, VisionTarget } from '../core/ai-client';
import { clamp, fitCrop, fromBox, fullFrame, RATIOS } from '../core/crop-math';
import { datasetItems, exportFolder } from '../core/exporter';
import { exportZipSelection } from './zip-export';
import { cancelVideoJob, desktop, sampleVideoFrames } from '../core/runtime';
import type { Action, Box, CropProvenance, FilterFunnelStats, GalleryItem, Point, Ratio, Rect, ReviewRow, ReviewSession, ReviewStatus, Role, Size } from '../core/types';
import { createDecoder, measureFrame, previewFrame, selectFramesAdaptive, selectFramesWithStats } from '../core/video';
import type { FrameStats } from '../core/video';
import type { SelectedVideo } from './workbench';
import type { App } from './common';
import { confirmAction, blobImage, button, captureCrop, clearURLs, clock, element, galleryItemsFromFrame, keyLabel, query, rolePill, run, sectionHeading, selectOptions } from './common';

const STATUS: Record<ReviewStatus, string> = { pending: '待审核', accepted: '已接收', rejected: '已拒绝', missed: '未命中', error: '失败' };
const UNCERTAIN = '身份不确定';
const CAPTION_STYLES: ReadonlyArray<readonly [CaptionStyle, string]> = [['natural', '自然语言描述'], ['tags', 'Danbooru 标签']];
const CHECKPOINT_FRAMES = 5;
const CAPTION_SAVE_DELAY = 400;
const UNDO_LIMIT = 30;
type ExportScope = 'filtered' | 'all';
type ExportKind = 'folder' | 'zip' | 'gallery';
type ReviewDecision = 'accepted' | 'rejected';
type CropRow = ReviewRow & { item: GalleryItem };
type ReviewRowState = Pick<ReviewRow, 'id' | 'status' | 'detail'> & {
  item: Pick<GalleryItem, 'roleId' | 'label' | 'color' | 'trigger' | 'caption' | 'provenance'>;
};

function reviewRowState({ id, status, detail, item: { roleId, label, color, trigger, caption, provenance } }: CropRow): ReviewRowState {
  return { id, status, detail, item: { roleId, label, color, trigger, caption, ...(provenance && { provenance }) } };
}

function restoreRow(row: CropRow, previous: ReviewRowState): ReviewRow {
  const { provenance: current, ...item } = row.item;
  const { provenance: prior, ...fields } = previous.item;
  let provenance = prior;
  if (current && current.finalBox !== prior?.finalBox) {
    // Keep the source coordinates of a recrop made after this review edit.
    const { edited, uncertain, originalCaption, ...crop } = current;
    provenance = { ...prior, ...crop, edited: true };
  }
  return { ...row, status: previous.status, detail: previous.detail,
    item: { ...item, ...fields, ...(provenance && { provenance }) } };
}

function hasCrop(row: ReviewRow): row is CropRow {
  return row.item !== null;
}

function isPendingCrop(row: ReviewRow): row is CropRow {
  return row.status === 'pending' && hasCrop(row);
}

function isReviewInput(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input,textarea,select,[contenteditable],[role="textbox"]') !== null;
}

function roleKey(item: GalleryItem): string {
  if (item.provenance?.uncertain) return 'uncertain';
  return item.roleId === null ? `label:${item.label}` : `role:${item.roleId}`;
}

function editedProvenance(item: GalleryItem): CropProvenance {
  return { ...item.provenance, originalCaption: item.provenance?.originalCaption ?? item.caption, edited: true };
}

function sourcePath(video: SelectedVideo): string | null {
  return video.input instanceof File ? null : video.input.path;
}

function matchesSource(video: SelectedVideo, session: ReviewSession): boolean {
  const { id, name, width, height, duration } = video.info;
  const savedSource = session.rows.find(row => row.item)?.item?.source;
  return name === session.sourceName && sourcePath(video) === session.sourcePath
    && width === session.sourceWidth && height === session.sourceHeight
    && Math.abs(duration - session.sourceDuration) < 0.1
    && (!savedSource || id === savedSource.id);
}

function probeVideo(): HTMLVideoElement {
  const media = document.createElement('video');
  media.className = 'probe-video';
  media.muted = true;
  media.playsInline = true;
  document.body.append(media);
  return media;
}

async function withReviewFrame<T>(video: SelectedVideo, time: number, signal: AbortSignal,
  useFrame: (media: HTMLVideoElement) => T | Promise<T>): Promise<T> {
  const release = video.playback instanceof File ? null : video.playback.retain();
  const media = probeVideo();
  const decoder = createDecoder(media);
  try {
    await decoder.open(video.playback, signal);
    const actual = Math.abs(decoder.time() - time) < 0.0001 ? decoder.time() : await decoder.seek(time + 0.0002, signal);
    if (Math.abs(actual - time) >= 0.001) {
      throw new Error(`无法定位审核源帧（请求 ${clock(time)}，解码 ${clock(actual)}）`);
    }
    return await useFrame(media);
  } finally {
    decoder.close();
    media.remove();
    if (release) await release();
  }
}

function pixelRect(box: Box, size: Size): Rect {
  const { x, y, width, height } = fromBox(box, size);
  const left = clamp(Math.round(x), 0, size.width - 1);
  const top = clamp(Math.round(y), 0, size.height - 1);
  return { x: left, y: top, width: clamp(Math.round(x + width), left + 1, size.width) - left,
    height: clamp(Math.round(y + height), top + 1, size.height) - top };
}

type Corner = 'nw' | 'ne' | 'sw' | 'se';
const CORNERS: readonly Corner[] = ['nw', 'ne', 'sw', 'se'];

function dragCrop(rect: Rect, delta: Point, corner: Corner | null, size: Size): Rect {
  if (!corner) return { ...rect, x: clamp(rect.x + delta.x, 0, size.width - rect.width),
    y: clamp(rect.y + delta.y, 0, size.height - rect.height) };
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const x = corner.endsWith('w') ? clamp(rect.x + delta.x, 0, right - 1) : rect.x;
  const y = corner.startsWith('n') ? clamp(rect.y + delta.y, 0, bottom - 1) : rect.y;
  const nextRight = corner.endsWith('e') ? clamp(right + delta.x, x + 1, size.width) : right;
  const nextBottom = corner.startsWith('s') ? clamp(bottom + delta.y, y + 1, size.height) : bottom;
  return { x, y, width: nextRight - x, height: nextBottom - y };
}

function sourceCropEditor(app: App, current: SelectedVideo, item: GalleryItem, signal: AbortSignal,
  apply: (rect: Rect) => Promise<void>) {
  const size = item.source;
  const editor = element('div', 'stack small', '');
  const preview = element('div', 'review-image review-source-image', '');
  const status = element('p', 'muted review-crop-status', '正在定位原始帧…');
  status.setAttribute('role', 'status');
  const stage = element('div', 'review-source-stage', '');
  stage.style.setProperty('--frame-aspect', String(size.width / size.height));
  const overlay = element('div', 'review-crop-box', '');
  const fieldset = element('fieldset', 'review-crop-controls stack small', '');
  const fields = element('div', 'review-crop-fields', '');
  const input = (key: keyof Rect, label: string, min: number, max: number): HTMLInputElement => {
    const field = element('label', 'field', label);
    const node = element('input', '', '');
    node.id = 'review-crop-' + key;
    node.type = 'number';
    node.step = '1';
    node.min = String(min);
    node.max = String(max);
    node.required = true;
    field.append(node);
    fields.append(field);
    return node;
  };
  const x = input('x', 'X', 0, size.width - 1);
  const y = input('y', 'Y', 0, size.height - 1);
  const width = input('width', '宽', 1, size.width);
  const height = input('height', '高', 1, size.height);
  const actions = element('div', 'row wrap', '');
  const recrop = button('review-recrop', '重新裁剪', 'btn plum');
  const reset = button('review-crop-reset', '重置裁框', 'btn');
  const original = button('review-crop-original', '原始检测框', 'btn');
  const originalBox = item.provenance?.originalBox;
  let savedBox = item.provenance?.finalBox;
  let savedRect = savedBox ? pixelRect(savedBox, size) : fullFrame(size);
  let currentRect = savedRect;
  let drag: { id: number; start: Point; rect: Rect; corner: Corner | null } | null = null;
  let ready = false;

  function draw(rect: Rect): void {
    currentRect = rect;
    overlay.style.left = `${rect.x / size.width * 100}%`;
    overlay.style.top = `${rect.y / size.height * 100}%`;
    overlay.style.width = `${rect.width / size.width * 100}%`;
    overlay.style.height = `${rect.height / size.height * 100}%`;
  }

  function setRect(rect: Rect): void {
    draw(rect);
    x.value = String(rect.x);
    y.value = String(rect.y);
    width.value = String(rect.width);
    height.value = String(rect.height);
    recrop.disabled = false;
    status.textContent = '';
  }

  for (const node of [x, y, width, height]) node.oninput = () => {
    const rect = { x: x.valueAsNumber, y: y.valueAsNumber, width: width.valueAsNumber, height: height.valueAsNumber };
    const valid = [x, y, width, height].every(field => field.validity.valid)
      && rect.x + rect.width <= size.width && rect.y + rect.height <= size.height;
    recrop.disabled = !valid;
    status.textContent = valid ? '' : `裁框须为原帧 ${size.width} × ${size.height} px 内的整数坐标。`;
    if (valid) draw(rect);
  };

  function startDrag(event: PointerEvent, corner: Corner | null): void {
    if (!ready || !event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    overlay.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, rect: currentRect, corner };
  }

  overlay.onpointerdown = event => startDrag(event, null);
  overlay.onpointermove = event => {
    if (!drag || drag.id !== event.pointerId) return;
    const bounds = stage.getBoundingClientRect();
    const delta = { x: Math.round((event.clientX - drag.start.x) * size.width / bounds.width),
      y: Math.round((event.clientY - drag.start.y) * size.height / bounds.height) };
    setRect(dragCrop(drag.rect, delta, drag.corner, size));
  };
  overlay.onlostpointercapture = () => { drag = null; };
  for (const corner of CORNERS) {
    const handle = element('span', `review-crop-handle handle-${corner}`, '');
    handle.onpointerdown = event => startDrag(event, corner);
    overlay.append(handle);
  }

  recrop.onclick = () => run(app, async () => {
    const rect = currentRect;
    ready = false;
    fieldset.disabled = true;
    status.textContent = '正在从源帧重新裁剪…';
    try {
      await apply(rect);
    } finally {
      ready = true;
      fieldset.disabled = false;
      if (status.textContent === '正在从源帧重新裁剪…') status.textContent = '';
    }
  });
  reset.onclick = () => setRect(savedRect);
  original.hidden = !originalBox;
  original.onclick = () => { if (originalBox) setRect(fitCrop(fromBox(originalBox, size), size, 'free', 0)); };
  actions.append(recrop, reset, original);
  fieldset.append(fields, actions);
  fieldset.disabled = true;
  preview.append(stage);
  stage.hidden = true;
  editor.append(preview, fieldset, status);
  run(app, async () => {
    try {
      const canvas = await withReviewFrame(current, item.time, signal, media => previewFrame(media, 768));
      signal.throwIfAborted();
      stage.append(canvas, overlay);
      stage.hidden = false;
      setRect(savedRect);
      if (!savedBox) status.textContent = '此记录没有裁框坐标，可在原始帧重新框选。';
      ready = true;
      fieldset.disabled = false;
    } catch (error) {
      if (signal.aborted) return;
      status.textContent = `原始帧读取失败：${error instanceof Error ? error.message : String(error)}`;
      status.classList.add('error-text');
    }
  });
  return { editor, updateBox: (box: Box | undefined) => {
    if (!box || box === savedBox) return;
    savedBox = box;
    savedRect = pixelRect(box, size);
    if (!stage.hidden) setRect(savedRect);
  } };
}

export function extract(root: HTMLElement, app: App, openRoles: () => void) {
  root.innerHTML = `
    ${sectionHeading('AI 提取与审核', '先用本地场景、清晰度与相似度筛选，再让视觉模型定位并生成裁剪候选。')}
    <div class="extract-grid">
      <div class="stack extract-main">
        <section id="review-restore" class="panel review-restore" aria-label="本地审核记录" hidden>
          <label class="field">本地审核记录<select id="restore-session"></select></label>
          <div class="stack small grow"><p id="restore-summary" class="mono muted"></p><p id="restore-warning" class="muted" role="status" hidden></p></div>
          <div class="row wrap"><button type="button" class="btn" id="restore-review">恢复审核</button>
            <button type="button" class="btn" id="delete-review">删除记录</button></div>
        </section>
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
          <div class="review-batch-actions row wrap" role="group" aria-label="批量审核与撤销">
            <button type="button" class="btn" id="accept-filtered-review">批量接收筛选</button>
            <button type="button" class="btn" id="reject-filtered-review">批量拒绝筛选</button>
            <button type="button" class="btn" id="accept-confident-review">高置信接收</button>
            <button type="button" class="btn" id="undo-review" aria-keyshortcuts="Control+Z">撤销</button>
          </div>
          <div class="review-table-wrap">
            <table><thead><tr><th>时间戳</th><th>命中目标</th><th>置信度</th><th>状态</th></tr></thead><tbody id="review-table"></tbody></table>
          </div>
          <footer class="panel-foot review-foot"><div class="row" id="review-key-hints"></div>
            <div class="row wrap"><span id="review-save-state" class="muted" role="status"></span>
              <button type="button" class="btn" id="retry-review-save" hidden>重试保存</button></div></footer>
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
              <label class="field">裁剪比例<select id="extract-ratio">${Object.keys(RATIOS).map(ratio => `<option value="${ratio}">${ratio === 'free' ? '自由' : ratio}</option>`).join('')}</select></label>
              <label class="field">外扩留白（%）<input id="extract-padding" type="number" min="0" max="50" step="1" value="0"></label>
            </div>
            <div class="row wrap scan-options">
              <label class="check"><input type="checkbox" id="enable-dedup" checked>全局 dHash 去重（≤ 6）</label>
              <label class="check"><input type="checkbox" id="enable-grid" checked>3×3 拼图粗扫</label>
            </div>
            <div class="field-grid extract-options">
              <label class="check"><input type="checkbox" id="extract-adaptive">自适应分镜（抗运镜）</label>
              <label class="field">每镜头最多保留<input id="extract-per-scene" type="number" min="1" max="5" step="1" value="2" disabled></label>
              <label class="check"><input type="checkbox" id="extract-recaption">裁后独立打标（防同框串标签）</label>
              <label class="field">打标风格<select id="extract-caption-style"></select></label>
            </div>
            <label class="check"><input type="checkbox" id="extract-direct">完成后将成功裁剪直接存入图库，跳过候选审核</label>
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
            <label class="field">保存方式<select id="export-kind">
              <option value="zip">${app.project ? "导出 ZIP" : "下载 ZIP"}</option><option value="folder">${app.project ? "写入数据集" : "写入目录"}</option><option value="gallery">存入图库</option>
            </select></label>
            <div class="export-actions" role="group" aria-label="导出范围">
              <button type="button" class="btn ink" id="export-filtered"></button>
              <button type="button" class="btn" id="export-all"></button>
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
  const dedup = control<HTMLInputElement>('enable-dedup');
  const adaptive = control<HTMLInputElement>('extract-adaptive');
  const perScene = control<HTMLInputElement>('extract-per-scene');
  const recaption = control<HTMLInputElement>('extract-recaption');
  const captionStyle = control<HTMLSelectElement>('extract-caption-style');
  selectOptions(captionStyle, CAPTION_STYLES);
  const minSide = control<HTMLInputElement>('export-min-side');
  const progress = control('extract-progress');
  const placeholder = control('review-body');
  const table = control('review-table');
  const start = control<HTMLButtonElement>('start-extract');
  const cancel = control<HTMLButtonElement>('cancel-extract');
  const previous = control<HTMLButtonElement>('review-prev');
  const next = control<HTMLButtonElement>('review-next');
  const exportKind = control<HTMLSelectElement>('export-kind');
  const exportFiltered = control<HTMLButtonElement>('export-filtered');
  const exportAll = control<HTMLButtonElement>('export-all');
  const restoreChoice = control<HTMLSelectElement>('restore-session');
  const restore = control<HTMLButtonElement>('restore-review');
  const removeSession = control<HTMLButtonElement>('delete-review');
  const retrySave = control<HTMLButtonElement>('retry-review-save');
  const acceptFiltered = control<HTMLButtonElement>('accept-filtered-review');
  const rejectFiltered = control<HTMLButtonElement>('reject-filtered-review');
  const acceptConfident = control<HTMLButtonElement>('accept-confident-review');
  const undo = control<HTMLButtonElement>('undo-review');
  const urls: string[] = [];
  const referenceURLs: string[] = [];
  let source: SelectedVideo | null = null;
  let mode: VisionTarget['mode'] = 'roles';
  let rows: ReviewRow[] = [];
  let funnel: FilterFunnelStats | null = null;
  let session: ReviewSession | null = null;
  let savedSessions: ReviewSession[] = [];
  let deletingSession = false;
  let saveState: 'idle' | 'saving' | 'failed' = 'idle';
  let saveRevision = 0;
  let lastSave: Promise<void> | null = null;
  let captionTimer: number | null = null;
  let undoHistory: { sessionId: string; steps: ReviewRowState[][] } | null = null;
  let selected: string | null = null;
  let controller: AbortController | null = null;
  let previewId: string | null | undefined;
  let previewAbort: AbortController | null = null;
  let updatePreview: ((row: ReviewRow) => void) | null = null;
  let recropping = false;
  let recaptioningId: string | null = null;
  let exporting = false;

  function accepted(candidates: readonly ReviewRow[]): GalleryItem[] {
    return candidates.flatMap(row => row.status === 'accepted' && row.item ? [row.item] : []);
  }

  function filtered(): ReviewRow[] {
    const status = statusFilter.value;
    const role = roleFilter.value;
    const confidence = Number(confidenceFilter.value);
    const size = Number(sizeFilter.value);
    return rows.filter(row => (!status || row.status === status)
      && (!role || (row.item && roleKey(row.item) === role))
      && (confidence === 0 || (row.confidence ?? -1) >= confidence)
      && (size === 0 || (row.item && Math.min(row.item.width, row.item.height) >= size)));
  }

  function reviewLocked(): boolean {
    return !session || controller !== null || deletingSession || recropping || recaptioningId !== null;
  }

  function sessionLocked(): boolean {
    return controller !== null || recropping || recaptioningId !== null || deletingSession
      || captionTimer !== null || saveState !== 'idle';
  }

  function renderRestore(): void {
    const record = savedSessions.find(item => item.id === restoreChoice.value);
    control('review-restore').hidden = !record;
    restore.disabled = sessionLocked() || record?.id === session?.id;
    removeSession.disabled = sessionLocked();
    restoreChoice.disabled = deletingSession;
    const warning = control('restore-warning');
    warning.hidden = true;
    if (!record) return;
    const pending = record.rows.filter(row => row.status === 'pending').length;
    const acceptedCount = accepted(record.rows).length;
    const rejected = record.rows.filter(row => row.status === 'rejected').length;
    control('restore-summary').textContent = `${record.rows.length} 条 · 待审核 ${pending} · 已接收 ${acceptedCount} · 已拒绝 ${rejected}`;
    warning.textContent = source ? '当前视频与此记录不匹配。载入原视频后可调整裁框。' : '载入此记录的原视频后可调整裁框。';
    warning.hidden = source !== null && matchesSource(source, record);
  }

  function updateRestoreChoices(preferredId: string | null): void {
    const options: [string, string][] = [...savedSessions].sort((a, b) => b.updatedAt - a.updatedAt).map(record =>
      [record.id, `${record.sourceName} · ${new Date(record.updatedAt).toLocaleString()} · ${record.targetText}`]);
    selectOptions(restoreChoice, options);
    if (preferredId && options.some(([id]) => id === preferredId)) restoreChoice.value = preferredId;
    renderRestore();
  }

  function renderSaveState(): void {
    control('review-save-state').textContent = captionTimer !== null ? '标签待保存…' : saveState === 'saving' ? '正在保存审核…'
      : saveState === 'failed' ? '审核保存失败' : session && !controller ? '审核已保存在本机' : '';
    retrySave.hidden = saveState !== 'failed';
    refresh();
  }

  function persistReview(): Promise<void> {
    if (!session) return Promise.resolve();
    if (captionTimer !== null) window.clearTimeout(captionTimer);
    captionTimer = null;
    const snapshot: ReviewSession = { ...session, updatedAt: Date.now(), rows: [...rows], funnel: funnel ? { ...funnel } : null };
    session = snapshot;
    const revision = ++saveRevision;
    saveState = 'saving';
    renderSaveState();
    lastSave = writeReview(snapshot, revision);
    return lastSave;
  }

  async function writeReview(snapshot: ReviewSession, revision: number): Promise<void> {
    try {
      await app.storage.putReviewSession(snapshot);
      const isNew = !savedSessions.some(record => record.id === snapshot.id);
      savedSessions = [...savedSessions.filter(record => record.id !== snapshot.id), snapshot];
      if (revision === saveRevision) saveState = 'idle';
      updateRestoreChoices(isNew ? snapshot.id : null);
    } catch (error) {
      if (revision === saveRevision) saveState = 'failed';
      throw new Error(`无法保存审核记录「${snapshot.sourceName}」：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
      if (revision === saveRevision) renderSaveState();
    }
  }

  function flushCaptionSave(): void {
    if (captionTimer !== null) run(app, persistReview);
  }

  function remember(rowsBefore: readonly CropRow[]): void {
    if (!session) return;
    if (undoHistory?.sessionId !== session.id) undoHistory = { sessionId: session.id, steps: [] };
    undoHistory.steps.push(rowsBefore.map(reviewRowState));
    if (undoHistory.steps.length > UNDO_LIMIT) undoHistory.steps.shift();
    updateUndoButton();
  }

  function updateUndoButton(): void {
    undo.disabled = reviewLocked() || undoHistory?.sessionId !== session?.id || !undoHistory?.steps.length;
  }

  function updateRow(id: string, update: (row: CropRow, item: GalleryItem) => ReviewRow): CropRow | null {
    if (!session || controller || deletingSession) return null;
    const row = rows.find(candidate => candidate.id === id);
    if (!row || !hasCrop(row)) return null;
    const updated = update(row, row.item);
    if (updated === row) return null;
    rows = rows.map(candidate => candidate === row ? updated : candidate);
    return row;
  }

  function saveAndRender(): Promise<void> {
    const saved = persistReview();
    render();
    return saved;
  }

  function review(id: string, status: ReviewDecision): void {
    if (reviewLocked()) return;
    const previous = updateRow(id, row => row.status === status ? row : { ...row, status });
    if (!previous) return;
    remember([previous]);
    run(app, saveAndRender);
  }

  function meetsConfidence(row: ReviewRow): boolean {
    return row.confidence !== null && row.confidence >= Number(confidenceFilter.value);
  }

  function reviewBatch(status: ReviewDecision, targets: readonly CropRow[]): void {
    if (reviewLocked() || !targets.length) return;
    const ids = new Set(targets.map(row => row.id));
    remember(targets);
    rows = rows.map(row => ids.has(row.id) ? { ...row, status } : row);
    run(app, saveAndRender);
  }

  function undoReview(): void {
    if (reviewLocked() || !undoHistory || undoHistory.sessionId !== session?.id) return;
    const step = undoHistory.steps.pop();
    if (!step) return;
    const previous = new Map(step.map(state => [state.id, state]));
    rows = rows.map(row => {
      const state = previous.get(row.id);
      return state && hasCrop(row) ? restoreRow(row, state) : row;
    });
    run(app, saveAndRender);
  }

  async function recropItem(current: SelectedVideo, id: string, time: number, rect: Rect): Promise<void> {
    if (recropping || recaptioningId !== null || !session || controller || deletingSession) {
      throw new Error('请等待当前审核操作完成后再裁剪');
    }
    recropping = true;
    refresh();
    render();
    try {
      const crop = await withReviewFrame(current, time, new AbortController().signal,
        media => captureCrop(media, current.playback, time, rect));
      const updated = updateRow(id, (row, item) => ({ ...row, item: { ...item,
        png: crop.png, width: crop.rect.width, height: crop.rect.height,
        provenance: { ...editedProvenance(item), ...crop.provenance } } }));
      if (updated) await persistReview();
    } finally {
      recropping = false;
      refresh();
      render();
    }
  }

  async function recaptionItem(id: string, style: CaptionStyle): Promise<void> {
    const item = rows.find(row => row.id === id)?.item;
    if (!item || !session || controller || deletingSession || recropping || recaptioningId !== null) {
      throw new Error('当前无法重打标，请选择带裁剪图的候选并等待正在进行的审核操作结束');
    }
    const protocol = app.state.protocol;
    const config = app.state.configs[protocol];
    const { signal } = new AbortController();
    recaptioningId = id;
    flushCaptionSave();
    refresh();
    render();
    try {
      let caption: string;
      try {
        const client = await createVisionClient({ protocol, config, signal }, { mode: 'text', description: item.label });
        caption = await client.captionCrop(item.png, item.label, item.trigger, style, signal);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`裁后重打标失败 · ${item.label} · ${clock(item.time)} · ${detail}`, { cause: error });
      }
      const previous = updateRow(id, (row, current) => ({ ...row,
        status: row.status === 'error' ? 'pending' : row.status,
        detail: row.status === 'error' ? '' : row.detail,
        item: { ...current, caption, provenance: editedProvenance(current) },
      }));
      if (previous) {
        remember([previous]);
        await saveAndRender();
        app.notice('已更新裁剪标签并保存审核记录', 'ok');
      }
    } finally {
      recaptioningId = null;
      refresh();
      render();
    }
  }

  function reviewPreview(row: ReviewRow | undefined): void {
    if (previewId === (row?.id ?? null)) {
      if (row) updatePreview?.(row);
      return;
    }
    previewId = row?.id ?? null;
    updatePreview = null;
    previewAbort?.abort();
    previewAbort = null;
    clearURLs(urls);
    clearURLs(referenceURLs);
    if (!row) {
      const empty = element('div', 'empty-state review-empty', '');
      empty.innerHTML = `<div class="empty-icon">${icon('image')}</div><h3>${rows.length ? '当前筛选无结果' : '暂无提取候选'}</h3>`;
      placeholder.replaceChildren(empty);
      return;
    }
    const text = element('div', 'review-info stack small', '');
    const title = element('h3', '', row.item?.label ?? STATUS[row.status]);
    const meta = element('div', 'row wrap', '');
    meta.append(title, element('span', 'mono muted', clock(row.time)));
    text.append(meta);
    if (!row.item) {
      if (row.detail) text.append(element('p', row.status === 'error' ? 'error-text' : 'muted', row.detail));
      placeholder.replaceChildren(text);
      return;
    }
    const { id } = row;

    const pictures = element('div', 'review-visuals', '');
    const original = element('section', 'review-pane stack small', '');
    original.append(element('h4', 'muted', '原始帧'));
    const current = !controller && source && session && matchesSource(source, session) ? source : null;
    previewAbort = current ? new AbortController() : null;
    const cropEditor = current && previewAbort
      ? sourceCropEditor(app, current, row.item, previewAbort.signal, rect => recropItem(current, id, row.time, rect))
      : null;
    if (cropEditor) original.append(cropEditor.editor);
    else {
      original.append(element('div', 'review-image empty-state', controller ? '提取完成后可编辑源帧裁框。'
        : `载入原视频「${row.item.source.name}」后可调整裁框。`));
    }
    const cropped = element('section', 'review-pane stack small', '');
    const imageArea = element('div', 'review-image', '');
    const size = element('span', 'mono muted', '');
    const cropHeader = element('div', 'row spaced wrap', '');
    cropHeader.append(element('h4', 'muted', '当前裁剪'), size);
    const references = element('section', 'review-references stack small', '');
    const referenceStrip = element('div', 'review-reference-strip', '');
    references.setAttribute('aria-label', '角色参考图');
    references.append(element('h4', 'muted', '角色参考图'), referenceStrip);
    references.hidden = true;
    cropped.append(cropHeader, references, imageArea);
    pictures.append(original, cropped);

    const roleField = element('label', 'field', '角色归属');
    const roleSelect = element('select', '', '');
    roleSelect.id = 'review-role';
    roleField.append(roleSelect);
    const captionField = element('label', 'field', '正文标签');
    const caption = element('textarea', '', '');
    caption.id = 'review-caption';
    caption.rows = 2;
    captionField.append(caption);
    const styleField = element('label', 'field', '打标风格');
    const reviewStyle = element('select', '', '');
    reviewStyle.id = 'review-caption-style';
    selectOptions(reviewStyle, CAPTION_STYLES);
    styleField.append(reviewStyle);
    const reCaption = button('review-recaption', '裁后重打标', 'btn');
    const captionActions = element('div', 'row wrap review-caption-actions', '');
    captionActions.append(styleField, reCaption);
    const captionEditor = element('div', 'stack small', '');
    captionEditor.append(captionField, captionActions);
    reCaption.onclick = () => run(app, () => recaptionItem(id, readCaptionStyle(reviewStyle)));
    reviewStyle.onchange = () => { captionStyle.value = reviewStyle.value; };
    const actions = element('div', 'row wrap', '');
    const accept = button('accept-review', '接收', 'btn plum');
    const reject = button('reject-review', '拒绝', 'btn');
    accept.onclick = () => review(id, 'accepted');
    reject.onclick = () => review(id, 'rejected');
    actions.append(accept, reject);
    const details = element('div', 'review-edit-fields', '');
    details.append(roleField, captionEditor);
    const detail = element('p', '', '');
    text.append(details, detail, actions);
    let lastImage: HTMLImageElement | null = null;
    let lastPNG: Blob | null = null;
    let referenceRole: Role | undefined;
    updatePreview = latest => {
      const item = latest.item;
      if (!item) return;
      cropEditor?.updateBox(item.provenance?.finalBox);
      title.textContent = item.label;
      size.textContent = `${item.width} × ${item.height} px`;
      if (lastPNG !== item.png) {
        clearURLs(urls);
        lastPNG = item.png;
        lastImage = blobImage(item.png, item.label, '', urls);
        imageArea.replaceChildren(lastImage);
      }
      if (lastImage) lastImage.alt = item.label;
      const role = app.state.roles.find(candidate => candidate.id === item.roleId);
      if (role !== referenceRole) {
        referenceRole = role;
        clearURLs(referenceURLs);
        const images = role?.references.map((blob, index) =>
          blobImage(blob, `${role.name} 参考图 ${index + 1}`, 'review-reference-thumb', referenceURLs)) ?? [];
        referenceStrip.replaceChildren(...images);
        references.hidden = images.length === 0;
      }
      const options: [string, string][] = app.state.roles.map(role => [`role:${role.id}`, role.name]);
      const key = roleKey(item);
      if (key !== 'uncertain' && !options.some(([value]) => value === key)) options.unshift([key, item.label]);
      selectOptions(roleSelect, [...options, ['uncertain', UNCERTAIN]]);
      roleSelect.value = key;
      if (caption.value !== item.caption) caption.value = item.caption;
      reviewStyle.value = captionStyle.value;
      detail.textContent = latest.detail;
      detail.className = latest.status === 'error' ? 'error-text' : 'muted';
      detail.hidden = !latest.detail;
      const locked = reviewLocked();
      roleSelect.disabled = caption.disabled = locked;
      reCaption.disabled = reviewStyle.disabled = locked;
      reCaption.textContent = recaptioningId === id ? '正在打标…' : '裁后重打标';
      accept.disabled = locked || latest.status === 'accepted';
      reject.disabled = locked || latest.status === 'rejected';
    };
    roleSelect.onchange = () => {
      if (reviewLocked()) return;
      const key = roleSelect.value;
      const uncertain = key === 'uncertain';
      const role = app.state.roles.find(candidate => `role:${candidate.id}` === key);
      if (!uncertain && !role) return;
      const previous = updateRow(id, (latest, item) => ({ ...latest, item: { ...item,
        roleId: role?.id ?? null, label: role?.name ?? UNCERTAIN, color: role?.color ?? '#737373', trigger: role?.trigger ?? '',
        provenance: { ...editedProvenance(item), uncertain } } }));
      if (previous) {
        remember([previous]);
        run(app, saveAndRender);
      }
    };
    caption.oninput = () => {
      if (reviewLocked()) return;
      const previous = updateRow(id, (latest, item) => item.caption === caption.value ? latest
        : { ...latest, item: { ...item, provenance: editedProvenance(item), caption: caption.value } });
      if (!previous) return;
      const newEdit = captionTimer === null;
      if (newEdit) remember([previous]);
      else if (captionTimer !== null) window.clearTimeout(captionTimer);
      captionTimer = window.setTimeout(flushCaptionSave, CAPTION_SAVE_DELAY);
      if (newEdit) renderSaveState();
    };
    updatePreview(row);
    placeholder.replaceChildren(pictures, text);
  }

  function scopedItems(scope: ExportScope, limit: number): GalleryItem[] {
    return datasetItems(accepted(scope === 'filtered' ? filtered() : rows), limit);
  }

  function updateExport(): void {
    const limit = minSide.valueAsNumber;
    const valid = Number.isInteger(limit) && limit >= 0 && limit <= 8192;
    const visible = valid ? scopedItems('filtered', limit).length : 0;
    const all = valid ? scopedItems('all', limit).length : 0;
    exportFiltered.textContent = `导出当前筛选 (${visible})`;
    exportAll.textContent = `导出全部已接收 (${all})`;
    exportFiltered.disabled = exporting || visible === 0;
    exportAll.disabled = exporting || all === 0;
    control('export-count').textContent = valid ? '' : '请输入 0–8192 的整数边长';
    control('export-count').hidden = valid;
  }

  function render(): void {
    const previousRole = roleFilter.value;
    const previousLabel = roleFilter.selectedOptions[0]?.text;
    const choices = new Map(app.state.roles.map(role => [`role:${role.id}`, role.name]));
    for (const row of rows) if (row.item) choices.set(roleKey(row.item), row.item.label);
    if (previousRole && previousLabel && !choices.has(previousRole)) choices.set(previousRole, previousLabel);
    selectOptions(roleFilter, [['', '全部角色'], ...choices]);
    const visible = filtered();
    const picked = visible.find(row => row.id === selected) ?? visible[0];
    if ((picked?.id ?? null) !== previewId) flushCaptionSave();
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
    const pending = visible.filter(isPendingCrop);
    acceptFiltered.disabled = rejectFiltered.disabled = reviewLocked() || !pending.length;
    acceptConfident.disabled = acceptFiltered.disabled || !pending.some(meetsConfidence);
    updateUndoButton();
    updateExport();
  }

  function flow(): void {
    const pipeline = control('pipeline-flow');
    pipeline.hidden = !funnel;
    if (!funnel) return;
    const stats = funnel;
    const metrics: [string, string, string][] = [
      ['采样', String(stats.plannedSamples), '采样帧数'],
      ['分镜 / 清晰度', `${stats.sceneSegments} / ${stats.sharpnessSelected}`, '分镜数 / 保留帧'],
      ['去重', String(stats.afterLocalFilter), `剔除 ${stats.dedupRemoved} 帧`],
      ['九宫格粗扫', String(stats.gridPassed), stats.gridUsed ? '通过帧数' : '已跳过'],
      ['精识别', `${stats.matchedFrames} / ${stats.matchedInstances}`, `命中帧 / 实例 · 请求 ${stats.visionRequests}`],
    ];
    pipeline.replaceChildren(...metrics.map(([label, count, detail]) => {
      const cell = element('div', 'pipeline-cell', '');
      cell.append(element('span', 'muted', label), element('strong', 'mono', count), element('span', 'muted', detail));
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
    control<HTMLInputElement>('extract-direct').disabled = sessionLocked();
    start.disabled = !source || sessionLocked() || (mode === 'roles' ? !roles.length : !desc.value.trim());
    cancel.hidden = controller === null;
    perScene.disabled = !adaptive.checked;
    control('mode-roles').setAttribute('aria-pressed', String(mode === 'roles'));
    control('mode-text').setAttribute('aria-pressed', String(mode === 'text'));
    const keys = app.state.shortcuts;
    control('review-key-hints').replaceChildren(...[keys.previousReview, keys.nextReview, keys.accept, keys.reject, keys.export]
      .map(code => element('kbd', '', keyLabel(code))), element('kbd', '', 'Ctrl+Z'));
    renderRestore();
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

  function readCaptionStyle(select: HTMLSelectElement): CaptionStyle {
    const value = select.value;
    if (value === 'natural' || value === 'tags') return value;
    throw new RangeError(`无法识别打标风格（${value}）`);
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
    if (!current || sessionLocked()) return;
    const interval = readNumber('sample-interval', 0.1, 120, false);
    const threshold = readNumber('scene-threshold', 0.01, 1, false);
    const maxPerScene = adaptive.checked ? readNumber('extract-per-scene', 1, 5, true) : null;
    const useDedup = dedup.checked;
    const direct = control<HTMLInputElement>('extract-direct').checked;
    const style = recaption.checked ? readCaptionStyle(captionStyle) : null;
    const padding = readNumber('extract-padding', 0, 50, true) / 100;
    const ratio = control<HTMLSelectElement>('extract-ratio').value as Ratio;
    const target = targetFor(app.state.roles);
    const useGrid = grid.checked;
    const protocol = app.state.protocol;
    const config = app.state.configs[protocol];
    if (!config.model.trim()) throw new Error('请先在设置中填写视觉模型 ID');
    controller = new AbortController();
    const { signal } = controller;
    const media = probeVideo();
    const decoder = createDecoder(media);
    rows = [];
    selected = null;
    const now = Date.now();
    const steps = Math.ceil(current.info.duration / interval);
    const stats: FilterFunnelStats = { plannedSamples: steps, sceneSegments: 0, sharpnessSelected: 0, dedupRemoved: 0,
      afterLocalFilter: 0, gridUsed: useGrid, gridPassed: 0, visionRequests: 0, matchedFrames: 0, matchedInstances: 0 };
    funnel = stats;
    session = { id: crypto.randomUUID(), sourceName: current.info.name, sourceWidth: current.info.width,
      sourceHeight: current.info.height, sourceDuration: current.info.duration, sourcePath: sourcePath(current),
      mode: target.mode, targetText: target.mode === 'text' ? target.description : target.roles.map(role => role.name).join('、'),
      createdAt: now, updatedAt: now, rows: [], funnel: stats };
    undoHistory = null;
    lastSave = null;
    let completed = 0;
    let failed = 0;
    let framesSinceCheckpoint = 0;
    function processedFrame(): Promise<void> | undefined {
      framesSinceCheckpoint++;
      if (framesSinceCheckpoint < CHECKPOINT_FRAMES) return;
      framesSinceCheckpoint = 0;
      flow();
      return saveAndRender();
    }
    progress.textContent = '正在读取源视频…';
    flow();
    render();
    renderSaveState();
    const release = current.playback instanceof File ? null : current.playback.retain();
    try {
      const nativePlayback = desktop && !(current.playback instanceof File) ? current.playback : null;
      let samples: FrameStats[] = [];
      if (nativePlayback) {
        const jobId = crypto.randomUUID();
        const abortSampling = (): void => run(app, () => cancelVideoJob(jobId));
        let sampling = true;
        signal.throwIfAborted();
        progress.textContent = `本地采样 0 / ${steps}`;
        signal.addEventListener('abort', abortSampling, { once: true });
        try {
          samples = await sampleVideoFrames(nativePlayback, interval, jobId, (done, total) => {
            if (sampling && !signal.aborted) progress.textContent = `本地采样 ${done} / ${total}`;
          });
        } finally {
          sampling = false;
          signal.removeEventListener('abort', abortSampling);
        }
        signal.throwIfAborted();
      }
      await decoder.open(current.playback, signal);
      if (!nativePlayback) {
        const seen = new Set<number>();
        for (let n = 0; n < steps; n++) {
          signal.throwIfAborted();
          const time = await decoder.seek(n * interval, signal);
          if (seen.has(time)) continue;
          seen.add(time);
          samples.push(measureFrame(media, time));
          if (n % 8 === 0) {
            progress.textContent = `本地采样 ${n + 1} / ${steps} · ${clock(time)}`;
          }
        }
      }
      const maxFrames = samples.length;
      const { selected: frames, stats: localStats } = maxPerScene === null
        ? selectFramesWithStats(samples, threshold, maxFrames, useDedup)
        : selectFramesAdaptive(samples, threshold, maxPerScene, maxFrames, useDedup);
      Object.assign(stats, localStats);
      flow();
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
            selectedTimes.push(...new Set(hits.map(index => group[index - 1]!.time)));
            stats.gridPassed = selectedTimes.length;
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof VisionHTTPError && (error.status === 401 || error.status === 403)) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            for (const frame of group) {
              rows.push(errorRow(frame.time, '拼图粗扫', detail));
              failed++;
              const checkpoint = processedFrame();
              if (checkpoint) await checkpoint;
            }
          }
          flow();
        }
      } else {
        selectedTimes.push(...frames.map(frame => frame.time));
        stats.gridPassed = selectedTimes.length;
        flow();
      }
      for (const [index, time] of selectedTimes.entries()) {
        signal.throwIfAborted();
        progress.textContent = `逐帧精裁 ${index + 1} / ${selectedTimes.length} · ${clock(time)}`;
        try {
          const locatedAt = await decoder.seek(time + 0.0002, signal);
          const image = previewFrame(media, config.uploadSide);
          stats.visionRequests++;
          const result = await client.locate(image);
          signal.throwIfAborted();
          if (result.matches.length) stats.matchedFrames++;
          stats.matchedInstances += result.matches.length;
          const candidates = result.matches.map(match => ({ match,
            rect: fitCrop(fromBox(match.bbox, current.info), current.info, ratio, match.role?.padding ?? padding),
          }));
          const crops = await galleryItemsFromFrame(media, current.playback, current.info, locatedAt, candidates, signal);
          const frameRows: CropRow[] = crops.map((item, cropIndex) => ({ id: item.id, time: locatedAt, status: 'pending', item,
            confidence: candidates[cropIndex]!.match.confidence, detail: result.summaryReason }));
          try {
            if (style !== null) for (const [cropIndex, row] of frameRows.entries()) {
              const { item } = row;
              progress.textContent = `裁后独立打标 · 帧 ${index + 1} / ${selectedTimes.length} · 实例 ${cropIndex + 1} / ${crops.length}`;
              try {
                const caption = await client.captionCrop(item.png, item.label, item.trigger, style, signal);
                signal.throwIfAborted();
                frameRows[cropIndex] = { ...row, item: { ...item, caption } };
              } catch (error) {
                signal.throwIfAborted();
                if (error instanceof VisionHTTPError && (error.status === 401 || error.status === 403)) throw error;
                const detail = error instanceof Error ? error.message : String(error);
                frameRows[cropIndex] = { ...row, status: 'error', item: { ...item, caption: '' },
                  detail: `裁后独立打标失败 · ${item.label} · ${clock(locatedAt)} · ${detail}` };
              }
            }
          } finally {
            // Preserve decoded crops even if captioning is interrupted mid-frame.
            rows.push(...frameRows);
          }
          if (!frameRows.length) rows.push({ id: crypto.randomUUID(), time: locatedAt, status: 'missed', item: null,
            confidence: null, detail: result.summaryReason || '模型未找到目标' });
          if (frameRows.some(row => row.status === 'error')) failed++;
          else completed++;
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof VisionHTTPError && (error.status === 401 || error.status === 403)) throw error;
          rows.push(errorRow(time, '逐帧精裁', error instanceof Error ? error.message : String(error)));
          failed++;
        }
        const checkpoint = processedFrame();
        if (checkpoint) await checkpoint;
      }
      progress.textContent = `完成 · 成功 ${completed} 帧 · 失败 ${failed} 帧 · ${rows.filter(row => row.item).length} 张候选`;
      if (direct) {
        const pending = rows.filter(isPendingCrop);
        if (pending.length) {
          await app.saveGallery(pending.map(row => row.item), 'gallery');
          for (const row of pending) row.status = 'accepted';
          progress.textContent += ` · 已存入图库 ${pending.length} 张`;
        }
      }
      app.notice(progress.textContent, failed ? 'info' : 'ok');
    } catch (error) {
      if (signal.aborted) progress.textContent = `已取消 · 成功 ${completed} 帧 · 失败 ${failed} 帧`;
      else if (error instanceof VisionHTTPError && (error.status === 401 || error.status === 403)) {
        const count = rows.filter(hasCrop).length;
        progress.textContent = `视觉 API 鉴权失败，已停止提取 · 保留 ${count} 张候选。请检查设置中的 API Key 和模型访问权限。${error.message}`;
      } else progress.textContent = `提取中断：${error instanceof Error ? error.message : String(error)}`;
      if (!signal.aborted) app.notice(progress.textContent, 'error');
    } finally {
      decoder.close();
      media.remove();
      if (release) run(app, release);
      controller = null;
      previewId = undefined;
      flow();
      await saveAndRender();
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

  async function send(kind: ExportKind, scope: ExportScope): Promise<void> {
    if (exporting) return;
    const items = scopedItems(scope, readNumber('export-min-side', 0, 8192, true));
    if (!items.length) throw new Error('没有符合条件的已接收裁剪');
    exporting = true;
    updateExport();
    try {
      const pendingSave = captionTimer === null ? lastSave : persistReview();
      if (pendingSave) await pendingSave;
      if (kind === 'gallery') await app.saveGallery(items, 'gallery');
      else if (kind === 'zip') return await exportZipSelection(app, items);
      else await exportFolder(await app.output('dataset'), items, app.project);
      app.notice(`已${kind === 'gallery' ? '存入图库' : '导出'} ${items.length} 张裁剪`, 'ok');
    } finally {
      exporting = false;
      updateExport();
    }
  }

  function restoreSession(): void {
    if (sessionLocked()) return;
    const record = savedSessions.find(item => item.id === restoreChoice.value);
    if (!record || session?.id === record.id) return;
    session = record;
    undoHistory = null;
    lastSave = null;
    rows = record.rows;
    funnel = record.funnel;
    selected = null;
    previewId = undefined;
    statusFilter.value = roleFilter.value = '';
    confidenceFilter.value = sizeFilter.value = '0';
    progress.textContent = `已恢复「${record.sourceName}」的审核记录`;
    flow();
    render();
    renderSaveState();
  }

  async function deleteSession(): Promise<void> {
    if (sessionLocked()) return;
    const record = savedSessions.find(item => item.id === restoreChoice.value);
    if (!record || !await confirmAction(`删除「${record.sourceName}」的审核记录及其中的编辑？`)) return;
    deletingSession = true;
    refresh();
    render();
    try {
      await app.storage.deleteReviewSession(record.id);
      savedSessions = savedSessions.filter(item => item.id !== record.id);
      if (session?.id === record.id) {
        session = null;
        undoHistory = null;
        lastSave = null;
        rows = [];
        funnel = null;
        selected = null;
        progress.textContent = '等待开始';
        flow();
      }
      app.notice('已删除审核记录', 'ok');
    } finally {
      deletingSession = false;
      updateRestoreChoices(null);
      render();
      renderSaveState();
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
  adaptive.onchange = refresh;
  captionStyle.onchange = () => {
    const reviewStyle = root.querySelector<HTMLSelectElement>('#review-caption-style');
    if (reviewStyle) reviewStyle.value = captionStyle.value;
  };
  minSide.oninput = updateExport;
  exportFiltered.onclick = () => run(app, () => send(exportKind.value as ExportKind, 'filtered'));
  exportAll.onclick = () => run(app, () => send(exportKind.value as ExportKind, 'all'));
  acceptFiltered.onclick = () => reviewBatch('accepted', filtered().filter(isPendingCrop));
  rejectFiltered.onclick = () => reviewBatch('rejected', filtered().filter(isPendingCrop));
  acceptConfident.onclick = () => reviewBatch('accepted', filtered().filter(isPendingCrop).filter(meetsConfidence));
  undo.onclick = undoReview;
  restoreChoice.onchange = renderRestore;
  restore.onclick = restoreSession;
  removeSession.onclick = () => run(app, deleteSession);
  retrySave.onclick = () => run(app, persistReview);

  // The router keeps this page mounted and toggles its hidden attribute.
  new MutationObserver(() => { if (root.hidden) flushCaptionSave(); }).observe(root, { attributeFilter: ['hidden'] });
  function flushOnPageExit(): void {
    if (controller && session && session.rows.length !== rows.length) run(app, persistReview);
    else flushCaptionSave();
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushOnPageExit(); });
  window.addEventListener('beforeunload', flushOnPageExit);
  window.addEventListener('pagehide', flushOnPageExit);

  window.addEventListener('keydown', event => {
    if (root.hidden || event.defaultPrevented || event.isComposing || event.repeat || !event.ctrlKey
      || event.metaKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'z'
      || isReviewInput(event.target) || isReviewInput(document.activeElement) || document.querySelector('dialog[open]')
      || undo.disabled) return;
    event.preventDefault();
    undoReview();
  });

  function shortcut(action: Action): boolean {
    if (root.hidden || isReviewInput(document.activeElement)) return false;
    if (action === 'previousReview' || action === 'nextReview') changeReview(action === 'previousReview' ? -1 : 1);
    else if (action === 'export') { if (!exportFiltered.disabled) run(app, () => send('zip', 'filtered')); }
    else if (action === 'accept' || action === 'reject') {
      const row = rows.find(item => item.id === selected);
      if (row?.item) review(row.id, action === 'accept' ? 'accepted' : 'rejected');
    } else return false;
    return true;
  }

  flow();
  render();
  refresh();
  run(app, async () => {
    savedSessions = await app.storage.getReviewSessions();
    updateRestoreChoices(null);
  });
  return { busy: () => exporting || sessionLocked(), refresh: () => { render(); refresh(); }, shortcut, setSource: (video: SelectedVideo | null) => {
    if (source === video) return;
    source = video;
    previewId = undefined;
    render();
    refresh();
  } };
}
