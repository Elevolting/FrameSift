import { open } from '@tauri-apps/plugin-dialog';
import { folders, desktopLibrary } from '../core/library';
import { joinFile } from './gallery-location';
import { gallerySources } from '../core/gallery-sources';
import type { Category } from '../core/gallery-sources';
import { frameStem, normalizeCaption, numbered } from '../core/exporter';
import { cropPNG, digest } from '../core/image-review';
import type { Decisions, Group, Picture } from '../core/image-review';
import { native } from '../core/runtime';
import { button, createDialog, element, query, run } from './common';
import type { App } from './common';

export interface PickedImages { ids: string[]; files: Entry[] }
export interface Plan { archived?: boolean; excluded?:string[]; updated?:number; picked?: PickedImages; sharedWorkspace?: string; id: string; name: string; directories: string[]; sources?: Category[] }
export interface Entry { asset?:string; version?:string; review?:string|null; directory: string; key: string; id: string; caption: boolean }
export interface Session { plan: Plan; group: Group; entries: Map<string, Entry> }

function validPaths(paths: string[]): boolean {
  return Array.isArray(paths) && paths.every(path => typeof path === 'string' && path.length > 0);
}

function validEntry(entry: Entry): boolean {
  return !!entry && typeof entry.directory === 'string' && typeof entry.key === 'string'
    && typeof entry.caption === 'boolean' && /^[a-f0-9]{64}$/.test(entry.id);
}

const cached=new WeakMap<App,string>();
export async function loadPlanList(app:App):Promise<void>{
  const data=await app.storage.readPlanList();
  cached.set(app,data??localStorage.getItem(recentKey(app))??'[]');
}
function recent(app:App): Plan[] {
  const plans: Plan[] = JSON.parse(cached.get(app) ?? '[]');
  if (!Array.isArray(plans) || plans.some(p => !p || typeof p.id !== 'string' || typeof p.name !== 'string'
    || !validPaths(p.directories) || (p.sources !== undefined && (!Array.isArray(p.sources) ||
      p.sources.some(s => !s || typeof s.id !== 'string' || typeof s.name !== 'string')))
    || (p.sharedWorkspace !== undefined && typeof p.sharedWorkspace !== 'string')
    || (p.picked !== undefined && (!p.picked || !validPaths(p.picked.ids) || !Array.isArray(p.picked.files)
      || !p.picked.files.every(validEntry) || !p.picked.ids.length && !p.picked.files.length))
    || (!p.directories.length && !p.sources?.length && !p.sharedWorkspace && !p.picked))) throw new Error('本机终审计划列表格式无效');
  return plans;
}

function diskImage(entry: Entry, id: string, tag: string): Picture {
  const { directory, key, caption } = entry;
  const read = async (text: boolean) => new Blob([await native<ArrayBuffer>('library_read', { directory, key, caption: text, expected: entry.id })]);
  return { galleryKey: entry.asset || entry.id, path: directory.replaceAll('\\', '/') + '/' + key, id, tier: '导入', tag, animated: false,
    read: () => read(false), ...(caption ? { readCaption: () => read(true) } : {}) };
}

interface Document { id: string; name: string; rows: { id: string; entry: Entry }[] }

export async function readShared(workspace: string, id: string): Promise<Session> {
  const doc = await native<Document>('shared_open', { workspace, id });
  if (doc?.id !== id || typeof doc.name !== 'string' || !Array.isArray(doc.rows) || !doc.rows.length
    || doc.rows.some(row => !row || typeof row.id !== 'string' || !row.entry || typeof row.entry.key !== 'string'
      || typeof row.entry.directory !== 'string' || typeof row.entry.id !== 'string' || typeof row.entry.caption !== 'boolean')) {
    throw new Error('共享计划清单无效');
  }
  const scope = 'plan:' + id;
  const key = await digest(new TextEncoder().encode(scope).buffer);
  const plan = { id, name: doc.name, sharedWorkspace: workspace, directories: [] };
  const images = doc.rows.map(row => diskImage(row.entry, row.id, doc.name));
  return { plan, entries: new Map(doc.rows.map(row => [row.id, row.entry])),
    group: { name: doc.name, tag: doc.name, scope, key, images, sharedWorkspace: workspace } };
}

export function latestPlan(app: App): Plan | undefined {
  return plansFor(app).find(p=>!p.archived);
}

function recentKey(app: App): string {
  return 'framesift.plans.' + (app.project?.id ?? 'local');
}

