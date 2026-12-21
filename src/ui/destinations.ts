import { chooseDesktopDirectory, native } from '../core/runtime';
import { desktopPaths } from '../core/destinations';
import type { Destination } from '../core/destinations';
import type { Project } from '../core/project';
import type { PickerWindow } from '../core/types';
import type { App } from './common';
import { button, element, run } from './common';

const labels = { dataset: '训练集导出目录', exports: 'ZIP 导出目录', cache: '工作区缓存目录' } as const;

export function destinations(panel: HTMLElement, app: App, project: Project): () => Promise<void> {
  const { root, workspace } = project;
  const values = new Map<Destination, HTMLElement>();
  function reveal(id: string, title: string, path: () => Promise<string>): HTMLButtonElement {
    const open = button('reveal-' + id, title, 'btn');
    open.onclick = () => run(app, async () => {
      await native<void>('workspace_open', { directory: await path(), child: '' });
    });
    return open;
  }
  const location = element('div', 'row wrap', '');
  if (typeof workspace === 'string' && typeof root === 'string') {
    location.append(reveal('project', '打开工作区', async () => workspace));
    if (workspace !== root) location.append(reveal('data', '打开项目数据', async () => root));
  }
  panel.append(location);
  async function refresh(): Promise<void> {
    const paths = typeof root === 'string' ? await desktopPaths(root) : null;
    for (const [name, value] of values) {
      if (paths) value.textContent = paths[name];
      else {
        const handle = await app.storage.output(name);
        value.textContent = handle ? handle.name : (root as FileSystemDirectoryHandle).name + '/' + name;
      }
    }
  }

  async function change(name: Destination, action: 'select' | 'reset'): Promise<void> {
    if (app.busy()) throw new Error('请等待采集或导出完成再修改目录');
    panel.inert = true;
    try {
      if (typeof root === 'string') {
        const path = action === 'select' ? await chooseDesktopDirectory(labels[name]) : null;
        if (!path && action === 'select') return;
        const update = path ? { [name]: path } : { reset: name };
        await native('workspace_paths', { directory: root, update });
      } else if (action === 'reset') {
        await app.storage.resetOutput(name);
      } else {
        const picker = window as PickerWindow;
        if (!picker.showDirectoryPicker) throw new Error('当前浏览器不支持目录选择');
        const handle = await picker.showDirectoryPicker({ id: 'framesift-' + name, mode: 'readwrite' });
        await app.storage.setOutput(name, handle);
      }
      await refresh();
      app.notice(labels[name] + (name === 'cache' ? '已保存，重新载入视频后使用新缓存' : '已保存，下次导出时生效'), 'ok');
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
      app.notice('已取消选择目录', 'info');
    } finally { panel.inert = false; }
  }

  for (const name of ['dataset', 'exports', 'cache'] as const) {
    if (name === 'cache' && typeof root !== 'string') continue;
    const row = element('div', 'destination-row', '');
    const text = element('div', 'stack small', '');
    const value = element('span', 'muted', '');
    value.id = 'path-' + name;
    values.set(name, value);
    text.append(element('strong', '', labels[name]), value);
    const actions = element('div', 'row wrap', '');
    const select = button('choose-' + name, '选择', 'btn');
    const reset = button('reset-' + name, '恢复默认', 'btn');
    select.onclick = () => run(app, () => change(name, 'select'));
    reset.onclick = () => run(app, () => change(name, 'reset'));
    actions.append(select);
    if (typeof root === 'string') actions.append(reveal(name, '打开', () =>
      native<string>('workspace_destination', { directory: root, name })));
    actions.append(reset);
    row.append(text, actions);
    panel.append(row);
  }
  panel.append(element('p', 'muted', typeof root === 'string'
    ? '目录设置按项目保存在本机，与 MCP 共用。缓存仅用于视频预览、批量裁剪和 MCP 打包。更改位置不移动旧文件。'
    : '目录授权仅保存在本浏览器。浏览器自行管理视频缓存，无法指定磁盘缓存路径。'));
  return refresh;
}
