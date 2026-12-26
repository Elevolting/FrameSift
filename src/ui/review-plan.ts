import { open } from '@tauri-apps/plugin-dialog';
import { folders, desktopLibrary } from '../core/library';
import { joinFile } from './gallery-location';
import { digest } from '../core/image-review';
import type { Decisions, Group, Picture } from '../core/image-review';
import { native } from '../core/runtime';
import { button, createDialog, element, query, run } from './common';
import type { App } from './common';

interface Plan { id: string; name: string; directories: string[] }
interface Entry { directory: string; key: string; id: string; caption: boolean }
export interface Session { plan: Plan; group: Group; entries: Map<string, Entry> }

function validPaths(paths: string[]): boolean {
  return Array.isArray(paths) && paths.length > 0 && paths.every(path => typeof path === 'string' && path.length > 0);
}

function recent(key: string): Plan[] {
  const plans: Plan[] = JSON.parse(localStorage.getItem(key) ?? '[]');
  if (!Array.isArray(plans) || plans.some(p => !p || typeof p.id !== 'string' || typeof p.name !== 'string'
    || !validPaths(p.directories))) throw new Error('本机终审计划列表格式无效');
  return plans;
}

async function prepare(plan: Plan): Promise<Session> {
  const entries = await native<Entry[]>('plan_list', { directories: plan.directories });
  if (!Array.isArray(entries) || !entries.length || entries.some(e => !e || typeof e.directory !== 'string' ||
    typeof e.key !== 'string' || typeof e.caption !== 'boolean' || !/^[a-f0-9]{64}$/.test(e.id))) throw new Error('终审计划文件列表无效');
  const images = entries.map(({ directory, key, id, caption }): Picture => {
    const read = async (text: boolean) => new Blob([await native<ArrayBuffer>('library_read', { directory, key, caption: text, expected: id })]);
    return { path: directory.replaceAll('\\', '/') + '/' + key, id, tier: '导入', tag: plan.name, animated: false,
      read: () => read(false), ...(caption ? { readCaption: () => read(true) } : {}) };
  });
  const scope = 'plan:' + plan.id;
  const key = await digest(new TextEncoder().encode(scope).buffer);
  return { plan, entries: new Map(entries.map(e => [e.id, e])), group: { key, scope, tag: plan.name, name: plan.name, images } };
}

export function planManager(app: App, begin: (session: Session) => Promise<void>) {
  const key = 'framesift.plans.' + (app.project?.id ?? 'local');
  const dialog = createDialog('plan', '终审工作计划');
  dialog.insertAdjacentHTML('beforeend', `
    <div class="panel-body stack">
      <label class="field">工作计划<select id="plan-recent"></select></label>
      <label class="field">计划名称<input id="plan-name" maxlength="90" placeholder="例如，第一轮精选"></label>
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
      <p class="muted">包含子目录内的全部散图。每个计划独立记录进度，同一路径只审一次。导出时自定义文件夹和保存位置。</p>
      <p role="status" id="plan-info"></p>
      <button class="btn plum" id="plan-start">开始终审</button>
    </div>`);
  const field = <T extends HTMLElement>(id: string) => query<T>(dialog, '#plan-' + id);
  const select = field<HTMLSelectElement>('recent');
  const name = field<HTMLInputElement>('name');
  const input = field<HTMLInputElement>('input');
  const info = field('info');
  const start = field<HTMLButtonElement>('start');
  const add = field<HTMLButtonElement>('add');
  const append = field<HTMLButtonElement>('append');
  const close = field<HTMLButtonElement>('close');
  let paths: string[] = [];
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
    const existing = !!select.value;
    select.disabled = close.disabled = working;
    field('sources').hidden = existing;
    for (const check of field('library').querySelectorAll('input')) {
      check.disabled = working || existing;
      check.checked = paths.some(p => p.toLowerCase() === check.value.toLowerCase());
    }
    name.disabled = add.disabled = input.disabled = append.disabled = existing || working;
    start.disabled = working || !name.value.trim() || (!paths.length && !input.value.trim());
    start.textContent = existing ? '继续终审' : '开始终审';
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
    const plan = saved.find(p => p.id === select.value);
    paths = plan?.directories ?? [];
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
  name.oninput = input.oninput = render;
  append.onclick = () => include([input.value]);
  input.onkeydown = event => { if (event.key === 'Enter') append.click(); };
  add.onclick = () => run(app, async () => {
    const directories = await open({ title: '选择终审来源，可多选或继续添加', directory: true, multiple: true });
    if (directories) include(directories);
  });
  start.onclick = () => run(app, async () => {
    if (!select.value && input.value.trim()) include([input.value]);
    const plan = saved.find(p => p.id === select.value) ?? { id: crypto.randomUUID(), name: name.value.trim(), directories: paths };
    working = true;
    render();
    info.textContent = '正在读取图片清单…';
    try {
      const session = await prepare(plan);
      localStorage.setItem(key, JSON.stringify([plan, ...saved.filter(p => p.id !== plan.id)]));
      await begin(session);
      dialog.close();
    } catch (error) {
      info.textContent = String(error);
    } finally {
      working = false;
      render();
    }
  });

  return (initial: string[]) => {
    libraryChoices();
    saved = recent(key);
    select.replaceChildren(new Option('新建计划', ''), ...saved.map(p => new Option(p.name + ' · ' + p.directories.length + ' 个目录', p.id)));
    choose();
    include(initial);
    dialog.showModal();
  };
}

export async function exportPlan(session: Session, approved: Picture[], marks: Decisions, name: string, directory: string): Promise<string> {
  if (!name.trim()) throw new Error('请填写导出文件夹名称');
  if (!directory) throw new Error('请先选择输出位置');
  const items = approved.map(picture => {
    const entry = session.entries.get(picture.id);
    if (!entry) throw new Error('图片已不在计划中，请重新打开计划');
    return { entry, crop: marks[picture.id]?.crop ?? null };
  });
  return native<string>('plan_export', { directory, name: name.trim(), items });
}