export function plansFor(app:App):Plan[]{return recent(app);}
export function savePlans(app:App,plans:Plan[]):void{
  const data=JSON.stringify(plans);
  cached.set(app,data);
  void app.storage.writePlanList(data).catch((e:Error)=>app.notice('保存计划清单失败 · '+e.message,'error'));
}

export function relocatePlans(app:App,before:string,after:string):void {
  const path=(value:string)=>{
    const v=value.replaceAll('/','\\');
    const low=v.toLowerCase();
    const src=before.toLowerCase();
    return low===src || low.startsWith(src+'\\') ? after+v.slice(before.length) : value;
  };
  const next=plansFor(app).map(p=>{
    if(p.sharedWorkspace) return p;
    const directories=p.directories.map(path);
    if(!p.picked) return {...p,directories};
    const files=p.picked.files.map(f=>{
      const full=joinFile(f.directory,f.key);
      const to=path(full);
      if(to===full) return f;
      const at=to.lastIndexOf('\\');
      return {...f,directory:to.slice(0,at+1),key:to.slice(at+1)};
    });
    return {...p,directories,picked:{...p.picked,files}};
  });
  savePlans(app,next);
}

export function rememberPlan(app: App, plan: Plan): void {
  savePlans(app,[{...plan,updated:Date.now()}, ...recent(app).filter(p => p.id !== plan.id)]);
}

export async function prepare(plan: Plan, app: App): Promise<Session> {
  if (plan.sharedWorkspace) return readShared(plan.sharedWorkspace, plan.id);
  const entries = plan.directories.length ? await native<Entry[]>('plan_list', { directories: plan.directories }) : [];
  if (!Array.isArray(entries) || !entries.every(validEntry)) throw new Error('终审计划文件列表无效');
  const explicit = plan.picked?.files.length ? await native<Entry[]>('refresh_entries',{files:plan.picked.files}) : [];
  if(!Array.isArray(explicit)||!explicit.every(validEntry)) throw new Error('所选图片清单无效');
  const unique=new Map<string,Entry>();
  for (const file of [...entries,...explicit]) {
    const review=file.version || file.id;
    unique.set(file.asset || file.id,{...file,review});
  }
  const omitted=new Set(plan.excluded);
  const fresh=[...unique.values()].filter(e=>!omitted.has(e.review!));
  const images = fresh.map(entry => ({...diskImage(entry, entry.review!, plan.name),legacy:entry.id}));
  const categories = new Map(gallerySources(app.state.gallery).map(s => [s.id, s]));
  const wanted = new Set(plan.picked?.ids ?? []);
  const selected = new Map(app.state.gallery.filter(item => wanted.has(item.id)).map(item => [item.id, item]));
  if (selected.size !== wanted.size) throw new Error('所选图库图片已移除，请恢复图片或修改计划来源。');
  const local: Picture[] = [];
  for (const source of plan.sources ?? []) {
    const category = categories.get(source.id);
    if (!category) throw new Error('图库中已找不到分类「' + source.name + '」，请恢复来源后继续。');
    for (const item of [...category.items].sort((a, b) => a.time - b.time || a.createdAt - b.createdAt)) selected.set(item.id, item);
  }
  for (const item of selected.values()) {
    const caption = normalizeCaption(item.trigger, item.caption);
    const signature = JSON.stringify([item.id, item.createdAt, caption, await digest(await item.png.arrayBuffer())]);
    const id = await digest(new TextEncoder().encode(signature).buffer);
    if(omitted.has(id)) continue;
    local.push({ galleryKey: item.id, id, path: frameStem(item) + '.png', tag: plan.name, tier: '导入', animated: false,
      read: async () => item.png, ...(caption ? { caption: new Blob([caption], { type: 'text/plain' }) } : {}) });
  }
  if (!local.length && !images.length) throw new Error('所选来源没有可审核的图片');
  const scope = 'plan:' + plan.id;
  const key = await digest(new TextEncoder().encode(scope).buffer);
  return { plan, entries: new Map(fresh.map(e => [e.review!, e])), group: { key, scope, tag: plan.name, name: plan.name, images: [...local, ...images] } };
}

