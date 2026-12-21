import { chooseDesktopDirectory, desktop, native } from '../core/runtime';
import { newProject, openProject } from '../core/project';
import type { Root } from '../core/project-files';
import type { PickerWindow } from '../core/types';
import type { App } from './common';
import { button, element, query, run } from './common';

const display = (root: Root) => typeof root === 'string' ? root : root.name;

export function projects(panel: HTMLElement, app: App): () => void {
  const picker = window as PickerWindow;
  const project = app.project;
  panel.innerHTML = `
    <header class="panel-head"><h2>项目工作区</h2><span id="project-counts" class="muted"></span></header>
    <div class="panel-body stack">
      <div class="directory-card stack small"><strong id="project-path"></strong>
        <p class="muted">${project ? '载入视频只记录来源。手动按 S 保存到 captures/，AI 接收后选「存入图库」写入 gallery/。移出记录不删除素材原件。'
          : '为每个训练集选择独立的空文件夹。已有本机图库会保留，切回后可继续使用。'}</p></div>
      <div class="row wrap">
        <button id="new-project" class="btn plum" type="button">新建工作区</button>
        <button id="open-project" class="btn" type="button">打开工作区</button>
        <button id="leave-project" class="btn" type="button">返回本机图库</button>
      </div>
      <div class="stack small" id="project-output">
        <h3>导出管理</h3>
        <p class="muted">在图库按视频、角色筛选，或在 AI 提取中选取已接收项。写入 dataset/ 生成 PNG、TXT、metadata.jsonl 和 dataset_config.toml，ZIP 单独保存在 exports/。</p>
        <div id="project-links" class="row wrap"></div>
      </div>
      <p class="muted">项目索引为 project.json。sources/ 只记录视频来源，references/ 保存参考图。审核进度按项目保存在本机。移动项目时请复制完整文件夹并保留源视频。</p>
      <div class="stack small"><h3>最近工作区</h3><div class="stack small" id="recent-projects"></div></div>
    </div>`;
  query(panel, '#project-path').textContent = project ? display(project.root) : '正在使用本机图库';
  query(panel, '#project-output').hidden = !project;
  query(panel, '#leave-project').hidden = !project;
  if (project && desktop) {
    for (const [child, label] of [['', '打开工作目录'], ['dataset', '数据集目录'], ['exports', 'ZIP 目录']] as const) {
      const link = button('reveal-' + (child || 'project'), label, 'btn');
      link.onclick = () => run(app, () => native<void>('workspace_open', { directory: project.root, child }));
      query(panel, '#project-links').append(link);
    }
  }
  let switching = false;
  async function switchTo(pick: () => Promise<Root | null>, create: boolean): Promise<void> {
    if (switching) return;
    if (app.busy()) throw new Error('采集、审核或写入尚未结束，请稍后再切换');
    if (!window.confirm('切换工作区将重新加载页面，未保存的选框和视频播放位置会丢失。继续吗？')) return;
    switching = true;
    panel.inert = true;
    try {
      const root = await pick();
      if (root === null) return;
      if (typeof root !== 'string' && await root.requestPermission({ mode: 'readwrite' }) !== 'granted') {
        throw new Error('需要工作目录读写权限');
      }
      if (create) await newProject(root);
      const next = await openProject(root);
      await Promise.all([next.getGallery(), next.getRoles()]);
      if (app.busy()) throw new Error('当前工作区仍在使用，请稍后重新打开');
      const recent = [root];
      for (const old of (await app.registry.projects())?.recent ?? []) {
        if (typeof old === 'string' && typeof root === 'string' ? old.toLowerCase() === root.toLowerCase()
          : typeof old !== 'string' && typeof root !== 'string' && await old.isSameEntry(root)) continue;
        recent.push(old);
      }
      await app.registry.setProjects({ active: root, recent: recent.slice(0, 6) });
      location.reload();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
      app.notice('已取消选择工作区', 'info');
    } finally { switching = false; panel.inert = false; }
  }

  for (const id of ['new-project', 'open-project']) {
    const control = query<HTMLButtonElement>(panel, '#' + id);
    control.disabled = !desktop && !picker.showDirectoryPicker;
    const create = id === 'new-project';
    control.onclick = () => run(app, () => switchTo(() => desktop
      ? chooseDesktopDirectory(create ? '新建工作区 · 请选择空文件夹' : '打开含 project.json 的文件夹')
      : picker.showDirectoryPicker!({ id: 'framesift-project', mode: 'readwrite' }), create));
  }
  query(panel, '#leave-project').onclick = () => run(app, async () => {
    if (switching || app.busy()) throw new Error('请等待当前任务结束');
    if (!window.confirm('关闭当前项目并重新加载本机图库？未保存的选框将丢失。')) return;
    const recent = (await app.registry.projects())?.recent ?? [];
    await app.registry.setProjects({ active: null, recent });
    location.reload();
  });
  return () => run(app, async () => {
    query(panel, '#project-counts').textContent = `${project ? project.sourceCount() + " 个视频 · " : ""}${app.state.roles.length} 个角色 · ${app.state.gallery.length} 张图片`;
    const recent = (await app.registry.projects())?.recent ?? [];
    const list = query(panel, '#recent-projects');
    list.replaceChildren(...recent.map((root, index) => {
      const link = button('recent-' + index, display(root), 'btn');
      link.onclick = () => run(app, () => switchTo(async () => root, false));
      return link;
    }));
    if (!recent.length) list.append(element('p', 'muted', '还没有打开过工作区'));
  });
}
