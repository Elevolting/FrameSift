import { diskFile } from '../core/library';
import type { DiskEntry } from '../core/library';
import { captionEditor, datasetPanel, ref } from './dataset';
import { batchNames, dragFiles } from './file-workflow';
import { chooseDesktopDirectory, desktop, native } from '../core/runtime';
import { button, createDialog, element, query, run } from './common';
import type { App } from './common';
import { actions, requestName, undoGallery, historyPanel } from './gallery-actions';
import { transferBatch } from './gallery-transfer';
import type { Action } from './gallery-transfer';
import { assetKey, assetName, assetPath, galleryView } from './gallery-meta';
import type { Asset, Meta } from './gallery-meta';
import type { PickedImages } from './review-plan';
import { folderUndo } from './gallery-folders';

export const toolbar = `<div class="row wrap desk-head">
  <button class="btn" id="desk-toggle">收起目录</button>
  <button class="btn" id="desk-back" title="后退 Alt+←">←</button>
  <button class="btn" id="desk-forward" title="前进 Alt+→">→</button>
  <input id="desk-search" class="grow" type="search" placeholder="搜索图片、标签、分组" aria-label="搜索图片">
  <select id="desk-filter" aria-label="筛选"><option value="">全部图片</option><option value="star">★ 收藏</option><option value="top">4 分以上</option><option>待审</option><option>通过</option><option>拒绝</option><option>待定</option><option>修图</option><option>重裁</option><option>重标</option><option>疑似重复</option><option value="outside">当前队列外</option><option value="txt">有标注</option><option value="bare">缺标注</option></select>
  <select id="desk-sort" aria-label="排序"><option value="">默认排序</option><option value="name">名称 ↑</option><option value="reverse">名称 ↓</option><option value="rating">评分优先</option><option value="group">按分组</option><option value="state">按审核状态</option></select>
  <button class="btn" id="desk-display" title="显示与主题">显示</button>
  <span class="row wrap" id="desk-options" hidden>
  <label class="row">缩略图<input id="desk-scale" type="range" min="140" max="420" step="12"></label>
  <select id="desk-font" aria-label="字号"><option value="14">标准字</option><option value="16">大字</option><option value="18">特大字</option></select>
  <select id="desk-theme" aria-label="主题"><option value="auto">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select>
  <select id="desk-view" aria-label="布局"><option value="gallery">图库</option><option value="compact">紧凑</option><option value="focus">专注</option></select>
  <label class="row">目录宽度<input id="desk-width" type="range" min="220" max="400" value="264"></label>
  </span>
  <span id="desk-scope" class="truncate muted" hidden></span>
  <button class="btn" id="desk-undo" title="撤销 Ctrl+Z">撤销</button>
  <button class="btn" id="desk-history" title="撤销历史">历史</button>
  <button class="btn" id="desk-job" hidden></button>
  <button class="btn" id="desk-audit" ${desktop?'':'hidden'}>检查数据集</button>
  <button class="btn" id="desk-paste" hidden>粘贴</button>
  <button class="btn plum" id="desk-picked">已选 0</button>
</div>`;

interface Navigation { path: () => string; refresh: () => Promise<void>; redraw: () => void; create: () => void }
export type Desk = ReturnType<typeof galleryDesk>;