export function planManager(app: App, begin: (session: Session) => Promise<void>) {
  const dialog = createDialog('plan', '终审工作计划');
  dialog.insertAdjacentHTML('beforeend', `
    <div class="panel-body stack">
      <label class="field">工作计划<select id="plan-recent"></select></label>
      <button class="btn" id="plan-append-picked" hidden></button>
      <label class="check" hidden><input id="plan-edit" type="checkbox">修改计划名称和来源，保留已有图片的审核进度</label>
      <label class="field">计划名称<input id="plan-name" maxlength="90" placeholder="例如，第一轮精选"></label>
      <div class="row spaced source-line" id="plan-picked" hidden><strong id="plan-picked-count"></strong>
        <button class="table-link" id="plan-picked-clear">移除这批</button></div>
      <div class="stack small" id="plan-gallery">
        <div class="row spaced"><strong>${app.project ? '工作区图库' : '本机图库'} · 视频与图片</strong>
          <button class="table-link" id="plan-all">全选</button></div>
        <div id="plan-videos"></div>
      </div>
      <div class="stack small" id="plan-sources">
        <strong>从图库勾选文件夹</strong>
        <div id="plan-library"></div>
      </div>
      <div class="stack small">
        <div class="row spaced"><strong>来源文件夹</strong><button class="btn" id="plan-add">选择文件夹（可多选）</button></div>
        <div class="row"><label class="field grow"><input id="plan-input" placeholder="粘贴文件夹的完整路径" aria-label="文件夹路径"></label>
          <button class="btn" id="plan-append">添加</button></div>
        <div id="plan-paths" class="stack small"></div>
      </div>
      <p class="muted">可单选或混选。继续计划时载入分类新增图片和目录中的散图。通过项统一导出到自定义文件夹。</p>
      <p role="status" id="plan-info"></p>
      <div class="row spaced plan-start-row"><span id="plan-summary" class="muted"></span><button class="btn plum" id="plan-start">开始终审</button></div>
    </div>`);
  const field = <T extends HTMLElement>(id: string) => query<T>(dialog, '#plan-' + id);
  const select = field<HTMLSelectElement>('recent');
  const edit = field<HTMLInputElement>('edit');
  edit.onchange = () => { if (edit.checked) render(); else choose(); };
  const name = field<HTMLInputElement>('name');
  const input = field<HTMLInputElement>('input');
  const info = field('info');
  const start = field<HTMLButtonElement>('start');
  const add = field<HTMLButtonElement>('add');
  const append = field<HTMLButtonElement>('append');
  const close = field<HTMLButtonElement>('close');
  let carried: PickedImages | undefined;
  const appendPicked = field<HTMLButtonElement>('append-picked');
  let picked: PickedImages | undefined;
  const clearPicked = field<HTMLButtonElement>('picked-clear');
  clearPicked.onclick = () => { picked = undefined; render(); };
  let paths: string[] = [];
  let sources: Category[] = [];
  let categories = gallerySources(app.state.gallery);
  const all = field<HTMLButtonElement>('all');
  function videoChoices(): void {
    categories = gallerySources(app.state.gallery);
    field('videos').replaceChildren(...categories.map(({ id, name, items }, i) => {
      const label = element('label', 'check', '');
      const check = element('input', '', '');
      check.type = 'checkbox';
      check.id = 'plan-video-' + i;
      check.value = id;
      check.onchange = () => {
        sources = check.checked ? [...sources, { id, name }] : sources.filter(s => s.id !== id);
        render();
      };
      label.title = name;
      label.append(check, element('span', 'grow', name), element('span', 'mono muted', items.length + ' 张'));
      return label;
    }));
  }
  all.onclick = () => {
    sources = sources.length === categories.length ? [] : categories.map(({ id, name }) => ({ id, name }));
    render();
  };
  let working = false;
  let saved: Plan[] = [];

  function libraryChoices(): void {
    const container = field('library');
    container.replaceChildren();
    const roots = folders();
    if (typeof app.project?.root === 'string') {
      for (const sub of ['captures', 'gallery']) roots.push(joinFile(app.project.root, sub));
    }
    if (typeof app.state.directory === 'string') roots.push(app.state.directory);
    if (!roots.length) container.append(element('p', 'muted', '图库还没有关联目录，可在下方选择文件夹。'));
    function option(id: string, path: string, title: string): HTMLLabelElement {
      const label = element('label', 'check grow', '');
      const check = element('input', '', '');
      check.type = 'checkbox';
      check.id = id;
      check.value = path;
      label.title = path;
      check.onchange = () => {
        if (check.checked) include([path]);
        else { paths = paths.filter(p => p.toLowerCase() !== path.toLowerCase()); render(); }
      };
      label.append(check, element('span', 'source-name', title));
      return label;
    }
    [...new Set(roots)].forEach((path, index) => {
      const row = element('div', 'row', '');
      const children = element('div', 'plan-child', '');
      children.hidden = true;
      const toggle = button('plan-expand-' + index, '选子目录', 'table-link');
      toggle.onclick = async () => {
        if (!children.hidden) {
          children.hidden = true;
          toggle.textContent = '选子目录';
          return;
        }
        toggle.disabled = true;
        try {
          const { files } = await desktopLibrary(path);
          const counts = new Map<string, number>();
          for (const file of files) {
            const parts = file.path.split('/');
            for (let end = 1; end < parts.length; end++) {
              const dir = parts.slice(0, end).join('/');
              counts.set(dir, (counts.get(dir) ?? 0) + 1);
            }
          }
          children.replaceChildren(...[...counts].map(([dir, count], j) =>
            option('plan-child-' + index + '-' + j, joinFile(path, dir), dir + ' · ' + count + ' 张')));
          if (!counts.size) children.append(element('p', 'muted', '没有包含图片的子目录'));
          toggle.textContent = '收起';
          render();
        } catch (error) {
          children.replaceChildren(element('p', 'error-text', String(error)));
        } finally {
          toggle.disabled = false;
          children.hidden = false;
        }
      };
      row.append(option('plan-root-' + index, path, path), toggle);
      container.append(row, children);
    });
  }

  function render(): void {
    const existing = !!select.value && !edit.checked;
    appendPicked.hidden = !existing || !carried || !!saved.find(p => p.id === select.value)?.sharedWorkspace;
    appendPicked.disabled = working;
    appendPicked.textContent = carried ? '追加本次所选 ' + (carried.ids.length + carried.files.length) + ' 张，保留判定' : '';
    edit.parentElement!.hidden = !select.value || !!saved.find(p => p.id === select.value)?.sharedWorkspace;
    edit.disabled = working;
    select.disabled = close.disabled = working;
    field('sources').hidden = existing;
    field('gallery').hidden = !categories.length || existing && !sources.length;
    all.hidden = existing;
    all.disabled = working;
    all.textContent = sources.length === categories.length ? '取消全选' : '全选';
    const ids = new Set(sources.map(s => s.id));
    for (const check of field('videos').querySelectorAll('input')) {
      check.checked = ids.has(check.value);
      check.disabled = existing || working;
      check.parentElement!.hidden = existing && !check.checked;
    }
    const count = categories.reduce((n, s) => n + (ids.has(s.id) ? s.items.length : 0), 0);
    const n = picked ? picked.ids.length + picked.files.length : 0;
    field('picked').hidden = !n;
    field('picked-count').textContent = `已选 ${n} 张图片 · 仅加入选中项，可另加分类和目录`;
    clearPicked.hidden = existing;
    clearPicked.disabled = working;
    field('summary').textContent = n ? `选中 ${n} 张 · 另选 ${sources.length} 类、${paths.length} 个目录`
      : `图库 ${sources.length} 类 · ${count} 张　文件夹 ${paths.length} 个`;
    for (const check of field('library').querySelectorAll('input')) {
      check.disabled = working || existing;
      check.checked = paths.some(p => p.toLowerCase() === check.value.toLowerCase());
    }
    name.disabled = add.disabled = input.disabled = append.disabled = existing || working;
    start.disabled = working || !name.value.trim() || (!existing && !n && !sources.length && !paths.length && !input.value.trim());
    start.textContent = existing ? '继续终审' : edit.checked ? '更新并继续终审' : '开始终审';
    const shared = saved.find(p => p.id === select.value)?.sharedWorkspace;
    if (shared) {
      field('summary').textContent = 'MCP 共享计划';
      field('paths').replaceChildren(element('p', 'source-line', shared));
      return;
    }
    field('paths').replaceChildren(...paths.map((path, i) => {
      const row = element('div', 'row source-line', '');
      const remove = button('plan-remove-' + i, '移除', 'table-link');
      remove.disabled = working;
      remove.hidden = existing;
      remove.onclick = () => { paths = paths.filter(p => p !== path); render(); };
      row.append(element('span', 'grow', path), remove);
      return row;
    }));
  }

  function choose(): void {
    edit.checked = false;
    const plan = saved.find(p => p.id === select.value);
    picked = plan ? plan.picked : carried;
    paths = plan?.directories ?? [];
    sources = plan?.sources ?? [];
    input.value = info.textContent = '';
    name.value = plan?.name ?? '终审计划 ' + (saved.length + 1);
    render();
  }

  function include(directories: string[]): void {
    for (const path of directories) {
      const value = path.trim().replace(/^"|"$/g, '').replaceAll('/', '\\').replace(/(.{3,})\\$/, '$1');
      if (value && !paths.some(p => p.toLowerCase() === value.toLowerCase())) paths = [...paths, value];
    }
    input.value = '';
    render();
  }
  dialog.oncancel = event => { if (working) event.preventDefault(); };
  select.onchange = choose;
  appendPicked.onclick = () => {
    if (!carried) return;
    const ids = [...new Set([...(picked?.ids ?? []), ...carried.ids])];
    const files = [...new Map([...(picked?.files ?? []), ...carried.files].map(f => [f.id, f])).values()];
    picked = { ids, files };
    edit.checked = true;
    render();
  };
  name.oninput = input.oninput = render;
  append.onclick = () => include([input.value]);
  input.onkeydown = event => { if (event.key === 'Enter') append.click(); };
  add.onclick = () => run(app, async () => {
    const directories = await open({ title: '选择终审来源，可多选或继续添加', directory: true, multiple: true });
    if (directories) include(directories);
  });
  start.onclick = () => run(app, async () => {
    if ((!select.value || edit.checked) && input.value.trim()) include([input.value]);
    const existing = saved.find(p => p.id === select.value);
    const plan = existing && !edit.checked ? existing : { ...(existing?.excluded ? {excluded:existing.excluded}:{}), id: existing?.id ?? crypto.randomUUID(), name: name.value.trim(), directories: paths, sources, ...(picked ? { picked } : {}) };
    working = true;
    render();
    info.textContent = '正在读取图片清单…';
    try {
      const session = await prepare(plan, app);
      await begin(session);
      rememberPlan(app, plan);
      dialog.close();
    } catch (error) {
      info.textContent = String(error);
    } finally {
      working = false;
      render();
    }
  });

  function openPlan(initial: string[], ids: string[], editing: string, picks: PickedImages | undefined): void {
    carried = picks;
    videoChoices();
    libraryChoices();
    saved = recent(app).filter(p=>!p.archived);
    select.replaceChildren(new Option('新建计划', ''), ...saved.map(p => new Option(p.sharedWorkspace ? p.name + ' · MCP 共享' : p.picked ? p.name + ' · 已选图片' : p.name + ' · ' + (p.sources?.length ?? 0) + ' 类 / ' + p.directories.length + ' 个目录', p.id)));
    select.value = editing;
    choose();
    if (editing) {
      edit.checked = true;
      render();
    } else {
      picked = picks;
      sources = categories.filter(s => ids.includes(s.id)).map(({ id, name }) => ({ id, name }));
      include(initial);
    }
    dialog.showModal();
    dialog.scrollTop = 0;
  }
  return {
    create: (paths: string[], ids: string[]) => openPlan(paths, ids, '', undefined),
    fromSelection: (picks: PickedImages) => openPlan([], [], '', picks),
    edit: (id: string) => openPlan([], [], id, undefined),
  };
}

export async function exportPlan(session: Session | null, approved: Picture[], marks: Decisions, name: string, directory: string,
  check: { workspace: string; scope: string; revision: number } | null,
  report: (done: number, total: number) => void): Promise<string> {
  if (!name.trim()) throw new Error('请填写导出文件夹名称');
  if (!directory) throw new Error('请先选择输出位置');
  const token = await native<string>('plan_begin', { directory, name: name.trim() });
  try {
    const items = [];
    for (const [index, picture] of approved.entries()) {
      report(index + 1, approved.length);
      const crop = marks[picture.id]?.crop ?? null;
      const entry = session?.entries.get(picture.id);
      if (entry) {
        items.push({ entry, crop });
        continue;
      }
      const original = await picture.read();
      const png = crop ? await cropPNG(original, crop) : original;
      const caption = picture.caption ? await picture.caption.text() : null;
      const stem = session ? picture.path.slice(0, -4) : numbered('FrameSift', index + 1);
      const header = JSON.stringify({ token, stem, caption }) + '\n';
      await native<void>('plan_append', await new Blob([header, png]).arrayBuffer());
    }
    return await native<string>('plan_export', { token, items, check });
  } catch (error) {
    await native<void>('plan_cancel', { token });
    throw error;
  }
}
