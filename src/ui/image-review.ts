import { collect, exportImages, fileInputs, galleryInputs, target } from '../core/image-review';
import type { Decisions, Group, InputImage, Mark, Picture } from '../core/image-review';
import { clamp, dragRect } from '../core/crop-math';
import type { GalleryItem, Point, Rect } from '../core/types';
import { projectName } from '../core/exporter';
import { desktop, native } from '../core/runtime';
import { button, confirmAction, query, run, sectionHeading } from './common';
import type { App } from './common';

export function imageReview(root: HTMLElement, app: App) {
  root.innerHTML = `
    ${sectionHeading('图集终审', '拖动框选，单击清框。通过或拒绝后自动前进，重新打开同批图片可续审。')}
    <div class="proof-grid">
      <section class="panel">
        <header class="panel-head">
          <strong class="truncate" id="proof-name">等待导入</strong>
          <span class="mono" id="proof-position"></span>
        </header>
        <div id="proof-stage">
          <div id="proof-empty" class="stack small">
            <h2>选择一组图片</h2>
            <p>可直接选择交接项目的根目录，也可从图库筛选后送审。</p>
            <p class="mono">JPG · PNG · WebP · GIF · AVIF · BMP · ZIP</p>
          </div>
          <div id="proof-frame" hidden>
            <img id="proof-image" alt="当前审核图" draggable="false">
            <div id="proof-box" hidden></div>
          </div>
        </div>
        <footer class="panel-foot wrap">
          <div class="row"><button class="btn" id="proof-prev">← 上一张</button><button class="btn" id="proof-next">下一张 →</button>
            <button class="btn" id="proof-undo" title="撤销上一次判定或选框 (Ctrl+Z)">撤销</button></div>
          <div class="row"><button class="btn plum" id="proof-accept">A　通过</button><button class="btn" id="proof-reject">D　拒绝</button></div>
        </footer>
      </section>
      <aside class="panel">
        <header class="panel-head"><h2>审核队列</h2><span class="mono muted" id="proof-state"></span></header>
        <div class="panel-body stack">
          <div class="row">
            <button class="btn flex" id="proof-open">图片 / ZIP</button>
            <button class="btn flex" id="proof-folder">打开文件夹</button>
          </div>
          <button id="proof-cancel" class="btn" hidden>取消导入</button>
          <input type="file" id="proof-files" multiple accept=".jpg,.jpeg,.png,.webp,.gif,.bmp,.avif,.zip" hidden>
          <input type="file" id="proof-directory" webkitdirectory multiple hidden>
          <div class="row">
            <label class="field grow">分组<select id="proof-group"></select></label>
            <button id="proof-sync" class="btn" title="读取当前工作区的最新审核判定，清空本次撤销历史" ${desktop && app.project ? '' : 'hidden'}>同步进度</button>
          </div>
          <div class="stack small">
            <div id="proof-counts" class="row spaced"></div>
            <progress id="proof-progress" aria-label="已审进度" max="1" value="0"></progress>
            <p id="proof-info" class="muted" role="status"></p>
          </div>
          <div class="row wrap">
            <button class="btn" id="proof-pending">回到待审</button>
            <button class="btn" id="proof-again">复审拒绝项</button>
            <button class="btn" id="proof-clear">清除框选</button>
            <button class="btn" id="proof-reset">重置本组</button>
          </div>
          <div class="section-divider"></div>
          <label class="field">导出标签<input id="proof-tag" maxlength="120" value="my_set" spellcheck="false"></label>
          <div class="stack small">
            <p class="mono muted" id="proof-path"></p>
            <button class="btn ink wide" id="proof-export">E　导出通过项</button>
          </div>
        </div>
      </aside>
    </div>`;
  const control = (name: string) => query<HTMLButtonElement>(root, '#proof-' + name);
  const groups = query<HTMLSelectElement>(root, '#proof-group');
  const tag = query<HTMLInputElement>(root, '#proof-tag');
  const frame = query(root, '#proof-frame');
  const img = query<HTMLImageElement>(root, '#proof-image');
  const box = query(root, '#proof-box');
  const info = query(root, '#proof-info');
  const progress = query<HTMLProgressElement>(root, '#proof-progress');
  const files = query<HTMLInputElement>(root, '#proof-files');
  const directory = query<HTMLInputElement>(root, '#proof-directory');
  let sets: Group[] = [];
  let group: Group | undefined;
  let marks: Decisions = {};
  let list: Picture[] = [];
  let index = 0;
  let revisit = false;
  let busy = false;
  let ready = false;
  let broken = false;
  let loading: AbortController | null = null;
  const undo: { item: Picture; before: Mark | null }[] = [];
  let url: string | null = null;
  let drag: { id: number; start: Point } | null = null;

  const approved = () => group?.images.filter(p => marks[p.id]?.decision === '通过') ?? [];
  const pending = (p: Picture) => !marks[p.id] || marks[p.id]?.decision === '待审';
  const failed = () => group?.images.filter(p => marks[p.id]?.decision === '拒绝') ?? [];
  const current = () => list[index];

  function draw(crop: Rect | null): void {
    box.hidden = !crop;
    if (!crop) return;
    box.style.left = crop.x / img.naturalWidth * 100 + '%';
    box.style.top = crop.y / img.naturalHeight * 100 + '%';
    box.style.width = crop.width / img.naturalWidth * 100 + '%';
    box.style.height = crop.height / img.naturalHeight * 100 + '%';
    box.textContent = crop.width + ' × ' + crop.height;
  }

  function render(): void {
    const item = current();
    const mark = item && marks[item.id];
    const yes = approved().length;
    const no = failed().length;
    const total = group?.images.length ?? 0;
    const next = group?.images.find(pending);
    query(root, '#proof-counts').textContent = '通过 ' + yes + '　拒绝 ' + no + '　待审 ' + (total - yes - no);
    progress.max = total || 1;
    progress.value = yes + no;
    query(root, '#proof-state').textContent = revisit ? '补集复审' : total ? (yes + no) + ' / ' + total : '';
    query(root, '#proof-position').textContent = item ? (index + 1) + ' / ' + list.length : '';
    query(root, '#proof-name').textContent = item
      ? [item.tier, mark?.decision ?? '待审', item.path.split('/').at(-1)].join('  ·  ') : '等待导入';
    const result = !desktop ? tag.value + '.zip' : yes < target ? 'request/' + tag.value + '/' : 'arch/' + tag.value + '.zip';
    query(root, '#proof-path').textContent = result + ' · ' + (projectName(app.project) ?? tag.value) + '_0001…';
    info.textContent = broken ? '这张图片无法解码，可拒绝或切换下一张。' : !item ? '按组去重，原始文件保留在原处。' :
      !next ? '本组已审完，可回看改判或导出。' :
      next.tier === '备选' && yes >= target ? '已达 40 张，可直接导出或继续审备选。' :
      item.animated ? '动图整张保留。' : ready ? img.naturalWidth + ' × ' + img.naturalHeight + ' px · ' +
        (mark?.crop ? '已框选' : '保留整图') : '正在读取…';
    groups.disabled = busy || !sets.length;
    control('sync').disabled = busy || !group;
    tag.disabled = busy;
    for (const name of ['open', 'folder']) control(name).disabled = busy;
    control('accept').disabled = busy || !ready;
    control('reject').disabled = busy || !(ready || broken);
    control('undo').disabled = busy || !undo.length;
    control('clear').disabled = busy || !mark?.crop;
    control('reset').disabled = busy || !Object.keys(marks).length;
    control('prev').disabled = busy || index === 0;
    control('next').disabled = busy || index + 1 >= list.length;
    control('export').disabled = busy || !yes;
    control('pending').disabled = busy || !total;
    control('again').disabled = busy || !no;
    control('pending').textContent = revisit ? '全部图片' : next?.tier === '备选' ? '继续备选' : '回到待审';
    if (ready) draw(mark?.crop ?? null);
  }

  function show(i: number): void {
    index = i;
    drag = null;
    ready = false;
    broken = false;
    frame.hidden = true;
    const item = current();
    if (url) URL.revokeObjectURL(url);
    url = null;
    render();
    if (!item) return;
    query(root, '#proof-empty').hidden = true;
    url = URL.createObjectURL(item.blob);
    img.onload = () => {
      ready = true;
      frame.style.setProperty('--aspect', String(img.naturalWidth / img.naturalHeight));
      frame.hidden = false;
      frame.classList.toggle('animated', item.animated);
      render();
    };
    img.onerror = () => {
      broken = true;
      render();
      app.notice('无法解码图片：' + item.path, 'error');
    };
    img.src = url;
  }

  function home(): void {
    if (!group) return;
    revisit = false;
    list = group.images;
    show(Math.max(0, list.findIndex(pending)));
  }

  async function switchGroup(next: Group): Promise<void> {
    const saved = await app.storage.imageReview(next);
    group = next;
    marks = saved.marks;
    tag.value = saved.label;
    undo.length = 0;
    home();
  }

  async function perform(action: () => Promise<void>): Promise<void> {
    if (busy) throw new Error('请等待当前终审操作完成');
    busy = true;
    render();
    try { await action(); }
    finally { busy = false; render(); }
  }

  function load(inputs: InputImage[], label: string): Promise<void> {
    return perform(async () => {
      info.textContent = '正在读取图片并去重…';
      const controller = new AbortController();
      loading = controller;
      control('cancel').hidden = false;
      try {
        const collected = await collect(inputs, label, controller.signal, (i, total, unique) => {
          info.textContent = '正在读取 ' + i + ' / ' + total + ' 个文件 · 去重后 ' + unique + ' 张';
        });
        controller.signal.throwIfAborted();
        control('cancel').hidden = true;
        await switchGroup(collected[0]!);
        sets = collected;
        groups.replaceChildren(...sets.map((g, i) => new Option(g.name + ' · ' + g.images.length + ' 张', String(i))));
      } catch (error) {
        if (error !== controller.signal.reason) throw error;
        app.notice('已取消导入，原队列保留。', 'info');
      } finally {
        loading = null;
        control('cancel').hidden = true;
      }
    });
  }

  async function fromGallery(items: GalleryItem[]): Promise<void> {
    app.go('review');
    await load(galleryInputs(items), 'gallery');
  }

  control('sync').onclick = () => {
    const active = group;
    if (active) run(app, () => perform(() => switchGroup(active)));
  };
  groups.onchange = () => {
    groups.blur();
    run(app, () => perform(() => switchGroup(sets[groups.selectedIndex]!)));
  };
  for (const [name, picker] of [['open', files], ['folder', directory]] as const) {
    control(name).onclick = () => { picker.value = ''; picker.click(); };
    picker.onchange = () => {
      const selected = [...picker.files ?? []];
      if (selected.length) run(app, () => load(fileInputs(selected), 'my_set'));
    };
  }
  control('cancel').onclick = () => loading?.abort();
  tag.oninput = render;
  tag.onchange = () => {
    const active = group;
    if (active) run(app, async () => { await app.storage.saveReviewLabel(active, tag.value.trim()); });
  };

  async function remember(active: Group, item: Picture, mark: Mark): Promise<void> {
    const before = marks[item.id] ?? null;
    await app.storage.saveMark(active, item.id, mark, tag.value.trim() || active.tag);
    undo.push({ item, before });
    if (undo.length > 30) undo.shift();
    marks = { ...marks, [item.id]: mark };
  }

  control('undo').onclick = () => run(app, () => perform(async () => {
    const last = undo.at(-1);
    const active = group;
    if (!active || !last) return;
    const { item, before } = last;
    await app.storage.saveMark(active, item.id, before, tag.value.trim() || active.tag);
    if (before) marks = { ...marks, [item.id]: before };
    else {
      const updated = { ...marks };
      delete updated[item.id];
      marks = updated;
    }
    undo.pop();
    if (!list.includes(item)) { list = active.images; revisit = false; }
    show(list.indexOf(item));
  }));

  function decide(decision: '通过' | '拒绝'): void {
    const item = current();
    const active = group;
    if (!item || busy || !active || drag || !ready && decision === '通过') return;
    run(app, () => perform(async () => {
      await remember(active, item, { decision, crop: marks[item.id]?.crop ?? null });
      let next = revisit ? index + 1 : list.findIndex((p, i) => i > index && pending(p));
      if (!revisit && next < 0) next = list.findIndex(pending);
      if (next < 0 || next >= list.length) return;
      if (!revisit && item.tier !== '备选' && list[next]!.tier === '备选' && approved().length >= target) return;
      show(next);
    }));
  }

  function setCrop(crop: Rect | null): void {
    const item = current();
    const active = group;
    if (!item || !active || busy) return;
    const mark: Mark = { decision: marks[item.id]?.decision ?? '待审', crop };
    run(app, () => perform(() => remember(active, item, mark)));
  }
  function point(event: PointerEvent): Point {
    const rect = frame.getBoundingClientRect();
    return { x: clamp(Math.round((event.clientX - rect.left) / rect.width * img.naturalWidth), 0, img.naturalWidth),
      y: clamp(Math.round((event.clientY - rect.top) / rect.height * img.naturalHeight), 0, img.naturalHeight) };
  }
  frame.onpointerdown = event => {
    if (busy || !ready || event.button !== 0 || !event.isPrimary || current()?.animated) return;
    event.preventDefault();
    frame.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, start: point(event) };
  };
  frame.onpointermove = event => {
    if (drag?.id === event.pointerId) draw(dragRect(drag.start, point(event)));
  };
  frame.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    const crop = dragRect(drag.start, point(event));
    drag = null;
    setCrop(crop.width && crop.height ? crop : null);
  };
  frame.onpointercancel = frame.onlostpointercapture = event => {
    if (drag?.id === event.pointerId) { drag = null; render(); }
  };
  control('prev').onclick = () => show(index - 1);
  control('next').onclick = () => show(index + 1);
  control('accept').onclick = () => decide('通过');
  control('reject').onclick = () => decide('拒绝');
  control('pending').onclick = home;
  control('clear').onclick = () => setCrop(null);
  control('reset').onclick = () => run(app, () => perform(async () => {
    const active = group;
    if (!active || !await confirmAction('清除「' + active.name + '」的全部判定和裁剪框？原图及已导出文件会保留。')) return;
    await app.storage.resetReview(active);
    marks = {};
    tag.value = active.tag;
    undo.length = 0;
    home();
  }));
  control('again').onclick = () => { revisit = true; list = failed(); show(0); };
  control('export').onclick = () => run(app, () => perform(async () => {
    if (group) await app.storage.checkReview(group);
    const passed = approved();
    info.textContent = '正在导出通过项…';
    const path = await exportImages(tag.value, passed, marks, projectName(app.project));
    if (!path) return app.notice('已取消终审导出', 'info');
    if (!desktop) return app.notice('已请求下载 ' + path, 'ok');
    const open = button('proof-reveal', '打开所在文件夹', 'btn');
    const directory = passed.length >= target ? path.slice(0, path.lastIndexOf('\\')) : path;
    open.onclick = () => run(app, () => native<void>('workspace_open', { directory, child: '' }));
    app.notice('已导出 ' + passed.length + ' 张图片及标签文本\n' + path, 'ok', open);
  }));

  function shortcut(code: string): boolean {
    const names: Record<string, string> = { Undo: 'undo', KeyA: 'accept', KeyD: 'reject', KeyE: 'export',
      ArrowLeft: 'prev', ArrowRight: 'next', Numpad4: 'prev', Numpad6: 'next' };
    const name = names[code];
    if (!name) return false;
    if (!busy && !drag) control(name).click();
    return true;
  }
  render();
  return { fromGallery, shortcut, busy: () => busy };
}