export function galleryDesk(root: HTMLElement, app: App, meta: Meta, nav: Navigation, plan: (picked: PickedImages) => void) {
  const view = galleryView(root,meta,nav.redraw);
  const all = new Map<string,Asset>();
  const control = (key:string) => query<HTMLButtonElement>(root,'#desk-' + key);
  control('display').onclick=()=>{const options=control('options'); options.hidden=!options.hidden;};
  const picked = control('picked');
  const paste = control('paste');
  let clipboard: { items: Asset[]; action: Action; sequence:Promise<number> } | null = null;
  let working = false;
  const values = () => [...all.values()];
  function update(): void {
    picked.textContent = '已选 ' + all.size + ' 张';
    picked.disabled = !all.size;
    paste.hidden = !clipboard;
    if (clipboard) paste.textContent = `粘贴 ${clipboard.items.length} 张`;
  }
  function remove(keys: string[]): void {
    for (const key of keys) all.delete(key);
    update();
  }
  function prune(parent: string): void {
    const prefix = parent.toLowerCase().replace(/[\\/]+$/,'') + '\\';
    remove(values().filter(a=>!('png' in a) && assetPath(a).toLowerCase().startsWith(prefix)).map(assetKey));
  }
  function reconcile(files:readonly import('../core/library').LibraryFile[],directory:string):void {
    const known=new Map(files.map(file=>[assetKey(file),file]));
    for (const file of files) meta.migrate(file);
    for(const [key,item] of all) {
      if('png' in item || item.directory!==directory) continue;
      const next=known.get(key);
      if(next && next.version===item.version) all.set(key,next);
      else all.delete(key);
    }
    if(clipboard) {
      const fresh=clipboard.items.flatMap(a=>{
        if('png' in a || a.directory!==directory) return [a];
        const next=known.get(assetKey(a));
        return next && next.version===a.version ? [next] : [];
      });
      if(fresh.length!==clipboard.items.length) { clipboard=null; app.notice('剪贴板来源已改变，请重新复制。','info'); }
      else clipboard={...clipboard,items:fresh};
    }
    update();
  }
  function sync(items: readonly Asset[], before: ReadonlySet<number>, after: ReadonlySet<number>): void {
    for (const i of before) if (!after.has(i)) all.delete(assetKey(items[i]!));
    for (const i of after) if (!before.has(i)) all.set(assetKey(items[i]!),items[i]!);
    update();
  }
  function send(items: Asset[]): void {
    const images: PickedImages = { ids: [], files: [] };
    for (const a of items) {
      if ('png' in a) images.ids.push(a.id);
      else if (a.directory && a.stamp && a.paired !== undefined) images.files.push({directory:a.directory,key:a.path,id:a.stamp,caption:a.paired,asset:a.asset!,version:a.version!});
      else throw new Error('请刷新图片来源。');
    }
    plan(images);
  }
  function hold(items: Asset[], action: Action): void {
    if (action === 'move' && items.some(a=>'png' in a)) { app.notice('本机及工作区图片仅支持复制。','info'); return; }
    const external=items.every(a=>!('png' in a));
    const sequence=external && action==='copy' ? native<number>('clipboard_write',{files:items.map(a=>({
      ...ref(a as import('../core/library').LibraryFile),caption:!('png' in a) && a.paired,
    }))}) : native<number>('clipboard_sequence',{});
    clipboard = {items,action,sequence};
    sequence.catch((e:Error)=>{if(clipboard?.sequence===sequence){clipboard=null;update();}app.notice(e.message,'error');});
    update();
    app.notice(`已${action === 'copy' ? '复制' : '剪切'} ${items.length} 张，在目标文件夹按 Ctrl+V`,'info');
  }
  async function sendTo(items: Asset[], path:string, action:Action, name:string|string[]|null):Promise<void>{
    if (working) throw new Error('正在处理上一批图片。');
    working = true;
    try {
      await transferBatch(app,items,path,action,name,meta,async keys => {
        remove(keys);
        if (keys.length) clipboard = null;
        update();
        await nav.refresh();
      });
    } finally { working = false; }
  }
  function destination(items:Asset[],action:Action):void {
    run(app,async()=>{
      const path = await chooseDesktopDirectory(action==='move'?'移动到文件夹':'复制到文件夹');
      if (path) await sendTo(items,path,action,null);
    });
  }
  function pasteAt(path:string):void {
    run(app,async()=>{
      const saved=clipboard;
      const match=saved && await saved.sequence===await native<number>('clipboard_sequence',{});
      const items=match?saved.items:(await native<DiskEntry[]>('clipboard_read',{})).map(diskFile);
      const action=match?saved.action:'copy';
      if (!path) return destination(items,action);
      await sendTo(items,path,action,null);
    });
  }
  function renameMany(items:Asset[]):void {
    if(items.some(a=>'png' in a))return;
    if(items.length===1)rename(items[0]!);
    else batchNames(app,items,names=>sendTo(items,'','move',names));
  }
  function rename(item:Asset):void {
    if ('png' in item || !item.directory) return;
    const full = assetPath(item);
    const name = assetName(item);
    const dot = name.lastIndexOf('.');
    requestName(app,'重命名图片和配对 TXT',name.slice(0,dot),stem=>sendTo([item],full.slice(0,-name.length),'move',stem + name.slice(dot)));
  }
  function edit(items:Asset[]):void {
    const dialog = createDialog('asset-edit','标记图片 · ' + items.length + ' 张');
    dialog.insertAdjacentHTML('beforeend',`<form class="stack panel-body">
      <label class="field">收藏<select id="edit-star"><option value="">不变</option><option value="yes">收藏</option><option value="no">取消收藏</option></select></label>
      <label class="field">评分<select id="edit-score"><option value="">不变</option><option value="0">未评分</option>${[1,2,3,4,5].map(n=>`<option value="${n}">${n} 分</option>`).join('')}</select></label>
      <label class="field">标签<input id="edit-tags" maxlength="180" placeholder="多个标签用逗号分隔"></label>
      <label class="field">分组<input id="edit-group" maxlength="90"></label>
      <button class="btn plum" id="edit-save">保存</button></form>`);
    const field = (id:string)=>query<HTMLInputElement|HTMLSelectElement>(dialog,'#edit-'+id);
    const original = items.map(a=>meta.get(assetKey(a)));
    function fill(id:string, data:string[]):void {
      if (new Set(data).size === 1) field(id).value = data[0]!;
      else field(id).setAttribute('placeholder','不变');
    }
    fill('score',original.map(d=>String(d.rating)));
    fill('star',original.map(d=>d.star?'yes':'no'));
    fill('tags',original.map(d=>d.tags));
    fill('group',original.map(d=>d.group));
    query<HTMLFormElement>(dialog,'form').onsubmit = event => {
      event.preventDefault();
      const val = (id:string)=>field(id).value.trim();
      const changed = (id:string)=>!!val(id)||field(id).getAttribute('placeholder')!=='不变';
      for (const item of items) meta.patch(assetKey(item),{
        ...(val('score') ? { rating:Number(val('score')) } : {}),
        ...(val('star') ? { star:val('star')==='yes' } : {}),
        ...(changed('tags') ? { tags:val('tags') } : {}),
        ...(changed('group') ? { group:val('group') } : {}),
      });
      folderUndo(app,'已更新 ' + items.length + ' 张标记','撤销标记',async()=>{
        items.forEach((a,i)=>meta.patch(assetKey(a),{...original[i]!,state:meta.get(assetKey(a)).state}));
        nav.redraw();
      });
      dialog.close();
      nav.redraw();
    };
    dialog.onclose = ()=>dialog.remove();
    dialog.showModal();
  }

  function options(items:Asset[]) {
    const external = items.every(a=>!('png' in a));
    return [
      {id:'edit',label:'收藏、评分与标签',click:()=>edit(items)},
      ...(desktop ? [
        {id:'plan',label:'建立或追加终审计划',click:()=>send(items)},
        {id:'copy',label:'复制　Ctrl+C',click:()=>hold(items,'copy')},
        {id:'copy-to',label:'复制到…',click:()=>destination(items,'copy')},
        ...(external ? [
          {id:'cut',label:'剪切　Ctrl+X',click:()=>hold(items,'move')},
          {id:'move-to',label:'移动到…',click:()=>destination(items,'move')},
          {id:'rename',label:items.length===1?'重命名　F2':'批量重命名　F2',click:()=>renameMany(items)},
          ...(items.length===1?[{id:'caption',label:'编辑 TXT',click:()=>run(app,()=>captionEditor(app,ref(items[0] as import('../core/library').LibraryFile),nav.refresh))}]:[]),
        ]:[]),
      ]:[]),
    ];
  }
  const dragging=desktop?dragFiles(root,app,nav.path,(items,path,action)=>sendTo(items,path,action,null)):null;
  function card(card:HTMLElement, a:Asset, current:()=>Asset[], selected:()=>boolean, select:()=>void, extra:()=>{id:string;label:string;click:()=>void}[]):void {
    meta.badge(card,a);
    if(dragging){
      const handle=button('drag-'+card.dataset.selectionIndex,'⠿','asset-handle');
      handle.id=('png' in a?'gallery':'library')+'-drag-'+card.dataset.selectionIndex;
      handle.title='拖到左侧文件夹移动，按 Ctrl 复制';
      handle.onpointerdown=e=>dragging(e,selected()?current():[a]);
      card.append(handle);
    }
    card.oncontextmenu = e => {
      if (!selected()) select();
      const items = selected() ? current() : [a];
      actions(e,[...extra(),...options(items).map(c=>({...c,label:c.label+' · '+items.length+' 张'})),...(desktop?[{id:'new',label:'新建并归类 · 全部 '+all.size+' 张',click:nav.create}]:[])]);
    };
  }
  picked.onclick = () => {
    const dialog = createDialog('desk-list','跨目录选择');
    const list = element('div','stack small panel-body desk-list','');
    const footer = element('footer','panel-foot wrap','');
    let offset=0;
    function render():void {
      const items = values();
      if(offset>=items.length)offset=Math.max(0,offset-100);
      const pages=element('div','row spaced','');
      const prev=button('picked-prev','上一页','btn');
      const next=button('picked-next','下一页','btn');
      prev.disabled=!offset;next.disabled=offset+100>=items.length;
      prev.onclick=()=>{offset-=100;render();};
      next.onclick=()=>{offset+=100;render();};
      pages.append(prev,element('span','muted',`${offset+1}–${Math.min(offset+100,items.length)} / ${items.length}`),next);
      list.scrollTop=0;
      list.replaceChildren(...(items.length>100?[pages]:[]),...items.slice(offset,offset+100).map((a,i)=>{
        const row = element('div','row','');
        const drop = button('picked-remove-'+(offset+i),'移除','table-link');
        drop.onclick = ()=>{ remove([assetKey(a)]); nav.redraw(); if (!all.size) dialog.close(); else render(); };
        row.append(element('span','grow',assetPath(a)),drop);
        return row;
      }));
      const commands = [...options(items),...(desktop?[{id:'new',label:'新建并归类',click:nav.create}]:[]),
        {id:'clear',label:'清空选择',click:()=>{remove([...all.keys()]);nav.redraw();}}];
      footer.replaceChildren(...commands.map(c=>{
        const b = button('picked-'+c.id,c.label,'btn');
        b.onclick = ()=>{ dialog.close(); c.click(); };
        return b;
      }));
    }
    render();
    dialog.append(list,footer);
    dialog.onclose = ()=>dialog.remove();
    dialog.showModal();
  };
  const audit=datasetPanel(app,nav.refresh);
  control('audit').onclick=()=>audit(nav.path());
  paste.onclick = ()=>pasteAt(nav.path());
  control('undo').onclick = undoGallery;
  historyPanel(root);
  window.addEventListener('keydown',e=>{
    if (!desktop || root.hidden || e.defaultPrevented || e.repeat || e.altKey || e.shiftKey || document.querySelector('dialog[open],.drag-selecting') ||
      (e.target instanceof Element && e.target.closest('input:not([type=checkbox]),textarea,select,[contenteditable]'))) return;
    const items = values();
    if (e.ctrlKey && e.code==='KeyV') { e.preventDefault(); paste.click(); }
    if (!items.length) return;
    if (e.ctrlKey && (e.code==='KeyC' || e.code==='KeyX') && !window.getSelection()?.toString()) {
      e.preventDefault();
      hold(items,e.code==='KeyC'?'copy':'move');
    }
    if (e.code==='F2') { e.preventDefault(); renameMany(items); }
  });
  update();
  return { view, reconcile, sync, card, remove, prune, values, pasteAt, sendTo, has:(a:Asset)=>all.has(assetKey(a)), busy:()=>working, canPaste:()=>desktop };
}
