import './styles/tokens.css';
import './styles/layout.css';
import './styles/components.css';
import { brandLogo, installFavicon } from './brand/logo';
import { desktop, readDesktopDirectory } from './core/runtime';
import type { VideoInput } from './core/runtime';
import { ACTION_IDS, ACTIONS, createStorage, readConfig, readProtocol, readShortcuts } from './core/storage';
import type { AppState, Page } from './core/types';
import { element, errorText, query } from './ui/common';
import type { App } from './ui/common';
import { extract } from './ui/extract';
import { files } from './ui/files';
import { gallery } from './ui/gallery';
import { roleLibrary } from './ui/roles';
import { settings } from './ui/settings';
import { workbench } from './ui/workbench';

const PAGES: Readonly<Record<Page, string>> = { workbench: '手动取图', extract: 'AI 提取', gallery: '图库', files: '文件', settings: '设置' };
const pageIds = Object.keys(PAGES) as Page[];

async function start(root: HTMLElement): Promise<void> {
  installFavicon();
  root.innerHTML = `
    <header class="topbar"><div class="topbar-inner">
      <button type="button" id="brand" class="brand" aria-label="FrameSift 手动取图">${brandLogo}<span>FrameSift</span></button>
      <nav class="main-nav" aria-label="工作台导航">
        ${pageIds.map(page => `<button type="button" id="nav-${page}">${PAGES[page]}</button>`).join('')}
      </nav>
      <span class="header-state"><span></span>本地工作区</span>
    </div></header>
    <main class="workspace">
      ${pageIds.map(page => `<div id="page-${page}" hidden></div>`).join('')}
      <div class="startup muted" id="startup">正在打开本地工作区…</div>
    </main>
    <div class="notifications" id="notifications" aria-live="polite"></div>`;
  const startup = query(root, '#startup');
  const storage = await createStorage();
  const [roles, items, directory] = await Promise.all([storage.getRoles(), storage.getGallery(),
    desktop ? readDesktopDirectory() : storage.getDirectory()]);
  const state: AppState = { roles, gallery: items, directory: directory ?? null, protocol: readProtocol(), shortcuts: readShortcuts(),
    configs: { openai: readConfig('openai'), gemini: readConfig('gemini') } };
  const sources = new Map<string, VideoInput>();
  let current: Page = 'workbench';
  const page = (id: Page): HTMLElement => query(root, '#page-' + id);
  const nav = (id: Page): HTMLButtonElement => query(root, '#nav-' + id);
  const notifications = query(root, '#notifications');

  function notice(message: string, kind: 'ok' | 'error' | 'info'): void {
    const note = element('div', `notice notice-${kind}`, '');
    note.dataset.kind = kind;
    note.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const close = element('button', 'notice-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭通知');
    close.onclick = () => note.remove();
    note.append(element('p', '', message), close);
    notifications.prepend(note);
    if (kind !== 'error') window.setTimeout(() => note.remove(), 5500);
  }

  function go(target: Page): void {
    if (current === 'workbench' && target !== current) bench.pause();
    if (current === 'gallery' && target !== current) images.hide();
    for (const id of pageIds) {
      page(id).hidden = id !== target;
      if (id === target) nav(id).setAttribute('aria-current', 'page');
      else nav(id).removeAttribute('aria-current');
    }
    current = target;
    if (target === 'workbench') bench.refresh();
    if (target === 'extract') batch.refresh();
    if (target === 'gallery') images.show();
    if (target === 'files') fileStatus();
    if (target === 'settings') keySettings();
    window.scrollTo(0, 0);
  }

  const app: App = {
    state, storage, go, notice,
    async refreshRoles() {
      state.roles = await storage.getRoles();
      bench.refresh();
      batch.refresh();
    },
    async saveGallery(list) {
      await storage.writeGallery(list);
      await app.refreshGallery();
    },
    async refreshGallery() {
      state.gallery = await storage.getGallery();
      images.refresh();
    },
    async openSource(source, time) {
      go('workbench');
      const file = sources.get(source.id);
      if (file) await bench.load(file, time);
      else {
        notice(`请选择原视频「${source.name}」以返回对应帧。`, 'info');
        await bench.chooseSource({ source, time });
      }
    },
  };

  const rolesDialog = roleLibrary(app);
  const bench = workbench(page('workbench'), app, selected => {
    if (selected) sources.set(selected.info.id, selected.input);
    batch.setSource(selected);
  });
  const batch = extract(page('extract'), app, rolesDialog);
  const images = gallery(page('gallery'), app);
  const fileStatus = files(page('files'), app);
  const keySettings = settings(page('settings'), app);
  for (const id of pageIds) nav(id).onclick = () => go(id);
  query<HTMLButtonElement>(root, '#brand').onclick = () => go('workbench');

  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
      || (current !== 'workbench' && current !== 'extract') || document.querySelector('dialog[open]')) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input,textarea,select,[role="textbox"]'))) return;
    const dispatch = current === 'workbench' ? bench.shortcut : batch.shortcut;
    const scope = current === 'workbench' ? '手动取图' : 'AI 提取';
    const action = ACTION_IDS.find(id => state.shortcuts[id] === event.code && ACTIONS[id].scope === scope);
    if (!action) {
      if (event.code === 'Space' && target instanceof HTMLElement
        && target.closest('#save-frame, #save-matches')) event.preventDefault();
      return;
    }
    event.preventDefault();
    if (!event.repeat) dispatch(action);
  });

  startup.remove();
  go('workbench');
}

const root = query(document, '#app');
void start(root).catch((error: Error) => {
  root.replaceChildren(element('p', 'startup error-text', `FrameSift 无法启动：${errorText(error)}`));
});
