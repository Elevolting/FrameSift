import { chooseDesktopDirectory, desktop } from '../core/runtime';
import { destinations } from './destinations';
import { openProject } from '../core/project';
import type { Root } from '../core/project-files';
import type { PickerWindow } from '../core/types';
import type { App } from './common';
import { confirmAction, button, element, query, run } from './common';

const display = (root: Root) => typeof root === 'string' ? root : root.name;

export function projects(panel: HTMLElement, app: App): () => void {
  const picker = window as PickerWindow;
  const project = app.project;
  panel.innerHTML = `
    <header class="panel-head"><h2>项目工作区</h2><span id="project-counts" class="muted"></span></header>
    <div class="panel-body stack">
      <div class="directory-card stack small"><strong id="project-path"></strong>
        <p class="muted">${project ? '载入视频只记录来源。手动按 S 保存到 captures/，AI 接收后选「存入图库」写入 gallery/。移出记录不删除素材原件。'
          : '可直接选择已有视频的文件夹。首次使用非空目录时，项目数据单独存入 .framesift/，原素材保持不变。'}</p></div>
      <div class="row wrap">
        <button id="open-project" class="btn plum" type="button">选择工作区</button>
        <button id="leave-project" class="btn" type="button">返回本机图库</button>
      </div>
      <div class="stack small" id="project-output">
        <h3>目录设置</h3>
        <p class="muted" id="project-data"></p>
        <div id="project-links" class="stack"></div>
      </div>
      <p class="muted">项目索引为 project.json。sources/ 只记录视频来源，references/ 保存参考图。审核进度按项目保存在本机。移动项目时请复制完整文件夹并保留源视频。</p>
      <div class="stack small"><h3>最近工作区</h3><div class="stack small" id="recent-projects"></div></div>
    </div>`;
  query(panel, '#project-path').textContent = project ? display(project.workspace) : '正在使用本机图库';
  query(panel, '#project-output').hidden = !project;
  query(panel, '#leave-project').hidden = !project;
  if (project) query(panel, '#project-data').textContent = '项目索引与原图 · ' + display(project.root);
  const refreshPaths = project ? destinations(query(panel, '#project-links'), app, project) : null;
  let switching = false;
  async function switchTo(pick: () => Promise<Root | null>, create: boolean): Promise<void> {
    if (switching) return;
    if (app.busy()) throw new Error('采集、审核或写入尚未结束，请稍后再切换');
    if (!await confirmAction('选择工作区后将重新加载页面，未保存的选框和播放位置会丢失。非空素材目录会使用独立的 .framesift 子目录。继续吗？')) return;
    switching = true;
    panel.inert = true;
    try {
      const root = await pick();
      if (root === null) return;
      if (typeof root !== 'string' && await root.requestPermission({ mode: 'readwrite' }) !== 'granted') {
        throw new Error('需要工作目录读写权限');
      }
      const next = await openProject(root, create);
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

  const choose = query<HTMLButtonElement>(panel, '#open-project');
  choose.disabled = !desktop && !picker.showDirectoryPicker;
  choose.onclick = () => run(app, () => switchTo(() => desktop
    ? chooseDesktopDirectory('选择工作区 · 可选已有素材文件夹')
    : picker.showDirectoryPicker!({ id: 'framesift-project', mode: 'readwrite' }), true));
  query(panel, '#leave-project').onclick = () => run(app, async () => {
    if (switching || app.busy()) throw new Error('请等待当前任务结束');
    if (!await confirmAction('关闭当前项目并重新加载本机图库？未保存的选框将丢失。')) return;
    const recent = (await app.registry.projects())?.recent ?? [];
    await app.registry.setProjects({ active: null, recent });
    location.reload();
  });
  return () => run(app, async () => {
    query(panel, '#project-counts').textContent = `${project ? project.sourceCount() + " 个视频 · " : ""}${app.state.roles.length} 个角色 · ${app.state.gallery.length} 张图片`;
    await refreshPaths?.();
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
