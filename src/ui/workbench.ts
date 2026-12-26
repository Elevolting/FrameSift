import { timelinePreview } from './timeline-preview';
import { adjust, handles } from '../core/manual-crop';
import type { Gesture } from '../core/manual-crop';
import { icon } from '../brand/logo';
import { createVisionClient } from '../core/ai-client';
import { clamp, fitCrop, fromBox, fullFrame, RATIOS } from '../core/crop-math';
import { exportFolder, savePNG } from '../core/exporter';
import { cancelVideoJob, chooseDesktopVideo, desktop, prepareDesktopVideo, watchDesktopDrop } from '../core/runtime';
import type { Playback, VideoInput } from '../core/runtime';
import type { Action, Match, Point, Ratio, Rect, Source } from '../core/types';
import { createDecoder, previewFrame, sourceId } from '../core/video';
import type { App } from './common';
import { button, clock, element, galleryItem, keyLabel, query, rolePill, run, sectionHeading } from './common';

export interface SelectedVideo {
  input: VideoInput;
  playback: Playback;
  info: Source;
}

const STRATEGY_LABEL: Readonly<Record<Exclude<Playback, File>['strategy'], string>> = {
  direct: '原生直通', remux: '无损换壳', transcode: '兼容预览 · 原片裁剪',
};
const STRATEGY_PROGRESS: typeof STRATEGY_LABEL = {
  direct: '打开原片', remux: '无损换壳', transcode: '转码预览',
};

