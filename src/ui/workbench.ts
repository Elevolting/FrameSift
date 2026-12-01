import { icon } from '../brand/logo';
import { createVisionClient } from '../core/ai-client';
import { clamp, dragRect, fitCrop, fromBox, fullFrame, RATIOS } from '../core/crop-math';
import { savePNG } from '../core/exporter';
import type { Action, Match, Point, Ratio, Rect, Source } from '../core/types';
import { createDecoder, previewFrame, sourceId } from '../core/video';
import type { App } from './common';
import { button, clock, element, galleryItem, keyLabel, query, rolePill, run, sectionHeading } from './common';

export function workbench(root: HTMLElement, app: App, onSource: (file: File, source: Source) => void) {
  root.innerHTML = `
    ${sectionHeading('手动取图', '逐帧查看本地视频，裁剪源画面并保存为 PNG。')}
    <div class="bench-grid" id="bench-grid">
      <section class="panel player" aria-label="视频工作台">
        <header class="panel-head player-heading">
          <div class="file-title">${icon('video')}<span id="video-name">未载入视频</span></div>
          <div class="row"><span class="muted mono" id="video-dimensions">—</span>
          <button class="btn" type="button" id="open-video">${icon('upload')}打开视频</button></div>
        </header>
        <div class="player-stage" id="player-stage">
          <div class="player-empty" id="player-empty"><div class="empty-icon">${icon('video')}</div><h2>选择本地视频</h2>
            <p>将视频拖到这里，或点击上方的打开按钮。</p></div>
          <div class="source-frame" id="source-frame" hidden>
            <video id="source-video" preload="auto" playsinline></video>
            <div id="crop-surface" class="crop-surface" aria-label="视频裁剪区域"></div>
          </div>
          <div id="player-hud" class="player-hud" hidden></div>
        </div>
        <div class="transport">
          <input type="range" id="video-seek" aria-label="视频进度" min="0" max="1" step="any" value="0" disabled>
          <div class="transport-row">
            <div class="row">
              <button type="button" class="btn icon-button" id="frame-previous" aria-label="上一帧">${icon('previous')}</button>
              <button type="button" class="btn icon-button play" id="frame-play" aria-label="播放 / 暂停">${icon('play')}</button>
              <button type="button" class="btn icon-button" id="frame-next" aria-label="下一帧">${icon('next')}</button>
              <output class="time mono" id="video-time">00:00.000</output><span class="subtle mono" id="video-total">/ 00:00.000</span>
            </div>
            <button type="button" class="btn icon-button" id="drawer-toggle" aria-label="切换裁剪抽屉" aria-expanded="true">${icon('panel')}</button>
          </div>
        </div>
        <footer class="player-footer" id="player-keys"></footer>
      </section>
      <aside class="panel bench-aside" id="crop-drawer">
        <header class="panel-head"><h2>裁剪与定位</h2>${icon('crop')}</header>
        <div class="panel-body stack">
          <div class="stack small"><h3>裁剪比例</h3><div class="ratio-grid" id="ratio-presets"></div></div>
          <label class="stack small" for="crop-padding"><span class="row spaced"><strong>外扩留白</strong><output id="padding-value" class="mono">0%</output></span>
            <input type="range" id="crop-padding" min="0" max="50" step="1" value="0"></label>
          <div class="metric-pair"><div><span>坐标 X / Y</span><strong id="crop-origin">—</strong></div>
            <div><span>输出宽 × 高</span><strong id="crop-dimensions">—</strong></div></div>
          <button type="button" class="btn wide" id="clear-crop">清除选框</button>
          <div class="section-divider"></div>
          <div class="stack small">
            <div class="row spaced"><h3>AI 定位</h3><span id="enabled-role-count" class="muted"></span></div>
            <p id="locate-status" class="muted">使用启用角色在当前帧查找边界框。</p>
            <div class="match-list" id="frame-matches"></div>
            <div class="row">
              <button type="button" class="btn plum flex" id="locate-frame">${icon('sparkle')}AI 定位</button>
              <button type="button" class="btn" id="cancel-location" hidden>取消</button>
              <button type="button" class="btn flex" id="save-matches">保存全部命中</button>
            </div>
          </div>
        </div>
        <footer class="panel-foot"><button type="button" class="btn ink wide" id="save-frame">${icon('save')}保存当前帧</button></footer>
      </aside>
    </div>
    <input type="file" id="video-input" accept="video/*,.mkv,.mov,.webm,.m4v" hidden>`;
  const heading = query(root, '.page-heading');
  const choose = query<HTMLButtonElement>(root, '#open-video');
  const input = query<HTMLInputElement>(root, '#video-input');
  const video = query<HTMLVideoElement>(root, '#source-video');
  const frame = query(root, '#source-frame');
  const stage = query(root, '#player-stage');
  const surface = query(root, '#crop-surface');
  const empty = query(root, '#player-empty');
  const hud = query(root, '#player-hud');
  const slider = query<HTMLInputElement>(root, '#video-seek');
  const pad = query<HTMLInputElement>(root, '#crop-padding');
  const ratioButtons = query(root, '#ratio-presets');
  const play = query<HTMLButtonElement>(root, '#frame-play');
  const previous = query<HTMLButtonElement>(root, '#frame-previous');
  const next = query<HTMLButtonElement>(root, '#frame-next');
  const save = query<HTMLButtonElement>(root, '#save-frame');
  const clear = query<HTMLButtonElement>(root, '#clear-crop');
  const locate = query<HTMLButtonElement>(root, '#locate-frame');
  const cancel = query<HTMLButtonElement>(root, '#cancel-location');
  const saveMatches = query<HTMLButtonElement>(root, '#save-matches');
  const list = query(root, '#frame-matches');
  const status = query(root, '#locate-status');
  const drawer = query(root, '#crop-drawer');
  const toggle = query<HTMLButtonElement>(root, '#drawer-toggle');
  const decoder = createDecoder(video);
  let source: Source | null = null;
  let ratio: Ratio = 'free';
  let manual: Rect | null = null;
  let matches: Match[] = [];
  let active = -1;
  let dragStart: Point | null = null;
  let seeking = false;
  let writing = false;
  let scan: AbortController | null = null;
  let pendingSource: { source: Source; time: number } | null = null;

  const openHint = element('span', 'file-mode', '本地视频');
  openHint.innerHTML = `${icon('folder')}本地视频`;
  heading.append(openHint);

  function selection(): Rect | null {
    if (!source) return null;
    const match = matches[active];
    const rect = match ? fromBox(match.bbox, source) : manual;
    return rect ? fitCrop(rect, source, ratio, pad.valueAsNumber / 100) : null;
  }

  function boxView(rect: Rect, match: Match | undefined, selected: boolean, index: number, videoSize: Source): HTMLElement {
    const box = element('div', 'crop-box', '');
    box.dataset.active = String(selected);
    box.dataset.index = String(index);
    box.style.left = rect.x / videoSize.width * 100 + '%';
    box.style.top = rect.y / videoSize.height * 100 + '%';
    box.style.width = rect.width / videoSize.width * 100 + '%';
    box.style.height = rect.height / videoSize.height * 100 + '%';
    if (match) {
      box.style.setProperty('--role-color', match.role?.color ?? '#8842fd');
      const label = element('span', 'crop-label', match.label);
      box.append(label);
    }
    return box;
  }

  function refresh(): void {
    const loaded = source !== null;
    for (const control of [previous, play, next, slider, save]) control.disabled = !loaded || seeking || writing || scan !== null;
    clear.disabled = !selection() || seeking || writing || scan !== null;
    locate.disabled = !loaded || seeking || writing || scan !== null || !app.state.roles.some(role => role.enabled);
    saveMatches.disabled = !loaded || !matches.length || seeking || writing || scan !== null;
    cancel.hidden = scan === null;
    choose.disabled = seeking || scan !== null || writing;
    query(root, '#enabled-role-count').textContent = `${app.state.roles.filter(role => role.enabled).length} 个启用`;
    query(root, '#padding-value').textContent = pad.value + '%';
    const crop = selection();
    query(root, '#crop-origin').textContent = crop ? `${crop.x} / ${crop.y}` : '—';
    query(root, '#crop-dimensions').textContent = crop ? `${crop.width} × ${crop.height}` : source ? `${source.width} × ${source.height}` : '—';
    save.innerHTML = icon('save') + (crop ? '保存当前裁剪' : '保存当前帧');
    for (const item of ratioButtons.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item.dataset.ratio === ratio));

    surface.replaceChildren();
    list.replaceChildren();
    hud.hidden = !crop;
    if (crop) hud.textContent = `${crop.width} × ${crop.height} px`;
    if (source && !video.paused) hud.hidden = true;
    if (source && video.paused) {
      const size = source;
      for (const [i, match] of matches.entries()) {
        const box = fitCrop(fromBox(match.bbox, size), size, ratio, pad.valueAsNumber / 100);
        surface.append(boxView(box, match, i === active, i, size));
        const card = button(`match-${i}`, '', 'match-row');
        card.setAttribute('aria-pressed', String(i === active));
        card.append(rolePill(match.label, match.role?.color ?? '#8842fd'),
          element('span', 'mono muted', match.confidence === null ? '—' : Math.round(match.confidence * 100) + '%'));
        card.onclick = () => { active = i; refresh(); query<HTMLButtonElement>(list, '#match-' + i).focus(); };
        list.append(card);
      }
      if (!matches.length && crop) surface.append(boxView(crop, undefined, true, -1, size));
    }
  }

  function timing(): void {
    if (!source) return;
    const time = decoder.time();
    query(root, '#video-time').textContent = clock(time);
    query(root, '#video-time').dataset.time = String(time);
    const percent = video.currentTime / source.duration * 100;
    slider.style.setProperty('--range-progress', percent + '%');
    if (document.activeElement !== slider || !seeking) slider.value = String(video.currentTime);
  }

  function clearSelection(): void {
    manual = null;
    matches = [];
    active = -1;
    status.textContent = '使用启用角色在当前帧查找边界框。';
  }

  async function load(file: File, time: number | null): Promise<void> {
    if (seeking || scan || writing) throw new Error('请等待当前帧操作结束');
    seeking = true;
    clearSelection();
    source = null;
    query(root, '#video-name').textContent = '正在读取视频…';
    query(root, '#video-dimensions').textContent = '—';
    refresh();
    frame.hidden = false;
    empty.hidden = true;
    try {
      source = await decoder.open(file, new AbortController().signal);
      frame.style.setProperty('--aspect', String(source.width / source.height));
      query(root, '#video-name').textContent = source.name;
      query(root, '#video-dimensions').textContent = `${source.width} × ${source.height}`;
      query(root, '#video-total').textContent = '/ ' + clock(source.duration);
      slider.max = String(source.duration);
      if (time !== null) await decoder.seek(time + 0.0002, new AbortController().signal);
      onSource(file, source);
      timing();
    } catch (error) {
      source = null;
      decoder.close();
      frame.hidden = true;
      empty.hidden = false;
      query(root, '#video-name').textContent = '未载入视频';
      query(root, '#video-time').textContent = clock(0);
      query(root, '#video-total').textContent = '/ ' + clock(0);
      throw error;
    } finally {
      seeking = false;
      refresh();
    }
  }

  async function move(time: number | null, direction: -1 | 1): Promise<void> {
    if (!source || seeking || scan || writing) return;
    seeking = true;
    clearSelection();
    refresh();
    try {
      const signal = new AbortController().signal;
      if (time === null) await decoder.step(direction, signal);
      else await decoder.seek(time, signal);
      timing();
    } finally {
      seeking = false;
      refresh();
    }
  }

  async function togglePlay(): Promise<void> {
    if (!source || seeking || writing || scan) return;
    if (video.paused) { clearSelection(); await video.play(); }
    else video.pause();
    refresh();
  }

  async function locateFrame(): Promise<void> {
    const roles = app.state.roles.filter(role => role.enabled);
    const current = source;
    if (!current || !roles.length || seeking || scan || writing) return;
    video.pause();
    const controller = new AbortController();
    scan = controller;
    const protocol = app.state.protocol;
    const config = app.state.configs[protocol];
    const image = previewFrame(video, config.uploadSide);
    clearSelection();
    status.textContent = '正在定位当前帧…';
    refresh();
    try {
      const client = await createVisionClient({ protocol, config, signal: controller.signal }, { mode: 'roles', roles });
      const result = await client.locate(image);
      controller.signal.throwIfAborted();
      matches = result.matches;
      active = matches.length ? 0 : -1;
      status.textContent = matches.length ? `找到 ${matches.length} 个命中，点击结果切换裁剪框。` : result.summaryReason || '当前帧未命中启用角色。';
    } catch (error) {
      status.textContent = controller.signal.aborted ? '定位已取消。' : '定位失败，请查看错误详情。';
      if (!controller.signal.aborted) throw error;
    } finally {
      scan = null;
      refresh();
    }
  }

  async function saveItems(picked: readonly Match[], crop: Rect | null): Promise<void> {
    const current = source;
    if (!current || writing || seeking || scan) return;
    video.pause();
    writing = true;
    refresh();
    try {
      const time = decoder.time();
      const items = picked.length
        ? await Promise.all(picked.map(match => galleryItem(video, current, time,
          fitCrop(fromBox(match.bbox, current), current, ratio, pad.valueAsNumber / 100), match.role, match.label, match.caption)))
        : [await galleryItem(video, current, time, crop ?? fullFrame(current), null, '手动裁剪', '')];
      await app.saveGallery(items);
      if (items.length === 1) savePNG(items[0]!);
      app.notice(`已保存 ${items.length} 张 PNG 到图库${items.length > 1 ? '，可在图库批量导出' : ''}`, 'ok');
    } finally {
      writing = false;
      refresh();
    }
  }

  function pointer(event: PointerEvent, size: Source): Point {
    const rect = surface.getBoundingClientRect();
    return { x: clamp(Math.round((event.clientX - rect.left) * size.width / rect.width), 0, size.width),
      y: clamp(Math.round((event.clientY - rect.top) * size.height / rect.height), 0, size.height) };
  }

  surface.onpointerdown = event => {
    if (!source || seeking || scan || writing || !video.paused || event.button !== 0) return;
    const index = (event.target as HTMLElement).closest<HTMLElement>('.crop-box')?.dataset.index;
    if (index && Number(index) >= 0) { active = Number(index); refresh(); return; }
    dragStart = pointer(event, source);
    surface.setPointerCapture(event.pointerId);
  };
  surface.onpointermove = event => {
    if (!source || !dragStart) return;
    const rect = dragRect(dragStart, pointer(event, source));
    if (rect.width < 2 || rect.height < 2) return;
    clearSelection();
    manual = rect;
    refresh();
  };
  surface.onpointerup = () => { dragStart = null; };
  surface.onpointercancel = () => { dragStart = null; };

  for (const value of Object.keys(RATIOS) as Ratio[]) {
    const chip = button('ratio-' + value.replace(':', '-'), value === 'free' ? '自由' : value, 'ratio');
    chip.dataset.ratio = value;
    chip.onclick = () => { ratio = value; refresh(); };
    ratioButtons.append(chip);
  }

  function chooseSource(request: { source: Source; time: number } | null): void {
    pendingSource = request;
    input.value = '';
    input.click();
  }

  choose.onclick = () => chooseSource(null);
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    const request = pendingSource;
    pendingSource = null;
    if (request && request.source.id !== sourceId(file)) {
      app.notice(`请选择原文件 ${request.source.name}，所选文件的名称、大小或修改时间不一致`, 'error');
      return;
    }
    run(app, () => load(file, request?.time ?? null));
  };
  stage.ondragover = event => { event.preventDefault(); stage.dataset.dragging = 'true'; };
  stage.ondragleave = event => { if (!stage.contains(event.relatedTarget as Node | null)) delete stage.dataset.dragging; };
  stage.ondrop = event => {
    event.preventDefault();
    delete stage.dataset.dragging;
    const file = event.dataTransfer?.files[0];
    if (file) run(app, () => load(file, null));
  };
  slider.onchange = () => run(app, () => move(slider.valueAsNumber, 1));
  slider.oninput = () => {
    query(root, '#video-time').textContent = clock(slider.valueAsNumber);
    slider.style.setProperty('--range-progress', slider.valueAsNumber / Number(slider.max) * 100 + '%');
  };
  pad.oninput = refresh;
  clear.onclick = () => { clearSelection(); refresh(); };
  play.onclick = () => run(app, togglePlay);
  next.onclick = () => run(app, () => move(null, 1));
  previous.onclick = () => run(app, () => move(null, -1));
  save.onclick = () => run(app, () => saveItems(matches[active] ? [matches[active]!] : [], selection()));
  saveMatches.onclick = () => run(app, () => saveItems(matches, null));
  locate.onclick = () => run(app, locateFrame);
  cancel.onclick = () => scan?.abort();
  video.ontimeupdate = timing;
  video.onseeked = timing;
  video.onplay = () => { play.innerHTML = icon('pause'); refresh(); };
  video.onpause = () => { play.innerHTML = icon('play'); refresh(); };
  toggle.onclick = () => {
    drawer.hidden = !drawer.hidden;
    query(root, '#bench-grid').classList.toggle('drawer-closed', drawer.hidden);
    toggle.setAttribute('aria-expanded', String(!drawer.hidden));
  };

  function view(): void {
    const keys = app.state.shortcuts;
    const footer = query(root, '#player-keys');
    const pairs = [[keyLabel(keys.play), '播放 / 暂停'], [keyLabel(keys.previousFrame) + ' / ' + keyLabel(keys.nextFrame), '逐帧'], [keyLabel(keys.save), '保存']];
    footer.replaceChildren(...pairs.map(([key, label]) => {
      const item = element('span', 'key-hint', '');
      item.append(element('kbd', '', key!), element('span', '', label!));
      return item;
    }));
    refresh();
  }

  function shortcut(action: Action): boolean {
    if (!source || seeking || scan || writing) return false;
    if (action === 'play') play.click();
    else if (action === 'previousFrame') previous.click();
    else if (action === 'nextFrame') next.click();
    else if (action === 'save') save.click();
    else return false;
    return true;
  }

  view();
  return { load, shortcut, refresh: view, chooseSource, pause: () => video.pause(), activeSource: () => source };
}
