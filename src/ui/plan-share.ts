import type { Meta } from './gallery-meta';
import { digest } from '../core/image-review';
import type { Decisions } from '../core/image-review';
import { codes } from '../core/shared-review';
import { chooseDesktopDirectory, native } from '../core/runtime';
import { button, createDialog, element, query } from './common';
import type { App } from './common';
import { readShared, rememberPlan } from './review-plan';
import type { Session } from './review-plan';

interface Summary { archived?:boolean; plan_id: string; name: string; total: number; accepted: number; rejected: number; pending: number }

async function publish(meta:Meta|null,workspace: string, session: Session, marks: Decisions, label: string,
  report: (value: string) => void): Promise<Session> {
  const id = crypto.randomUUID();
  const token = await native<string>('shared_begin', { workspace, id });
  try {
    const local: { id: string; key: string }[] = [];
    for (const [i, picture] of session.group.images.entries()) {
      if (session.entries.has(picture.id)) continue;
      report(`正在复制图库图片 ${i + 1} / ${session.group.images.length}`);
      const caption = picture.caption ? await picture.caption.text() : null;
      const header = JSON.stringify({ token, stem: picture.path.slice(0, -4), caption }) + '\n';
      const key = await native<string>('plan_append', await new Blob([header, await picture.read()]).arrayBuffer());
      local.push({ id: picture.id, key });
    }
    const scope = 'plan:' + id;
    const batch = await digest(new TextEncoder().encode(scope).buffer);
    const decisions = Object.fromEntries(Object.entries(marks).map(([key, mark]) => [key, { decision: codes[mark.decision], crop: mark.crop }]));
    await native<void>('shared_publish', { workspace, id, token, name: session.plan.name,
      local, linked: [...session.entries.values()],
      labels:meta ? Object.fromEntries(session.group.images.filter(p=>p.galleryKey).map(p=>[p.id,meta.get(p.galleryKey!)])) : {},
      change: { revision: 0, batch, marks: decisions, label } });
    return await readShared(workspace, id);
  } catch (error) {
    await native<void>('plan_cancel', { token });
    throw error;
  }
}

export function planShare(meta:Meta,app: App, begin: (session: Session) => Promise<void>) {
  const dialog = createDialog('shared', 'MCP 共享计划');
  dialog.insertAdjacentHTML('beforeend', `<div class="panel-body stack">
    <label class="field">本机共享工作区<input id="shared-workspace" placeholder="选择或粘贴工作区完整路径"></label>
    <div class="row wrap"><button id="shared-choose" class="btn">选择目录</button>
    <button id="shared-list" class="btn">读取共享计划</button></div>
    <div id="shared-plans" class="stack small"></div>
    <div class="section-divider"></div>
    <p id="shared-description"></p>
    <label class="check"><input type="checkbox" id="shared-labels">共享收藏、评分、标签和分组</label>
    <button class="btn plum" id="shared-publish">创建共享副本并切换</button>
    <p class="muted">仅写入本机所选工作区。首次共享会初始化工作区。图库图片和标注复制到共享目录，外置图片引用原路径。原计划独立保留。两端在共享副本上接续审核。</p>
    <p id="shared-info" role="status"></p>
  </div>`);
  const field = <T extends HTMLElement>(id: string) => query<T>(dialog, '#shared-' + id);
  const path = field<HTMLInputElement>('workspace');
  const info = field('info');
  const list = field('plans');
  const share = field<HTMLButtonElement>('publish');
  const saved = 'framesift.shared.workspace';
  let busy = false;
  function run(action: () => Promise<void>): void {
    if (busy) return;
    busy = true;
    info.textContent = '';
    path.disabled = true;
    for (const control of dialog.querySelectorAll('button')) control.disabled = true;
    void action().catch((error: Error) => { info.textContent = error.message; }).finally(() => {
      busy = false;
      path.disabled = false;
      for (const control of dialog.querySelectorAll('button')) control.disabled = control.dataset.archived==='true';
    });
  }
  async function start(session: Session): Promise<void> {
    await begin(session);
    rememberPlan(app, session.plan);
    localStorage.setItem(saved, path.value.trim());
    dialog.close();
  }
  async function load(): Promise<void> {
    list.replaceChildren();
    const workspace = path.value.trim();
    if (!workspace) throw new Error('请先选一个工作区');
    const result = await native<{ plans: Summary[] }>('shared_list', { workspace });
    if (!Array.isArray(result?.plans)) throw new Error('共享计划列表无效');
    if (!result.plans.length) info.textContent = '工作区还没有共享计划。';
    result.plans.forEach((p, i) => {
      if (typeof p.plan_id !== 'string' || typeof p.name !== 'string' || ![p.accepted, p.rejected, p.total, p.pending].every(Number.isSafeInteger)) {
        throw new Error('共享计划记录无效');
      }
      const row = element('div', 'row source-line', '');
      const open = button('shared-open-' + i, p.archived?'已归档':'接续审核', 'btn');
      open.dataset.archived=String(!!p.archived);
      open.disabled=!!p.archived;
      open.onclick = () => run(async () => start(await readShared(workspace, p.plan_id)));
      row.append(element('div', 'grow', `${p.name} · 共 ${p.total} 张 · 通过 ${p.accepted} · 拒绝 ${p.rejected} · 待审 ${p.pending}`), open);
      list.append(row);
    });
  }
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  path.oninput = () => { list.replaceChildren(); info.textContent = ''; };
  field('choose').onclick = () => run(async () => {
    const chosen = await chooseDesktopDirectory('选择 MCP 共享工作区');
    if (chosen) { list.replaceChildren(); path.value = chosen; }
  });
  field('list').onclick = () => run(load);
  return (session: Session | null, marks: Decisions, label: string) => {
    path.value = session?.plan.sharedWorkspace ?? (typeof app.project?.workspace === 'string' ? app.project.workspace : localStorage.getItem(saved) ?? '');
    list.replaceChildren();
    info.textContent = '';
    share.hidden = !session || !!session.plan.sharedWorkspace;
    field('labels').parentElement!.hidden=share.hidden;
    field<HTMLInputElement>('labels').checked=false;
    field('description').textContent = session?.plan.sharedWorkspace ? '当前共享计划 ID · ' + session.plan.id
      : session ? `共享「${session.plan.name}」的 ${session.group.images.length} 张图片、判定和裁框。` : '先打开工作计划即可共享，也可读取已有的 MCP 计划。';
    share.onclick = () => run(async () => {
      if (!session || !path.value.trim()) throw new Error('请选择工作区');
      await app.storage.checkReview(session.group);
      await start(await publish(field<HTMLInputElement>('labels').checked?meta:null,path.value.trim(), session, marks, label, message => { info.textContent = message; }));
    });
    dialog.showModal();
    if (path.value) run(load);
  };
}