export function workbench(root: HTMLElement, app: App, onSource: (selected: SelectedVideo | null) => void) {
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
          <div class="prepare-status" id="prepare-status" hidden>
            <div class="stack small">
              <p class="mono" id="prepare-stage" role="status"></p>
              <progress id="prepare-progress" max="100" aria-label="视频加载进度"></progress>
            </div>
            <button class="btn" type="button" id="cancel-prepare">取消加载</button>
          </div>
          <div class="source-frame" id="source-frame" hidden>
            <video muted id="source-video" preload="auto" playsinline></video>
            <div id="crop-surface" class="crop-surface" aria-label="视频裁剪区域"></div>
          </div>
          <div id="player-hud" class="player-hud" hidden></div>
        </div>
        <div class="transport">
          <div class="timeline">
            <input type="range" id="video-seek" aria-label="视频进度" min="0" max="1" step="any" value="0" disabled>
            <div id="timeline-preview" aria-hidden="true" hidden>
              <video muted playsinline disablepictureinpicture preload="metadata"></video>
              <span class="mono"></span>
            </div>
          </div>
          <div class="transport-row wrap">
            <div class="row">
              <button type="button" class="btn icon-button" id="frame-previous" aria-label="上一帧">${icon('previous')}</button>
              <button type="button" class="btn icon-button play" id="frame-play" aria-label="播放 / 暂停">${icon('play')}</button>
              <button type="button" class="btn icon-button" id="frame-next" aria-label="下一帧">${icon('next')}</button>
              <output class="time mono" id="video-time">00:00.000</output><span class="subtle mono" id="video-total">/ 00:00.000</span>
            </div>
            <div class="row">
              <button type="button" class="btn plum" id="live-shot" title="按当前选框截图到图库，播放不中断">截图到图库</button>
              <button type="button" class="btn icon-button" id="drawer-toggle" aria-label="切换裁剪抽屉" aria-expanded="true">${icon('panel')}</button>
            </div>
          </div>
          <div class="row wrap player-options">
            <button type="button" class="btn" id="toggle-audio" aria-pressed="false">开启声音</button>
            <input type="range" id="player-volume" aria-label="音量" min="0" max="100" value="60">
            <select id="playback-rate" aria-label="播放倍速">
              <option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="0.75">0.75×</option>
              <option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option>
            </select>
            <label class="row grow" title="拖动进度条时每秒最多请求的帧数，实际刷新率取决于解码速度">
              拖动预览<input id="scrub-rate" type="range" min="1" max="30" value="15">
              <output class="mono" id="scrub-label">15 FPS</output>
            </label>
          </div>
          <output id="shot-feedback" class="mono muted" aria-live="polite" hidden></output>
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
          <label class="row"><input id="keep-crop" type="checkbox" checked>切帧保留手动框</label>
          <label class="row"><input id="lock-crop" type="checkbox">锁定位置和尺寸</label>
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
  const videoName = query(root, '#video-name');
  const dimensions = query(root, '#video-dimensions');
  const prepareStatus = query(root, '#prepare-status');
  const prepareStage = query(root, '#prepare-stage');
  const prepareProgress = query<HTMLProgressElement>(root, '#prepare-progress');
  const cancelPrepare = query<HTMLButtonElement>(root, '#cancel-prepare');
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
  const dismissPreview = timelinePreview(query(root, '#timeline-preview'), slider, video);
  const shot = query<HTMLButtonElement>(root, '#live-shot');
  const feedback = query(root, '#shot-feedback');
  const audio = query<HTMLButtonElement>(root, '#toggle-audio');
  const volume = query<HTMLInputElement>(root, '#player-volume');
  const rate = query<HTMLSelectElement>(root, '#playback-rate');
  const fps = query<HTMLInputElement>(root, '#scrub-rate');
  let scrubbing = false;
  let resume = false;
  let settling = false;
  let requested: number | null = null;
  let running = false;
  let wake: (() => void) | null = null;
  let shots = 0;
  let saves = Promise.resolve();
  video.muted = true;
  video.volume = volume.valueAsNumber / 100;
  function sound(): void {
    const silent = playback && !(playback instanceof File) && !playback.hasAudio;
    volume.disabled = audio.disabled = !source || !!silent;
    audio.textContent = silent ? '无音轨' : video.muted ? '开启声音' : '静音';
    audio.setAttribute('aria-pressed', String(!video.muted));
    volume.style.setProperty('--range-progress', volume.value + '%');
  }
  audio.onclick = () => {
    if (video.muted && !video.volume) {
      volume.value = '60';
      video.volume = 0.6;
    }
    video.muted = !video.muted;
    sound();
  };
  volume.oninput = () => {
    video.volume = volume.valueAsNumber / 100;
    video.muted = !video.volume;
    sound();
  };
  rate.onchange = () => { video.playbackRate = Number(rate.value); rate.blur(); };
  fps.oninput = () => {
    query(root, '#scrub-label').textContent = fps.value + ' FPS';
    fps.style.setProperty('--range-progress', (fps.valueAsNumber - 1) / 29 * 100 + '%');
  };
  fps.dispatchEvent(new Event('input'));
  for (const range of [slider, fps, volume]) range.addEventListener('pointerup', () => range.blur());
  let source: Source | null = null;
  let playback: Playback | null = null;
  let ratio: Ratio = 'free';
  let manual: Rect | null = null;
  let matches: Match[] = [];
  let active = -1;
  let gesture: Gesture | null = null;
  const keep = query<HTMLInputElement>(root, '#keep-crop');
  const lock = query<HTMLInputElement>(root, '#lock-crop');
  lock.onchange = refresh;
  let seeking = false;
  let writing = false;
  let scan: AbortController | null = null;
  let prepareJobId: string | null = null;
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
    if (!match && index === -1 && !lock.checked) {
      for (const side of handles) {
        const handle = element('span', 'crop-handle', '');
        handle.dataset.side = side;
        handle.id = 'resize-' + side;
        handle.style.left = side.includes('w') ? '0' : side.includes('e') ? '100%' : '50%';
        handle.style.top = side.includes('n') ? '0' : side.includes('s') ? '100%' : '50%';
        handle.style.cursor = side + '-resize';
        box.append(handle);
      }
    }
    return box;
  }

  function refresh(): void {
    const loaded = source !== null;
    for (const control of [previous, play, next, save]) control.disabled = !loaded || seeking || writing || scan !== null;
    slider.disabled = !loaded || (seeking && !scrubbing) || writing || !!scan;
    shot.disabled = !loaded || seeking || writing || !!scan;
    sound();
    lock.disabled = !manual;
    if (!manual) lock.checked = false;
    keep.disabled = lock.checked;
    surface.classList.toggle('locked', lock.checked);
    pad.disabled = lock.checked;
    for (const chip of ratioButtons.querySelectorAll('button')) chip.disabled = lock.checked;
    clear.disabled = !selection() || seeking || writing || scan !== null;
    locate.disabled = lock.checked || !loaded || seeking || writing || scan !== null || !app.state.roles.some(role => role.enabled);
    saveMatches.disabled = !loaded || !matches.length || seeking || writing || scan !== null;
    cancel.hidden = scan === null;
    prepareStatus.hidden = prepareJobId === null || seeking;
    choose.disabled = seeking || scan !== null || writing;
    if (shots) choose.disabled = true;
    if (desktop) choose.innerHTML = icon('upload') + (loaded ? '更换文件' : '打开视频');
    query(root, '#enabled-role-count').textContent = `${app.state.roles.filter(role => role.enabled).length} 个启用`;
    query(root, '#padding-value').textContent = pad.value + '%';
    const crop = selection();
    query(root, '#crop-origin').textContent = crop ? `${crop.x} / ${crop.y}` : '—';
    query(root, '#crop-dimensions').textContent = crop ? `${crop.width} × ${crop.height}` : source ? `${source.width} × ${source.height}` : '—';
    save.innerHTML = icon('save') + (!video.paused ? '截图到图库 · 继续播放' : crop ? '保存当前裁剪' : '保存当前帧');
    for (const item of ratioButtons.querySelectorAll('button')) item.setAttribute('aria-pressed', String(item.dataset.ratio === ratio));

    surface.replaceChildren();
    list.replaceChildren();
    hud.hidden = !crop;
    if (crop) hud.textContent = `${crop.width} × ${crop.height} px`;
    if (source && !video.paused) {
      hud.hidden = true;
      if (crop) {
        const outline = boxView(crop, undefined, false, -2, source);
        outline.classList.add('live-crop');
        surface.append(outline);
      }
    }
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
      if (!matches.length && manual && crop) {
        if (pad.valueAsNumber) surface.append(boxView(crop, undefined, false, -2, size));
        surface.append(boxView(manual, undefined, true, -1, size));
      }
    }
  }

  function timing(): void {
    if (!source) return;
    if (scrubbing) return;
    const time = decoder.time();
    query(root, '#video-time').textContent = clock(time);
    query(root, '#video-time').dataset.time = String(time);
    const percent = video.currentTime / source.duration * 100;
    slider.style.setProperty('--range-progress', percent + '%');
    if (document.activeElement !== slider || !seeking) slider.value = String(video.currentTime);
  }

  function frameChanged(): void {
    gesture = null;
    if (!manual || !(keep.checked || lock.checked)) clearSelection();
  }

  function clearSelection(): void {
    gesture = null;
    manual = null;
    matches = [];
    active = -1;
    status.textContent = '使用启用角色在当前帧查找边界框。';
  }

  async function release(prior: Playback | null): Promise<void> {
    if (!prior || prior instanceof File) return;
    try {
      await prior.release();
    } catch (error) {
      app.notice(String(error), 'error');
    }
  }

  function renderPrepare(stage: string, percent: number | null): void {
    if (percent === null) prepareProgress.removeAttribute('value');
    else prepareProgress.value = percent;
    prepareStage.textContent = percent === null ? `${stage}…` : `${stage} ${percent}%`;
  }

  function resetPlayer(): void {
    frame.hidden = true;
    empty.hidden = false;
    videoName.textContent = '未载入视频';
    dimensions.textContent = '—';
    const elapsed = query(root, '#video-time');
    elapsed.textContent = clock(0);
    delete elapsed.dataset.time;
    query(root, '#video-total').textContent = '/ ' + clock(0);
    slider.max = '1';
    slider.value = '0';
    slider.style.removeProperty('--range-progress');
  }

  async function load(input: VideoInput, time: number | null): Promise<void> {
    if (seeking || scan || writing || shots) throw new Error('请等待当前帧操作结束');
    dismissPreview();
    video.muted = true;
    feedback.hidden = true;
    const previousJobId = prepareJobId;
    const jobId = input instanceof File ? null : crypto.randomUUID();
    prepareJobId = jobId;
    const isCurrentLoad = (): boolean => jobId === null || prepareJobId === jobId;
    if (previousJobId !== null) run(app, () => cancelVideoJob(previousJobId));
    const prior = playback;
    seeking = jobId === null;
    clearSelection();
    source = null;
    playback = null;
    videoName.textContent = input instanceof File ? '正在读取视频…' : input.path.split(/[/\\]/).at(-1) ?? input.path;
    dimensions.textContent = '—';
    let prepareLabel = '探测视频';
    let percent: number | null = null;
    if (jobId !== null) renderPrepare(prepareLabel, percent);
    frame.hidden = jobId !== null;
    empty.hidden = true;
    refresh();
    try {
      if (jobId !== null || (prior && !(prior instanceof File))) decoder.close();
      onSource(null);
      if (prior && !(prior instanceof File)) await release(prior);
      if (!isCurrentLoad()) return;
      const nextPlayback = input instanceof File ? input : await prepareDesktopVideo(input.path, typeof app.project?.root === 'string' ? app.project.root : null, strategy => {
        if (!isCurrentLoad() || seeking) return;
        prepareLabel = STRATEGY_PROGRESS[strategy];
        renderPrepare(prepareLabel, percent);
      }, jobId ?? undefined, value => {
        if (!isCurrentLoad() || seeking) return;
        percent = value;
        renderPrepare(prepareLabel, percent);
      });
      if (!isCurrentLoad()) {
        await release(nextPlayback);
        return;
      }
      seeking = true;
      playback = nextPlayback;
      frame.hidden = false;
      refresh();
      if (!(playback instanceof File)) videoName.textContent = `${STRATEGY_LABEL[playback.strategy]} · 正在打开…`;
      const { signal } = new AbortController();
      source = await decoder.open(playback, signal);
      video.playbackRate = Number(rate.value);
      await app.project?.recordSource(source);
      frame.style.setProperty('--aspect', String(source.width / source.height));
      video.style.width = video.videoWidth === source.width ? '' : `${100 * video.videoWidth / source.width}%`;
      video.style.height = video.videoHeight === source.height ? '' : `${100 * video.videoHeight / source.height}%`;
      frame.style.overflow = video.style.width || video.style.height ? 'hidden' : '';
      videoName.textContent = source.name;
      dimensions.textContent = `${source.width} × ${source.height}${playback instanceof File ? '' : ' · ' + playback.fps.toFixed(2) + ' FPS · ' + STRATEGY_LABEL[playback.strategy]}`;
      query(root, '#video-total').textContent = '/ ' + clock(source.duration);
      slider.max = String(source.duration);
      if (time !== null) await decoder.seek(time + 0.0002, signal);
      onSource({ input, playback, info: source });
      timing();
    } catch (error) {
      if (!isCurrentLoad()) return;
      source = null;
      decoder.close();
      const failed = playback;
      playback = null;
      resetPlayer();
      if (failed) await release(failed);
      throw error;
    } finally {
      if (isCurrentLoad()) {
        prepareJobId = null;
        seeking = false;
        refresh();
      }
    }
  }

  async function move(time: number | null, direction: -1 | 1): Promise<void> {
    if (!source || seeking || scan || writing) return;
    seeking = true;
    frameChanged();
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
    if (video.paused) { frameChanged(); await video.play(); }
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

  function snapshot(): void {
    if (!source || !playback || seeking || writing || scan) return;
    if (shots >= 5) return app.notice('已有 5 张截图正在写入，请稍后再截。', 'info');
    const time = decoder.time();
    const rect = selection() ?? fullFrame(source);
    const match = matches[active];
    // Start the canvas copy or original-source decode before yielding to another frame.
    const item = galleryItem(video, playback, source, time, rect, match?.role ?? null,
      match?.label ?? '手动裁剪', match?.caption ?? '');
    shots++;
    choose.disabled = true;
    feedback.hidden = false;
    feedback.textContent = clock(time) + ' · 正在保存 ' + shots + ' 张';
    const previousSave = saves;
    const saved = Promise.all([previousSave, item]).then(async ([, capture]) => {
      await app.saveGallery([capture], 'captures');
      feedback.textContent = clock(time) + ' · ' + rect.width + ' × ' + rect.height + (app.project ? ' · 已保存到 captures/' : ' · 已保存到图库');
    });
    saves = saved.catch(async (error: Error) => {
      feedback.textContent = clock(time) + ' · 截图失败';
      app.notice(String(error), 'error');
      await previousSave;
    }).finally(() => {
      shots--;
      if (!shots) refresh();
    });
  }

  async function saveItems(picked: readonly Match[], crop: Rect | null): Promise<void> {
    const current = source;
    const media = playback;
    if (!current || !media || writing || seeking || scan) return;
    video.pause();
    writing = true;
    refresh();
    try {
      const time = decoder.time();
      const items = picked.length
        ? await Promise.all(picked.map(match => galleryItem(video, media, current, time,
          fitCrop(fromBox(match.bbox, current), current, ratio, pad.valueAsNumber / 100), match.role, match.label, match.caption)))
        : [await galleryItem(video, media, current, time, crop ?? fullFrame(current), null, '手动裁剪', '')];
      await saves;
      await app.saveGallery(items, 'captures');
      if (app.project) {
        app.notice(`已将 ${items.length} 张原图保存到 captures/，可从图库导出数据集`, 'ok');
        return;
      }
      const directory = app.state.directory;
      if (directory) {
        await exportFolder(directory, items, null);
        app.notice(`已存入图库，并写入 ${items.length} 对 PNG + TXT`, 'ok');
      } else {
        if (items.length === 1) savePNG(items[0]!, null, 1);
        app.notice(`已保存 ${items.length} 张 PNG 到图库${items.length > 1 ? '，可在图库批量导出' : ''}`, 'ok');
      }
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
    if (gesture || lock.checked || !event.isPrimary) return;
    const side = (event.target as HTMLElement).dataset.side;
    const mode = handles.find(value => value === side) ?? (index === '-1' ? 'move' : 'draw');
    gesture = { id: event.pointerId, start: pointer(event, source), before: manual, mode };
    surface.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  function updateDrag(event: PointerEvent): void {
    if (!source || !gesture || gesture.id !== event.pointerId) return;
    const rect = adjust(gesture, pointer(event, source), source, ratio);
    if (!rect) return;
    matches = [];
    active = -1;
    status.textContent = '手动选框 · 拖动框内移动，拖动边角缩放';
    manual = rect;
    refresh();
  }
  surface.onpointermove = updateDrag;
  surface.onpointerup = event => {
    if (gesture?.id !== event.pointerId) return;
    updateDrag(event);
    gesture = null;
  };
  surface.onpointercancel = surface.onlostpointercapture = event => {
    if (gesture?.id !== event.pointerId) return;
    manual = gesture.before;
    gesture = null;
    refresh();
  };

  for (const value of Object.keys(RATIOS) as Ratio[]) {
    const chip = button('ratio-' + value.replace(':', '-'), value === 'free' ? '自由' : value, 'ratio');
    chip.dataset.ratio = value;
    chip.onclick = () => { ratio = value; if (manual && source) manual = fitCrop(manual, source, ratio, 0); refresh(); };
    ratioButtons.append(chip);
  }

  async function chooseSource(request: { source: Source; time: number } | null): Promise<void> {
    if (desktop) {
      const input = await chooseDesktopVideo();
      if (input) await openSelected(input, request);
      return;
    }
    pendingSource = request;
    input.value = '';
    input.click();
  }

  function openSelected(input: VideoInput, request: { source: Source; time: number } | null): Promise<void> {
    if (request && request.source.id !== sourceId(input)) {
      throw new Error(`请选择原文件 ${request.source.name}，所选文件的标识与图库记录不一致`);
    }
    return load(input, request?.time ?? null);
  }

  choose.onclick = () => run(app, () => chooseSource(null));
  cancelPrepare.onclick = () => {
    const jobId = prepareJobId;
    if (jobId === null || seeking) return;
    prepareJobId = null;
    resetPlayer();
    refresh();
    choose.focus();
    run(app, () => cancelVideoJob(jobId));
  };
  input.onchange = () => {
    const file = input.files?.[0];
    if (!file) return;
    const request = pendingSource;
    pendingSource = null;
    run(app, () => openSelected(file, request));
  };
  stage.ondragover = event => { event.preventDefault(); stage.dataset.dragging = 'true'; };
  stage.ondragleave = event => { if (!stage.contains(event.relatedTarget as Node | null)) delete stage.dataset.dragging; };
  stage.ondrop = event => {
    event.preventDefault();
    delete stage.dataset.dragging;
    const file = event.dataTransfer?.files[0];
    if (file && !desktop) run(app, () => load(file, null));
  };
  if (desktop) run(app, async () => { await watchDesktopDrop(stage, input => run(app, () => load(input, null))); });
  async function preview(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const signal = new AbortController().signal;
      while (requested !== null) {
        const target = requested;
        requested = null;
        const started = performance.now();
        await decoder.seek(target, signal);
        const delay = 1000 / fps.valueAsNumber - (performance.now() - started);
        if (!settling && delay > 0) await new Promise<void>(resolve => {
          const timer = window.setTimeout(resolve, delay);
          wake = () => { window.clearTimeout(timer); resolve(); };
        });
        wake = null;
      }
      if (settling && resume && !root.hidden && video.currentTime < video.duration) await video.play();
    } catch (error) {
      settling = true;
      requested = null;
      throw error;
    } finally {
      running = false;
      if (settling) {
        scrubbing = seeking = settling = resume = false;
        timing();
        refresh();
      }
    }
  }
  slider.oninput = () => {
    if (!scrubbing) {
      resume = !video.paused;
      video.pause();
      scrubbing = seeking = true;
      frameChanged();
      refresh();
    }
    settling = false;
    requested = slider.valueAsNumber;
    query(root, '#video-time').textContent = clock(requested);
    slider.style.setProperty('--range-progress', requested / Number(slider.max) * 100 + '%');
    run(app, preview);
  };
  function finishDrag(): void {
    if (!scrubbing || settling) return;
    settling = true;
    wake?.();
    requested = slider.valueAsNumber;
    run(app, preview);
  }
  slider.onchange = slider.onpointercancel = finishDrag;
  slider.addEventListener('pointerup', finishDrag);
  pad.oninput = refresh;
  clear.onclick = () => { clearSelection(); refresh(); };
  play.onclick = () => run(app, togglePlay);
  next.onclick = () => run(app, () => move(null, 1));
  previous.onclick = () => run(app, () => move(null, -1));
  shot.onclick = snapshot;
  save.onclick = () => !video.paused ? snapshot() : run(app, () => saveItems(matches[active] ? [matches[active]!] : [], selection()));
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
  return { busy: () => shots > 0 || writing || seeking || !!scan || !!prepareJobId, load, shortcut, refresh: view, chooseSource, pause: () => { dismissPreview(); resume = false; if (scrubbing) finishDrag(); video.pause(); }, activeSource: () => source };
}
