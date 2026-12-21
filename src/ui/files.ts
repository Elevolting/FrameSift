import { projects } from './projects';
import { icon } from '../brand/logo';
import { chooseDesktopDirectory, desktop, saveDesktopDirectory } from '../core/runtime';
import type { PickerWindow } from '../core/types';
import type { App } from './common';
import { query, run, sectionHeading } from './common';

export function files(root: HTMLElement, app: App) {
  root.innerHTML = `
    ${sectionHeading('文件', '管理项目、原图和训练集导出位置。')}
    <div class="project-layout">
    <section class="panel" id="project-panel"></section>
    <section class="panel narrow-panel" id="legacy-output">
      <header class="panel-head"><h2>本机图库 · 输出目录</h2>${icon('folder')}</header>
      <div class="panel-body stack">
        <div class="directory-card"><div class="empty-icon">${icon('folder')}</div>
          <div class="stack small"><strong id="folder-name">尚未选择目录</strong><span class="muted" id="folder-status"></span></div></div>
        <div class="row wrap"><button class="btn plum" type="button" id="choose-folder">${icon('folder')}选择目录</button>
          <button class="btn" type="button" id="reauthorize-folder">重新授权</button>
          <button class="btn" type="button" id="reset-folder">重置</button></div>
        <p class="muted">${desktop ? '手动保存和 AI 提取页的「写入目录」会按角色写入子目录。' : '手动保存和「写入目录」会按角色写入子目录。'}每张 PNG 附同名 TXT，重名时追加编号。</p>
        <p class="muted">目录和 ZIP 导出均包含 <code>metadata.jsonl</code> 与按角色平衡重复次数的 <code>dataset_config.toml</code>。ZIP 导出含 10 个及以上镜头组时，按组分入 <code>train/</code> 和 <code>val/</code>。</p>
      </div>
    </section></div>`;
  const showProjects = projects(query(root, '#project-panel'), app);
  query(root, '#legacy-output').hidden = !!app.project;
  const choose = query<HTMLButtonElement>(root, '#choose-folder');
  const grant = query<HTMLButtonElement>(root, '#reauthorize-folder');
  grant.hidden = desktop;
  const reset = query<HTMLButtonElement>(root, '#reset-folder');
  const status = query(root, '#folder-status');
  const picker = window as PickerWindow;
  let operation = false;
  let check = 0;

  async function refresh(): Promise<void> {
    const expected = ++check;
    const selected = app.state.directory;
    query(root, '#folder-name').textContent = typeof selected === 'string' ? selected : selected?.name ?? '尚未选择目录';
    choose.disabled = (!desktop && !picker.showDirectoryPicker) || operation;
    reset.disabled = !selected || operation;
    grant.disabled = !selected || operation;
    if (desktop) {
      status.textContent = selected ? '已记住本地路径' : '请选择输出目录';
    } else if (!picker.showDirectoryPicker) {
      status.textContent = '当前浏览器不提供本地目录写入，可使用 ZIP 导出。';
    } else if (!selected) {
      status.textContent = '未授权';
    } else if (typeof selected !== 'string') {
      status.textContent = '正在检查写入权限…';
      const permission = await selected.queryPermission({ mode: 'readwrite' });
      if (expected !== check) return;
      status.textContent = permission === 'granted' ? '已授权写入' : '需要授权写入';
      grant.disabled = permission === 'granted' || operation;
    }
  }

  async function chooseFolder(): Promise<void> {
    if (operation) return;
    operation = true;
    try {
      if (desktop) {
        const directory = await chooseDesktopDirectory('选择数据集输出目录');
        if (directory !== null) {
          saveDesktopDirectory(directory);
          app.state.directory = directory;
        }
        return;
      }
      if (!picker.showDirectoryPicker) throw new Error('当前浏览器不提供本地目录写入');
      const directory = await picker.showDirectoryPicker({ id: 'framesift-dataset', mode: 'readwrite' });
      await app.storage.putDirectory(directory);
      app.state.directory = directory;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
      app.notice('目录选择已取消', 'info');
    } finally {
      operation = false;
      await refresh();
    }
  }

  choose.onclick = () => run(app, chooseFolder);
  grant.onclick = () => run(app, async () => {
    const directory = app.state.directory;
    if (!directory || typeof directory === 'string' || operation) return;
    operation = true;
    try {
      const permission = await directory.requestPermission({ mode: 'readwrite' });
      if (permission !== 'granted') app.notice('目录写入权限未授予', 'info');
    } finally {
      operation = false;
      await refresh();
    }
  });
  reset.onclick = () => run(app, async () => {
    if (operation) return;
    operation = true;
    try {
      if (desktop) saveDesktopDirectory(null);
      else await app.storage.resetDirectory();
      app.state.directory = null;
      app.notice('已重置保存目录', 'ok');
    } finally {
      operation = false;
      await refresh();
    }
  });
  return () => { showProjects(); if (!app.project) run(app, refresh); };
}
