import { exported,planCenter,progressOf } from './plan-center';
import type { Meta } from './gallery-meta';
import { gallerySources } from '../core/gallery-sources';
import type { LibraryFile } from '../core/library';
import { planShare } from './plan-share';
import { reviewGrid } from './review-grid';
import { plansFor, planManager, exportPlan, latestPlan, prepare, rememberPlan } from './review-plan';
import type { Session } from './review-plan';
import { batches, moving, cropPNG, exportImages, fileInputs, galleryInputs, target } from '../core/image-review';
import type { Decisions, Group, Batch, ReviewInput, Mark, Picture } from '../core/image-review';
import { clamp, dragRect } from '../core/crop-math';
import type { GalleryItem, Point, Rect } from '../core/types';
import { projectName } from '../core/exporter';
import { chooseDesktopDirectory, desktop, native } from '../core/runtime';
import { button, confirmAction, createDialog, element, query, run, sectionHeading } from './common';
import type { App } from './common';

export function imageReview(root: HTMLElement, app: App, crop: (files: LibraryFile[]) => void, metadata: Meta, link: (path: string) => Promise<void>) {
  root.innerHTML = `
    ${sectionHeading('人工终审', '直接打开外部训练集，或从图库送审。A 通过，D 拒绝，拖动裁剪，单击清框。')}
    <div class="proof-grid">
      <section class="panel">
        <header class="panel-head">
          <strong class="truncate" id="proof-name">等待导入</strong>
          <button class="table-link" id="proof-locate" hidden>定位文件</button>
          <span class="mono" id="proof-position"></span>
        </header>
        <div id="proof-stage">
          <div id="proof-empty" class="stack small">
            <h2>选择一组图片</h2>
            <p>无需视频或 AI 配置。重新打开同一组图片可续审。</p>
            <p class="mono">JPG · PNG · WebP · GIF · AVIF · BMP · ZIP</p>
            <button class="btn ink" id="proof-resume" hidden></button>
            <div class="row wrap proof-entry"><button class="btn plum" id="proof-start">${desktop ? '新建终审计划' : '打开训练集文件夹'}</button>
              <button class="btn" id="proof-library">从图库选择</button></div>
          </div>
          <div id="proof-frame" hidden>
            <img id="proof-image" alt="当前审核图" draggable="false">
            <div id="proof-box" hidden></div>
          </div>
        </div>
        <footer class="panel-foot wrap">
          <div class="row"><button class="btn" id="proof-prev">← 上一张</button><button class="btn" id="proof-next">下一张 →</button>
            <button class="btn" id="proof-undo" title="撤销上一次判定或选框 (Ctrl+Z)">撤销</button></div>
          <div class="row wrap"><select id="proof-flag" aria-label="标记待处理"><option value="">标记…</option><option>待定</option><option>修图</option><option>重裁</option><option>重标</option><option>疑似重复</option><option>待审</option></select><button class="btn plum" id="proof-accept">A　通过</button><button class="btn" id="proof-reject">D　拒绝</button></div>
        </footer>
      </section>
      <aside class="panel">
        <header class="panel-head"><h2>审核队列</h2><span class="mono muted" id="proof-state"></span></header>
        <div class="panel-body stack">
          <div class="row">
            <button class="btn flex" id="proof-pick">从图库选择</button>
            <button class="btn flex" id="proof-share" ${desktop ? '' : 'hidden'}>MCP 计划</button>
          </div>
          <button class="btn wide" id="proof-center" ${desktop?'':'hidden'}>计划管理 · 导出记录</button>
          <button class="btn plum wide" id="proof-plan" ${desktop ? '' : 'hidden'}>新建 / 继续工作计划</button>
          <div id="proof-plan-tools" class="row wrap" hidden>
            <button class="table-link" id="proof-exclude">移出当前图</button>
            <button class="table-link" id="proof-edit">修改来源</button>
            <button class="table-link" id="proof-refresh">刷新计划</button>
            <button class="table-link" id="proof-copy" hidden>复制交接信息</button>
          </div>
          <details id="proof-import">
          <summary>快速打开其他素材</summary>
          <div class="row" id="proof-quick">
            <button class="btn flex" id="proof-open">图片 / ZIP</button>
            <button class="btn flex" id="proof-folder">快速打开目录</button>
          </div>
          <label class="check"><input type="checkbox" id="proof-split" checked>按图片所在目录分组</label>
          </details>
          <button id="proof-cancel" class="btn" hidden>取消导入</button>
          <input type="file" id="proof-files" multiple accept=".jpg,.jpeg,.png,.webp,.gif,.bmp,.avif,.zip,.txt" hidden>
          <input type="file" id="proof-directory" webkitdirectory multiple hidden>
          <div class="row">
            <label class="field grow"><span id="proof-group-label">分组</span><select id="proof-group"></select></label>
            <button id="proof-sync" class="btn" title="读取当前工作区的最新审核判定，清空本次撤销历史" ${desktop && app.project ? '' : 'hidden'}>同步进度</button>
          </div>
          <div class="stack small">
            <div id="proof-counts" class="row spaced"></div>
            <progress id="proof-progress" aria-label="已审进度" max="1" value="0"></progress>
            <p id="proof-info" class="muted" role="status"></p>
            <p id="proof-conflict" class="error-text" role="alert" hidden></p>
            <details id="proof-caption" hidden><summary>配对 TXT · 随图导出</summary><p id="proof-text"></p></details>
          </div>
          <div class="row wrap">
            <button class="btn" id="proof-browse">总览查找</button>
            <button class="btn" id="proof-approved">预览通过项</button>
            <button class="btn" id="proof-pending">回到待审</button>
            <button class="btn" id="proof-again">复审拒绝项</button>
            <button class="btn" id="proof-clear">清除框选</button>
            <button class="btn" id="proof-reset">重置本组</button>
          </div>
          <div class="section-divider"></div>
          <label class="check" hidden><input id="proof-single" type="checkbox">导出为自定义文件夹</label>
          <label class="field"><span id="proof-label">导出标签</span><input id="proof-tag" maxlength="120" value="my_set" spellcheck="false"></label>
          <div class="row" id="proof-destination" hidden>
            <label class="field grow"><input id="proof-parent" placeholder="保存位置" aria-label="导出父目录"></label>
            <button class="btn" id="proof-choose">选择位置</button>
          </div>
          <div class="stack small">
            <p class="mono muted" id="proof-path"></p>
            <button class="btn ink wide" id="proof-export">E　导出通过项</button>
            <button class="btn wide" id="proof-last-export" hidden>打开刚导出的文件夹</button>
            <button class="btn wide" id="proof-link-export" hidden>将导出目录加入图库</button>
            <button class="btn wide" id="proof-crop">用 AI 裁剪通过项</button>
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
  const conflict = query(root, '#proof-conflict');
  const progress = query<HTMLProgressElement>(root, '#proof-progress');
  const files = query<HTMLInputElement>(root, '#proof-files');
  const directory = query<HTMLInputElement>(root, '#proof-directory');
  const parent = query<HTMLInputElement>(root, '#proof-parent');
  const single = query<HTMLInputElement>(root, '#proof-single');
  const folderMode = () => !!session || (desktop && !single.parentElement!.hidden && single.checked);
  single.onchange = render;
  let session: Session | null = null;
  let animated = false;
  let sets: Batch[] = [];
  let activeIndex = 0;
  let request = 0;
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
    const left=group?.images.filter(pending).length ?? 0;
    const flagged=total-yes-no-left;
    control('flag').disabled=busy||!item;
    control('exclude').hidden=!session||!!session.plan.sharedWorkspace;
    control('exclude').disabled=busy||!item||total<2;
    if(session) progressOf(app,session.plan,{total,passed:yes,rejected:no,pending:left});
    const next = group?.images.find(pending);
    query(root, '#proof-counts').textContent = '通过 ' + yes + '　拒绝 ' + no + '　待审 ' + left + (flagged?'　待处理 '+flagged:'');
    progress.max = total || 1;
    progress.value = yes + no;
    query(root, '#proof-state').textContent = revisit ? '补集复审' : total ? (yes + no) + ' / ' + total : '';
    query(root, '#proof-position').textContent = item ? (index + 1) + ' / ' + list.length : '';
    query(root, '#proof-name').textContent = item
      ? [item.tier, mark?.decision ?? '待审', item.path.split('/').at(-1)].join('  ·  ') : '等待导入';
    const result = !desktop ? tag.value + '.zip' : yes < target ? 'request/' + tag.value + '/' : 'arch/' + tag.value + '.zip';
    query(root, '#proof-name').title = item?.path ?? '';
    control('locate').hidden = !item || !session?.entries.has(item.id);
    query(root, '#proof-group-label').textContent = group?.sharedWorkspace ? 'MCP 共享计划' : session ? '当前计划' : '分组';
    single.disabled = busy;
    query(root, '#proof-label').textContent = folderMode() ? '导出文件夹名称' : '导出标签';
    query(root, '#proof-destination').hidden = !folderMode();
    query(root, '#proof-path').textContent = folderMode()
      ? (parent.value.trim() || '选择保存位置') + '\\' + tag.value.trim() + ' · ' + yes + ' 张'
      : result + ' · ' + (projectName(app.project) ?? tag.value) + '_0001…';
    control('export').textContent = folderMode() ? 'E　导出为一个文件夹' : 'E　导出通过项';
    control('plan').disabled = control('choose').disabled = parent.disabled = busy;
    info.textContent = broken ? '这张图片无法解码，可拒绝或切换下一张。' : !item ? '按组去重，原始文件保留在原处。' :
      !next ? '本组已审完，可回看改判或导出。' :
      next.tier === '备选' && yes >= target ? '已达 40 张，可直接导出或继续审备选。' :
      animated ? '动图整张保留。' : ready ? img.naturalWidth + ' × ' + img.naturalHeight + ' px · ' +
        (mark?.crop ? '已框选' : '保留整图') : '正在读取…';
    groups.disabled = busy || !sets.length;
    control('split').disabled = busy;
    control('sync').hidden = !desktop || (!app.project && !group?.sharedWorkspace);
    control('sync').disabled = busy || !group;
    query(root, '#proof-plan-tools').hidden = !session;
    control('edit').hidden = !!group?.sharedWorkspace;
    control('copy').hidden = !group?.sharedWorkspace;
    control('browse').disabled = busy || !total;
    control('approved').disabled = busy || !yes;
    for (const id of ['share', 'resume', 'edit', 'refresh', 'copy']) control(id).disabled = busy;
    tag.disabled = busy;
    for (const name of ['open', 'folder']) control(name).disabled = busy;
    control('accept').disabled = busy || !ready;
    control('reject').disabled = busy || !(ready || broken);
    control('undo').disabled = busy || !undo.length;
    control('clear').disabled = busy || !mark?.crop;
    control('reset').disabled = busy || !Object.keys(marks).length;
    control('prev').disabled = busy || index === 0;
    control('next').disabled = busy || index + 1 >= list.length;
    control('crop').disabled = control('export').disabled = busy || !yes;
    control('pick').disabled = control('start').disabled = control('library').disabled = busy;
    control('pending').disabled = busy || !total;
    control('again').disabled = busy || !no;
    control('pending').textContent = revisit ? '全部图片' : next?.tier === '备选' ? '继续备选' : '回到待审';
    if (ready) draw(mark?.crop ?? null);
  }

  function show(i: number): void {
    const token = ++request;
    index = i;
    drag = null;
    ready = false;
    animated = false;
    broken = false;
    frame.hidden = true;
    const item = current();
    img.removeAttribute('src');
    if (url) URL.revokeObjectURL(url);
    url = null;
    render();
    if (!item) return;
    query(root, '#proof-empty').hidden = true;
    query(root, '#proof-caption').hidden = !item.caption && !item.readCaption;
    const text = query(root, '#proof-text');
    text.textContent = '';
    if (item.caption || item.readCaption) run(app, async () => {
      const value = await (item.caption ?? await item.readCaption!()).text();
      if (request === token) text.textContent = value;
    });
    run(app, async () => {
      try {
        const blob = await item.read();
        const motion = item.animated || moving(item.path, await blob.slice(0, 4096).arrayBuffer());
        if (request !== token) return;
        url = URL.createObjectURL(blob);
        img.src = url;
        await img.decode();
        if (request !== token) return;
        animated = motion;
        ready = true;
        frame.style.setProperty('--aspect', String(img.naturalWidth / img.naturalHeight));
        frame.hidden = false;
        frame.classList.toggle('animated', animated);
        render();
      } catch (error) {
        if (request !== token) return;
        broken = true;
        render();
        throw new Error('读取图片失败 ' + item.path + ' · ' + String(error), { cause: error });
      }
    });
  }

  function home(): void {
    if (!group) return;
    revisit = false;
    list = group.images;
    show(Math.max(0, list.findIndex(pending)));
  }

  async function switchGroup(next: Group, plan: Session | null): Promise<void> {
    const same = next === group;
    const position = same ? current()?.id : null;
    const saved = await app.storage.imageReview(next);
    conflict.hidden = true;
    conflict.textContent = '';
    if (!same) {
      control('link-export').hidden = control('last-export').hidden = true;
      single.parentElement!.hidden = !desktop || !!plan || next.scope !== JSON.stringify(['gallery', '', 'gallery']);
      single.checked = !single.parentElement!.hidden;
    }
    session = plan;
    query<HTMLDetailsElement>(root, '#proof-import').open = false;
    if (!same) parent.value = session ? localStorage.getItem('framesift.output.' + session.plan.id) ?? '' : '';
    group = next;
    marks = saved.marks;
    metadata.activate(next.name,next.images.flatMap(p=>p.galleryKey?[p.galleryKey]:[]));
    for (const image of next.images) {
      if (image.galleryKey && marks[image.id]) metadata.status(image.galleryKey, marks[image.id]!.decision);
    }
    tag.value = saved.label;
    undo.length = 0;
    if (position) {
      revisit = false;
      list = next.images;
      show(Math.max(0, list.findIndex(item => item.id === position)));
    } else home();
  }

  function reportConflict(error: Error): void {
    if (!/终审进度已更新|另一进程正在保存终审|终审版本不一致/.test(error.message)) throw error;
    conflict.hidden = false;
    conflict.textContent = '另一端已更新。本次修改未保存，点击「同步进度」后核对当前图片。';
  }

  async function perform(action: () => Promise<void>): Promise<void> {
    if (busy) throw new Error('请等待当前终审操作完成');
    busy = true;
    render();
    try { await action(); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      reportConflict(error);
    } finally { busy = false; render(); }
  }

  function load(inputs: ReviewInput[], label: string, requested: number): Promise<void> {
    return perform(async () => {
      info.textContent = '正在读取图片并去重…';
      const controller = new AbortController();
      loading = controller;
      control('cancel').hidden = false;
      try {
        const report = (i: number, total: number, unique: number) => {
          info.textContent = `正在读取 ${i} / ${total} 个文件 · 去重后 ${unique} 张`;
        };
        const split = label === 'my_set' && query<HTMLInputElement>(root, '#proof-split').checked;
        const next = requested < 0 ? await batches(inputs, split ? 'folders' : label, controller.signal, report) : sets;
        const position = Math.max(0, requested);
        const selected = await next[position]!.read(controller.signal, report);
        controller.signal.throwIfAborted();
        control('cancel').hidden = true;
        await switchGroup(selected, null);
        sets = next;
        activeIndex = position;
        groups.replaceChildren(...sets.map((g, i) => new Option(g.name + ' · ' + g.count + ' 项', String(i))));
        groups.title = selected.name;
      } catch (error) {
        if (error !== controller.signal.reason) throw error;
        app.notice('已取消导入，原队列保留。', 'info');
      } finally {
        groups.selectedIndex = activeIndex;
        loading = null;
        control('cancel').hidden = true;
      }
    });
  }

  async function fromGallery(items: GalleryItem[]): Promise<void> {
    app.go('review');
    await load(galleryInputs(items), 'gallery', -1);
  }

  async function fromFolder(files: LibraryFile[]): Promise<void> {
    app.go('review');
    const inputs = files.map(file => {
      if (!file.folder) throw new Error('外置图片缺少来源文件夹');
      return { path: file.folder + '/' + file.path, folder: file.folder, load: file.load };
    });
    await load(inputs, 'my_set', -1);
  }

  const begin = (next: Session) => perform(async () => {
    await switchGroup(next.group, next);
    sets = [];
    activeIndex = 0;
    groups.replaceChildren(new Option(next.plan.name + ' · ' + next.group.images.length + ' 张', '0'));
    groups.title = next.plan.sharedWorkspace ?? [...(next.plan.sources ?? []).map(s => s.name), ...next.plan.directories].join('\n');
    app.go('review');
  });
  const manager = planManager(app, begin);
  const plan = manager.create;
  const share = planShare(metadata,app, begin);
  control('share').onclick = () => share(session, marks, tag.value.trim());
  control('copy').onclick = () => run(app, async () => {
    if (!session?.plan.sharedWorkspace) return;
    await navigator.clipboard.writeText(JSON.stringify({ workspace: session.plan.sharedWorkspace, plan_id: session.plan.id }));
    app.notice('已复制 MCP plan_open 所需的工作区和计划 ID', 'ok');
  });
  control('edit').onclick = () => { if (session) manager.edit(session.plan.id); };
  control('refresh').onclick = () => run(app, async () => {
    if (session) await begin(await prepare(plansFor(app).find(p=>p.id===session!.plan.id) ?? session.plan, app));
  });
  function resumeLink():void{
  const recent = desktop ? latestPlan(app) : undefined;
  control('resume').hidden=!recent;
  if (recent) {
    const resume = control('resume');
    resume.hidden = false;
    resume.textContent = '继续上次计划 · ' + recent.name;
    resume.onclick = () => run(app, async () => {
      const latest=latestPlan(app);
      if(!latest)throw new Error('没有进行中的工作计划');
      await begin(await prepare(latest, app));
      rememberPlan(app, latest);
    });
  }
  }
  resumeLink();
  control('center').onclick=planCenter(app,begin,link,resumeLink);
  control('exclude').onclick=()=>run(app,async()=>{
    const picture=current();
    if(!session || !picture || session.plan.sharedWorkspace || !await confirmAction('仅从本计划移除 '+picture.path+'？保留原文件。'))return;
    const plan={...session.plan,excluded:[...new Set([...(session.plan.excluded??[]),picture.id])]};
    const next=await prepare(plan,app);
    await begin(next);rememberPlan(app,plan);resumeLink();
  });
  const overview = reviewGrid(item => {
    if (!group) return;
    revisit = false;
    list = group.images;
    show(list.indexOf(item));
  });
  control('browse').onclick = () => { if (group) overview(group.images, marks, ''); };
  control('approved').onclick = () => { if (group) overview(group.images, marks, '通过'); };
  control('plan').onclick = () => plan([], []);
  parent.oninput = render;
  control('locate').onclick = () => {
    const item = current();
    const file = item && session?.entries.get(item.id);
    if (file) run(app, () => native<void>('library_reveal', { directory: file.directory, key: file.key }));
  };
  control('choose').onclick = () => run(app, async () => {
    const path = await chooseDesktopDirectory('选择导出父目录');
    if (path) { parent.value = path; render(); }
  });
  control('start').onclick = () => desktop ? plan([], []) : control('folder').click();
  function chooseGallery(): void {
    const dialog = createDialog('proof-sources', '从图库选择');
    const content = element('div', 'panel-body stack', '');
    if (desktop) {
      const linked = button('proof-linked', '从图库分类或文件夹建计划', 'btn');
      linked.onclick = () => { dialog.close(); plan([], [...selected]); };
      content.append(linked);
    }
    const all = app.state.gallery;
    const choices = new Map(gallerySources(all).map(s => [s.id, s.items]));
    const label = app.project ? '工作区图库' : '本机图库';
    const send = button('proof-send-local', '快速终审所选图片', 'btn');
    const create = button('proof-create-plan', '用所选分类建计划', 'btn plum');
    create.hidden = !desktop;
    create.onclick = () => { dialog.close(); plan([], [...selected]); };
    const list = element('div', 'stack small', '');
    list.id = 'proof-choices';
    const selected = new Set<string>();
    const select = button('proof-select-all', '全选', 'table-link');
    const header = element('div', 'row spaced', '');
    header.append(element('strong', '', label + ' · ' + all.length + ' 张'), select);
    function update(): void {
      select.textContent = selected.size === choices.size && selected.size ? '取消全选' : '全选';
      create.disabled = send.disabled = !selected.size;
      send.textContent = '快速终审 · ' + [...selected].reduce((n, id) => n + choices.get(id)!.length, 0) + ' 张';
    }
    [...choices].forEach(([id, items], index) => {
      const check = element('input', '', '');
      check.type = 'checkbox';
      check.id = 'proof-source-' + index;
      check.value = id;
      check.onchange = () => {
        if (check.checked) selected.add(id);
        else selected.delete(id);
        update();
      };
      const row = element('label', 'check', '');
      row.append(check, element('span', 'grow', id === 'images' ? '图片裁剪' : items[0]!.source.name),
        element('span', 'mono muted', items.length + ' 张'));
      list.append(row);
    });
    select.onclick = () => {
      const include = selected.size !== choices.size;
      selected.clear();
      for (const check of list.querySelectorAll('input')) {
        check.checked = include;
        if (include) selected.add(check.value);
      }
      update();
    };
    update();
    send.onclick = () => {
      dialog.close();
      run(app, () => fromGallery([...selected].flatMap(id => choices.get(id)!)));
    };
    const actions = element('div', 'row wrap', '');
    actions.append(create, send);
    content.append(header, list, actions);
    dialog.append(content);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
  }
  control('library').onclick = control('pick').onclick = chooseGallery;
  control('crop').onclick = () => {
    const decisions = marks;
    crop(approved().map(item => ({ path: item.path.split('/').at(-1)!, load: async () => {
      const rect = decisions[item.id]?.crop;
      const blob = await item.read();
      return { path: item.path, blob: rect ? await cropPNG(blob, rect) : blob };
    } })));
  };
  control('sync').onclick = () => {
    const active = group;
    if(session?.plan.sharedWorkspace){
      const plan=session.plan;
      run(app,async()=>{await begin(await prepare(plan,app));});
    }else if (active) run(app, () => perform(() => switchGroup(active, session)));
  };
  groups.onchange = () => {
    groups.blur();
    run(app, () => load([], 'my_set', groups.selectedIndex));
  };
  for (const [name, picker] of [['open', files], ['folder', directory]] as const) {
    control(name).onclick = () => { picker.value = ''; picker.click(); };
    picker.onchange = () => {
      const selected = [...picker.files ?? []];
      if (selected.length) run(app, () => load(fileInputs(selected), 'my_set', -1));
    };
  }
  control('cancel').onclick = () => loading?.abort();
  tag.oninput = render;
  tag.onchange = () => {
    const active = group;
    if (active) run(app, async () => { await app.storage.saveReviewLabel(active, tag.value.trim()).catch(reportConflict); });
  };

  async function remember(active: Group, item: Picture, mark: Mark): Promise<void> {
    const before = marks[item.id] ?? null;
    await app.storage.saveMark(active, item.id, mark, tag.value.trim() || active.tag);
    undo.push({ item, before });
    if (undo.length > 30) undo.shift();
    marks = { ...marks, [item.id]: mark };
    if (item.galleryKey) metadata.status(item.galleryKey, mark.decision);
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
    if (item.galleryKey) metadata.status(item.galleryKey, before?.decision ?? '待审');
    undo.pop();
    if (!list.includes(item)) { list = active.images; revisit = false; }
    show(list.indexOf(item));
  }));

  const flag=query<HTMLSelectElement>(root,'#proof-flag');
  flag.onchange=()=>{if(flag.value) decide(flag.value as Mark['decision']);flag.value='';};
  function decide(decision: Mark['decision']): void {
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
    if (busy || !ready || event.button !== 0 || !event.isPrimary || animated) return;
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
    for (const image of active.images) if (image.galleryKey) metadata.status(image.galleryKey, '待审');
    marks = {};
    tag.value = active.tag;
    undo.length = 0;
    home();
  }));
  control('again').onclick = () => { revisit = true; list = failed(); show(0); };
  control('export').onclick = () => run(app, () => perform(async () => {
    const check = group ? await app.storage.checkReview(group) : null;
    const passed = approved();
    info.textContent = '正在导出通过项…';
    if (folderMode() && !parent.value.trim()) {
      const chosen = await chooseDesktopDirectory('选择导出父目录');
      if (!chosen) return;
      parent.value = chosen;
    }
    const path = folderMode() ? await exportPlan(session, passed, marks, tag.value, parent.value.trim(), check,
      (done, total) => { info.textContent = `正在导出 ${done} / ${total} 张…`; })
      : await exportImages(tag.value, passed, marks, projectName(app.project));
    if (session) localStorage.setItem('framesift.output.' + session.plan.id, parent.value.trim());
    if (folderMode() && path) {
      exported(app,{id:session?.plan.id??'',name:tag.value,path,count:passed.length,at:Date.now()});
      control('link-export').hidden = false;
      control('link-export').onclick = () => run(app, () => link(path));
      const target = control('last-export');
      target.hidden = false;
      target.title = path;
      target.onclick = () => run(app, () => native<void>('workspace_open', { directory: path, child: '' }));
    }
    if (!path) return app.notice('已取消终审导出', 'info');
    if (!desktop) return app.notice('已请求下载 ' + path, 'ok');
    const open = button('proof-reveal', '打开所在文件夹', 'btn');
    const directory = !folderMode() && passed.length >= target ? path.slice(0, path.lastIndexOf('\\')) : path;
    open.onclick = () => run(app, () => native<void>('workspace_open', { directory, child: '' }));
    app.notice('已导出 ' + passed.length + ' 张图片及可用的配对文本\n' + path, 'ok', open);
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
  return { plan, pickedPlan: manager.fromSelection, fromGallery, fromFolder, shortcut, busy: () => busy };
}
