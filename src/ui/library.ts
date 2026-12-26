import { inspectImage } from './inspection';
import { captionEditor, ref } from './dataset';
import { actions, previewKeys, recycled } from './gallery-actions';
import { folderManager } from './folder-manager';
import type { Desk } from './gallery-desk';
import { assetKey, assetName } from './gallery-meta';
import { folderDialog, folderUndo } from './gallery-folders';
import { galleryScroll } from './gallery-scroll';
import { gallerySelection, confirmRemoval } from './gallery-selection';
import { gallerySources } from '../core/gallery-sources';
import { galleryThumbs } from './gallery-thumbs';
import { icon } from '../brand/logo';
import { browserLibrary, desktopLibrary, folders, remember } from '../core/library';
import type { Library, LibraryFile } from '../core/library';
import { chooseDesktopDirectory, desktop, native, saveDesktopDirectory } from '../core/runtime';
import { digestFromBlob, joinFile } from './gallery-location';
import { confirmAction, blobImage, button, clearURLs, createDialog, element, query, run } from './common';
import type { PickedImages } from './review-plan';
import type { Directory } from '../core/types';
import type { App } from './common';

const PAGE_SIZE = 48;

export function library(root: HTMLElement, app: App, refresh: () => void,
  review: (files: LibraryFile[]) => Promise<void>, plan: (paths: string[], ids: string[]) => void,
  pickedPlan: (images: PickedImages) => void, crop: (files: LibraryFile[]) => void, desk: Desk) {
  const sidebar = query(root, '#library-side');
  const local = query(root, '#gallery-local');
  const panel = query(root, '#library-panel');
  sidebar.innerHTML = `
    <header class="panel-head wrap"><h2>图库来源</h2>
      <div class="row wrap"><button class="btn" id="library-add">${icon('folder')}添加文件夹</button>
        <button class="btn" id="library-new" title="新建文件夹 (Ctrl+Shift+N)" ${desktop ? '' : 'hidden'}>新建文件夹</button></div>
    </header>
    <input id="library-picker" type="file" webkitdirectory multiple hidden>
    <div class="library-body">
      <label class="field"><input type="search" id="library-find" placeholder="搜索来源或文件夹" aria-label="搜索来源或文件夹"></label>
      <div class="row wrap" id="folder-tools" hidden>
        <button class="btn" id="folders-hidden" hidden></button><button class="btn plum" id="folders-plan">建计划</button><button class="btn" id="folders-clear">取消选择</button>
        <button class="btn" id="folders-rename">重命名</button><button class="btn" id="folders-unlink" title="移除顶层入口，保留磁盘文件">取消关联</button>
        <button class="btn batch-remove" id="folders-recycle">回收文件夹</button>
      </div>
      <div id="library-list"></div>
    </div>`;
  panel.innerHTML = `
    <header class="panel-head wrap">
      <button class="btn" id="library-up" hidden>上一级</button>
      <strong class="truncate grow" id="library-path"></strong>
      <div class="row wrap">
        <button class="btn" id="library-plan" ${desktop ? '' : 'hidden'} title="加入当前目录和所有子目录中的图片">新建终审计划</button>
        <button class="btn" id="library-open">打开目录</button>
        <button class="btn" id="library-reload">刷新</button>
        <button class="btn" id="library-forget" title="只移除图库中的入口，保留原文件">移除入口</button>
      </div>
    </header>
    <div class="panel-head wrap">
      <label class="field grow"><input type="search" id="library-filter" placeholder="按文件名或子目录筛选" aria-label="按文件名或子目录筛选"></label>
      <div class="row wrap">
        <span class="mono muted" id="library-total"></span>
        <button class="btn" id="library-crop">${icon('sparkle')}AI 裁剪</button>
        <button class="btn plum" id="library-review">快速终审</button>
      </div>
    </div>
    <div class="masonry" id="library-grid"></div>
    <footer class="panel-foot gallery-pagination muted" id="library-progress" hidden></footer>`;
  const field = <T extends HTMLElement>(id: string) => query<T>(root, '#library-' + id);
  const list = field('list');
  const find = field<HTMLInputElement>('find');
  const filter = field<HTMLInputElement>('filter');
  const grid = field('grid');
  const planButton = field<HTMLButtonElement>('plan');
  const selection = desktop ? gallerySelection<LibraryFile>(desk, app, 'library', grid, '批量回收', recycleBatch, amount => {
    planButton.textContent = amount ? `用所选 ${amount} 张建计划` : '新建终审计划';
    planButton.title = amount ? '仅加入选中的图片' : filter.value.trim() ? '请先选择筛选结果中的图片' : '加入当前目录和所有子目录中的图片';
    planButton.disabled = !amount && (!!filter.value.trim() || desk.view.filtered());
  }) : null;
  const pagination = galleryScroll(field('progress'), () => run(app, () => append(PAGE_SIZE)));
  const picker = field<HTMLInputElement>('picker');
  const proof = field<HTMLButtonElement>('review');
  const ai = field<HTMLButtonElement>('crop');
  const modal = createDialog('library-preview', '图片预览');
  const body = element('div', 'panel-body stack', '');
  modal.append(body);
  const thumbs = galleryThumbs();
  const previewURLs: string[] = [];
  const browser = new Map<string, Library>();
  const localLabel = app.project ? '工作区图库' : '本机图库';
  const checked = new Set<string>();
  let paths = desktop ? folders() : [];
  let current = '';
  let subfolder = '';
  let source = '';
  let selected: Library | null = null;
  let files: LibraryFile[] = [];
  let generation = 0;
  let shown = 0;
  let active = false;
  let previewIndex = -1;
  let previewRequest = 0;
  let returnY = 0;
  let returnCount = 0;
  const key = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  function snapshot() { return {current,subfolder,source,y:scrollY,shown,filter:filter.value}; }
  type Location = ReturnType<typeof snapshot>;
  const back:Location[]=[];
  const forward:Location[]=[];
  const backButton=query<HTMLButtonElement>(root,'#desk-back');
  const nextButton=query<HTMLButtonElement>(root,'#desk-forward');
  function buttons():void {backButton.disabled=!back.length;nextButton.disabled=!forward.length;}
  function record():void { back.push(snapshot()); if(back.length>50) back.shift(); forward.length=0; buttons(); }
  function travel(from:Location[],to:Location[]):void {
    const entry=from.pop();
    if(!entry) return;
    to.push(snapshot());
    buttons();
    if(!entry.current) { showLocal(entry.source); requestAnimationFrame(()=>window.scrollTo(0,entry.y)); }
    else run(app,()=>open(entry.current,entry.subfolder,entry));
  }
  backButton.onclick=()=>travel(back,forward);
  nextButton.onclick=()=>travel(forward,back);
  buttons();
  const manager = desktop ? folderManager(app,root,desk,{
    roots:()=>paths,
    plan:directories=>plan(directories,[]),
    create:dir=>newFolder(dir),
    reload,
    change:changeRoots,
    unlink:entries=>{
      paths=paths.filter(p=>!entries.includes(p));
      remember(paths);
      if(entries.includes(current)) showLocal('');
      else renderList();
      for (const trail of [back,forward]) {
        for(let i=trail.length-1;i>=0;i--) if(entries.includes(trail[i]!.current)) trail.splice(i,1);
      }
      buttons();
    },
  }) : null;

  async function changeRoots(before:string[],after:string[]):Promise<void> {
    const match=(path:string)=>before.findIndex(p=>key(p)===key(path)||key(path).startsWith(key(p)+'\\'));
    const replace=(path:string)=>{
      const i=match(path);
      return i<0?path:after[i]?after[i]+path.slice(before[i]!.length):'';
    };
    const next=replace(currentPath());
    const base=replace(current);
    paths=[...new Set([...paths.map(replace).filter(Boolean),...(!before.length?after:[])])];
    remember(paths);
    for(const trail of [back,forward]) {
      for (let i=trail.length-1;i>=0;i--) {
        const entry=trail[i]!;
        if(match(joinFile(entry.current,entry.subfolder))>=0) trail.splice(i,1);
      }
    }
    buttons();
    if (!base || !paths.includes(base)) {
      if (current) showLocal(''); else renderList();
    } else {
      const child=next?next.slice(key(base).length+1).replaceAll('\\','/'):'';
      await open(base,child);
    }
  }

  function redraw():void {
    if (!current) refresh();
    else if (selected) renderFiles(Math.max(shown,PAGE_SIZE));
  }
  async function reload():Promise<void> {
    if (current) await open(current,subfolder,snapshot());
    else refresh();
  }

  function showLocal(id: string): void {
    generation++;
    current = '';
    subfolder = '';
    selected = null;
    source = id;
    clear();
    refresh();
  }

  let imageCount = 0;
  function updatePlan(amount: number): void {
    imageCount = amount;
    query(root, '#gallery-plan').textContent = amount ? `用所选 ${amount} 张建计划`
      : checked.size ? `用所选 ${checked.size} 类建计划` : '新建终审计划';
  }

  function createPlan(): void {
    plan([], checked.size ? [...checked] : source ? [source] : []);
  }

  function renderList(): void {
    local.hidden = !!current;
    panel.hidden = !current;
    field('up').hidden = !subfolder;
    field('forget').hidden = !!subfolder;
    const keyword = find.value.trim().toLowerCase();
    manager?.reset();
    list.replaceChildren();
    function entry(id: string, label: string, count: string, chosen: boolean, select: () => void): HTMLButtonElement {
      const action = button('library-' + id, '', 'source-entry');
      action.title = label;
      action.setAttribute('aria-pressed', String(chosen));
      action.append(element('span', 'source-name', label), element('span', 'mono muted', count));
      action.onclick = () => { record(); select(); window.scrollTo(0, 0); };
      list.append(action);
      return action;
    }
    entry('home', localLabel, String(app.state.gallery.length), !current && !source, () => showLocal(''));
    list.append(element('h3', '', '外置文件夹'));
    paths.forEach((path, i) => {
      if (path.toLowerCase().includes(keyword)) {
        const node = entry('folder-' + i, path.split(/[\\/]/).filter(Boolean).at(-1) || path, '›', current === path && !subfolder, () => run(app, () => open(path, '')));
        node.title = path;
        manager?.attach(node,path);
      }
      if (path !== current || !selected) return;
      const groups = new Map<string, number>(selected.folders.map(name => [name, 0]));
      for (const file of selected.files) {
        const part = file.path.split('/');
        for (let depth = 1; depth < part.length; depth++) {
          const key = part.slice(0, depth).join('/');
          groups.set(key, (groups.get(key) ?? 0) + 1);
        }
      }
      [...groups].forEach(([name, n], j) => {
        if (!name.toLowerCase().includes(keyword)) return;
        const parts = name.split('/');
        const parent = parts.slice(0, -1).join('/');
        if (parent && !keyword && subfolder !== parent && !subfolder.startsWith(parent + '/')) return;
        entry('child-' + j, name, String(n), name === subfolder, () => {
          navigate(name);
        });
        const node = list.lastElementChild as HTMLElement;
        node.style.paddingLeft = Math.min(60, 8 + parts.length * 14) + 'px';
        if (!keyword) query(node, '.source-name').textContent = parts.at(-1)!;
        manager?.attach(node as HTMLButtonElement,joinFile(path,name));
      });
    });
    manager?.update();
    if (!paths.length) list.append(element('p', 'muted', desktop ? '关联原目录，添加时不复制图片。' : '仅在本次打开期间可用。'));
    const sources = gallerySources(app.state.gallery);
    const heading = element('div', 'row spaced', '');
    const create = button('library-create-plan', '新建终审计划', 'table-link');
    create.hidden = !desktop || !sources.length;
    const update = () => {
      create.textContent = checked.size ? `建计划 · ${checked.size} 类` : '新建终审计划';
      updatePlan(imageCount);
    };
    for (const id of checked) if (!sources.some(s => s.id === id)) checked.delete(id);
    create.onclick = createPlan;
    update();
    heading.append(element('h3', '', '视频与图片'), create);
    list.append(heading);
    sources.forEach(({ id, name, items }, i) => {
      if (!name.toLowerCase().includes(keyword)) return;
      const action = entry('source-' + i, name, String(items.length), !current && source === id, () => showLocal(id));
      if (!desktop) return;
      const row = element('div', 'row gallery-source', '');
      const check = element('input', '', '');
      check.type = 'checkbox';
      check.id = 'library-check-' + i;
      check.setAttribute('aria-label', '加入终审计划 · ' + name);
      check.title = '勾选加入终审计划';
      check.checked = checked.has(id);
      check.onchange = () => {
        if (check.checked) checked.add(id);
        else checked.delete(id);
        update();
      };
      action.replaceWith(row);
      row.append(check, action);
    });
  }

  function clear(): void {
    pagination.pause();
    grid.style.removeProperty('min-height');
    thumbs.reset();
    loadingPage=null;
    grid.replaceChildren();
    selection?.reset([]);
    shown = 0;
    files = [];
  }

  function reveal(file: LibraryFile, id: string): HTMLButtonElement {
    const action = button(id, '定位文件', 'table-link');
    action.hidden = !desktop;
    action.onclick = () => run(app, () => native<void>('library_reveal', { directory: current, key: file.path }));
    return action;
  }

  function recycle(file: LibraryFile, id: string, expected: () => Promise<string>): HTMLButtonElement {
    const action = button(id, '删除文件', 'table-link gallery-delete');
    action.hidden = !desktop;
    const directory = current;
    const token = generation;
    action.onclick = () => run(app, async () => {
      if (!await confirmAction('将这张图片移入 Windows 回收站？配对 TXT 会保留。\n' + joinFile(directory, file.path))) return;
      const index=modal.open?files.indexOf(file):-1;
      if (modal.open) modal.close();
      await native<void>('gallery_recycle', { directory, key: file.path, hash: await expected() });
      desk.remove([assetKey(file)]);
      if (token === generation && selected) {
        selected = { ...selected, files: selected.files.filter(entry => entry.path !== file.path) };
        renderList();
        renderFiles(Math.max(PAGE_SIZE, shown));
        if(index>=0 && files.length)previewFile(Math.min(index,files.length-1),generation);
      }
      recycled(app,'已移入回收站 · '+file.path);
    });
    return action;
  }

  async function recycleBatch(chosen: readonly LibraryFile[]): Promise<void> {
    const directory = current;
    const token = generation;
    const entries = chosen.map(file => {
      if (!file.stamp) throw new Error('图片缺少目录版本信息，请刷新后重选。');
      return { key: file.path, id: file.stamp };
    });
    const names = entries.map(entry => joinFile(directory, entry.key));
    if (!await confirmRemoval('批量移入 Windows 回收站', '只回收下列图片。配对 TXT 保留在原处，恢复请使用系统回收站。', names)) return;
    if (token !== generation) throw new Error('图库范围已改变，请重新选择。');
    try {
      await native<void>('gallery_recycle_many', { directory, items: entries });
      desk.remove(chosen.map(assetKey));
    } finally {
      if (token === generation) {
        const updated = await desktopLibrary(directory);
        if (token === generation) { selected = updated; renderList(); renderFiles(Math.max(PAGE_SIZE, shown)); }
      }
    }
    recycled(app,`已回收 ${chosen.length} 张，TXT 已保留`);
  }

  let loadingPage: Promise<void> | null = null;
  function append(limit:number):Promise<void> {
    if (loadingPage) return loadingPage;
    const token = generation;
    loadingPage = loadPage(limit).finally(()=>{ if(token===generation) loadingPage=null; });
    return loadingPage;
  }
  async function loadPage(limit: number): Promise<void> {
    const token = generation;
    const page = files.slice(shown, shown + limit);
    for (const file of page) {
      const i = shown;
      let card:HTMLElement;
      try {
        const img=await thumbs.external(file);
        if(token!==generation)return;
        card=makeCard(file,i,img);
      } catch(error) {
        if(token!==generation)return;
        card=makeCard(file,i,null);
        query(card,'.gallery-image-button').textContent=String(error);
      }
      grid.append(card);
      shown++;
    }
    pagination.ready(shown, files.length);
  }

  function previewFile(i:number,token:number):void {
    const file=files[i];
    if(!file)return;
    run(app,async()=>{
          const request = ++previewRequest;
          const original = await file.load();
          if (token !== generation || request !== previewRequest) return;
          const pinned=modal.querySelector<HTMLImageElement>('.inspection-fixed')?.src;
          for(const url of previewURLs.splice(0)) if(url===pinned)previewURLs.push(url);else URL.revokeObjectURL(url);
          previewIndex = i;
          const actions = element('div', 'row wrap', '');
          const one = button('library-one-crop', 'AI 裁剪', 'btn');
          one.onclick = () => { modal.close(); crop([file]); };
          actions.append(one, reveal(file, 'library-one-reveal'));
          if (desktop) actions.append(recycle(file, 'library-one-delete', () => digestFromBlob(original.blob)));
          const path = desktop ? joinFile(current, file.path) : current + '/' + file.path;
          if(desktop){
            const edit=button('library-one-caption','编辑 TXT','btn');
            edit.onclick=()=>run(app,()=>captionEditor(app,ref(file),async()=>{modal.close();await reload();}));
            actions.append(edit);
          }
          body.replaceChildren(inspectImage(modal,blobImage(original.blob, file.path, 'preview-large', previewURLs),original.blob.size), element('p', 'muted', path), actions);
          previewKeys(modal,step=>previewFile(previewIndex+step,token),i,files.length);
          if(!modal.open)modal.showModal();
    });
  }
  function makeCard(file:LibraryFile,i:number,img:HTMLImageElement|null):HTMLElement {
    const token=generation;
      const card = element('article', 'gallery-card', '');
      const media = button('library-image-' + i, '', 'gallery-image-button');
      const meta = element('div', 'gallery-meta row spaced', '');
      const name = element('span', 'truncate muted', assetName(file));
      name.title = file.path;
      meta.append(name, reveal(file, 'library-reveal-' + i));
      card.append(media, meta);
      if(img){
        if (desktop) meta.append(recycle(file, 'library-delete-' + i, async () => digestFromBlob((await file.load()).blob)));
        img.onerror = () => { media.textContent = '无法解码 · ' + file.path; };
        media.append(img);
        media.onclick = () => previewFile(i,token);
      }
      selection?.attach(card, i, file.path);
      if(selection) desk.card(card,file,selection.picked,()=>selection.selected(i),()=>selection.focus(i),()=>[
        {id:'preview',label:'预览',click:()=>media.click()},
        {id:'locate',label:'定位文件',click:()=>field('reveal-'+i).click()},
        {id:'crop',label:'AI 裁剪',click:()=>ai.click()},
        {id:'recycle',label:'回收当前列表所选 · '+selection.picked().length,click:()=>field('remove-selected').click()},
      ]);
      return card;
  }

  function renderFiles(limit: number, position?: number): void {
    const token = ++generation;
    const height = shown && limit >= shown ? grid.offsetHeight : 0;
    clear();
    if (height) grid.style.minHeight = height + 'px';
    const keyword = filter.value.trim().toLowerCase();
    const path = currentPath();
    field('path').title = path;
    field('path').textContent = path.split(/[\\/]/).filter(Boolean).at(-1) || path;
    field<HTMLButtonElement>('plan').disabled = !!keyword;
    files = desk.view.arrange(selected?.files.filter(file => (!subfolder || file.path.startsWith(subfolder + '/')) && file.path.toLowerCase().includes(keyword)) ?? []);
    selection?.reset(files);
    field('total').textContent = files.length + ' 张';
    proof.disabled = ai.disabled = !files.length;
    if (!files.length) planButton.disabled=true;
    if (!files.length) grid.append(element('p', 'empty-state', keyword || desk.view.filtered() ? '没有符合筛选条件的图片' : '此文件夹没有图片'));
    if(selection && files.length>360){
      grid.style.removeProperty('min-height');
      selection.windowed(files.length,i=>makeCard(files[i]!,i,thumbs.tile(files[i]!)));
      if(position!==undefined) requestAnimationFrame(()=>{if(token===generation)window.scrollTo(0,position);});
      return;
    }
    run(app, async () => {
      try { await append(limit); }
      finally {
        if (token === generation) {
          grid.style.removeProperty('min-height');
          if(position!==undefined) requestAnimationFrame(()=>{ if(token===generation) window.scrollTo(0,position); });
        }
      }
    });
  }

  function currentPath(): string {
    if (!subfolder) return current;
    return desktop ? joinFile(current, subfolder) : current + '/' + subfolder;
  }

  function navigate(name: string): void {
    subfolder = name;
    filter.value = '';
    renderList();
    renderFiles(PAGE_SIZE);
    window.scrollTo(0, 0);
  }

  async function open(path: string, child: string, prior?: Location): Promise<void> {
    const token = ++generation;
    current = path;
    subfolder = child;
    source = '';
    selected = null;
    filter.value = prior?.filter ?? '';
    clear();
    renderList();
    field('path').textContent = field('path').title = currentPath();
    field<HTMLButtonElement>('plan').disabled = proof.disabled = ai.disabled = true;
    field('total').textContent = '读取中…';
    try {
      const result = desktop ? await desktopLibrary(path) : browser.get(path);
      if (token !== generation) return;
      if (!result) throw new Error('请重新选择文件夹');
      desk.reconcile(result.files,path);
      selected = result;
      if (desktop && child && !selected.folders.includes(child)) {
        app.notice('子目录已不存在，已返回关联目录。', 'info');
        subfolder = '';
      }
      renderList();
      renderFiles(Math.max(PAGE_SIZE,prior?.shown ?? 0),prior?.y);
    } catch (error) {
      if (token !== generation) return;
      field('total').textContent = '目录不可用';
      grid.replaceChildren(element('p', 'empty-state', String(error)));
    }
  }

  async function add(path: string): Promise<void> {
    paths = [path, ...paths.filter(p => p.toLowerCase() !== path.toLowerCase())];
    if (desktop) remember(paths);
    await open(path, '');
  }

  field('add').onclick = () => {
    if (!desktop) { picker.value = ''; picker.click(); return; }
    run(app, async () => {
      const path = await chooseDesktopDirectory('添加外置图片文件夹');
      if (path) await add(path);
    });
  };
  picker.onchange = () => {
    if (!picker.files?.length) return;
    const result = browserLibrary([...picker.files]);
    browser.set(result.directory, result);
    run(app, () => add(result.directory));
  };
  modal.onclose = () => { if(modal.open)return;previewRequest++; clearURLs(previewURLs); body.replaceChildren(); };
  find.oninput = renderList;
  filter.oninput = () => { if (selected) renderFiles(PAGE_SIZE); };
  proof.onclick = () => run(app, () => review(selection?.targets() ?? files));
  ai.onclick = () => crop(selection?.targets() ?? files);
  field('open').hidden = field('reload').hidden = !desktop;
  planButton.onclick = () => run(app, async () => {
    const chosen = selection?.picked() ?? [];
    if (!chosen.length) return plan([currentPath()], []);
    const files = chosen.map(file => {
      if (!file.stamp || file.paired === undefined) throw new Error('图片信息缺失，请刷新目录。');
      return { directory: current, key: file.path, id: file.stamp, caption: file.paired,asset:file.asset!,version:file.version! };
    });
    pickedPlan({ ids: [], files });
  });
  field('open').onclick = () => run(app, () => native<void>('workspace_open', { directory: currentPath(), child: '' }));
  field('reload').onclick = () => run(app,reload);
  field('up').onclick = () => { record(); navigate(subfolder.split('/').slice(0, -1).join('/')); };
  field('forget').onclick = () => {
    const previous = current;
    manager?.clear();
    paths = paths.filter(path => path !== previous);
    if (desktop) remember(paths);
    browser.delete(previous);
    showLocal('');
    if (desktop) folderUndo(app, '已移除入口，原文件保留 · ' + previous, '撤销移除入口', () => add(previous));
  };

  function newFolder(directory:string):void {
    const list=desk.values();
    create?.(directory,list.length,list.every(a=>!('png' in a)));
  }
  const create = desktop ? folderDialog(app, async (path,mode) => {
      record();
      const items=desk.values();
      if(mode==='move' || mode==='copy') await desk.sendTo(items,path,mode,null);
      desk.view.clear();
      find.value = '';
      window.scrollTo(0, 0);
      const parent = paths.filter(root => key(path).startsWith(key(root) + '\\')).sort((a, b) => b.length - a.length)[0];
      if (parent) {
        const child = path.slice(key(parent).length + 1).replaceAll('\\', '/');
        await open(parent, child);
      } else await add(path);
    }, async path => {
      const here = currentPath();
      paths = paths.filter(root => key(root) !== key(path));
      remember(paths);
      if (key(current) === key(path)) showLocal('');
      else if (current && key(path).startsWith(key(current) + '\\')) {
        const child = key(here) === key(path) ? subfolder.split('/').slice(0, -1).join('/') : subfolder;
        await open(current, child);
      } else renderList();
      app.notice('已撤销新建 · ' + path, 'ok');
    }) : null;
  if (desktop) {
    field('new').onclick = () => newFolder(currentPath() || (typeof app.state.directory === 'string' ? app.state.directory : ''));
    grid.oncontextmenu = e=>actions(e,[
      {id:'new',label:'新建文件夹',click:()=>field('new').click()},
      ...(desk.canPaste()?[{id:'paste',label:'粘贴',click:()=>desk.pasteAt(currentPath())}]:[]),
      {id:'refresh',label:'刷新',click:()=>field('reload').click()},
    ]);
    window.addEventListener('keydown', event => {
      if (!active || event.defaultPrevented || event.repeat || document.querySelector('dialog[open]')) return;
      if (event.code==='F5') {event.preventDefault();run(app,reload);}
      if (event.altKey && event.code==='ArrowLeft') {event.preventDefault();backButton.click();}
      if (event.altKey && event.code==='ArrowRight') {event.preventDefault();nextButton.click();}
      if (event.altKey && event.code==='ArrowUp' && subfolder) {event.preventDefault();field('up').click();}
      if (!active || event.defaultPrevented || event.repeat || event.altKey || event.metaKey || document.querySelector('dialog[open]')) return;
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyN') {
        event.preventDefault();
        field('new').click();
      }
    });
  }
  return {
    path: currentPath, reload, redraw, link: async (path:string)=>{record();desk.view.clear();find.value='';await add(path);window.scrollTo(0,0);},
    busy: () => !!(selection?.busy() || manager?.busy()),
    source: () => source,
    createPlan, updatePlan,
    local: () => showLocal(''),
    refresh() {
      if (source && !app.state.gallery.some(item => (item.source.kind === 'image' ? 'images' : item.source.id) === source)) source = '';
      renderList();
      if (!active && current) {
        if (selected) renderFiles(Math.max(returnCount,PAGE_SIZE),returnY);
        else run(app, () => open(current, subfolder));
      }
      active = true;
      return !current;
    },
    hide() { returnY=scrollY; returnCount=shown; active = false; generation++; clear(); },
  };
}

export async function localOutput(app: App): Promise<string | Directory | null> {
  if (desktop && !app.project && !app.state.directory) {
    const directory = await chooseDesktopDirectory('选择数据集输出目录');
    if (!directory) return null;
    saveDesktopDirectory(directory);
    app.state.directory = directory;
  }
  return app.output('dataset');
}
