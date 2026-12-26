import { relocatePlans } from './review-plan';
import { native } from '../core/runtime';
import { button, createDialog, element, query, run } from './common';
import { actions, requestName, recycled } from './gallery-actions';
import { folderUndo } from './gallery-folders';
import type { App } from './common';
import type { Desk } from './gallery-desk';
import { joinFile } from './gallery-location';

interface Info {path:string; files:number; images:number; captions:number; folders:number; stamp:string}
interface Navigator {
  roots: () => string[];
  change: (before:string[],after:string[]) => Promise<void>;
  unlink: (paths:string[]) => void;
  plan: (folders:string[]) => void;
  create: (path:string) => void;
  reload: () => Promise<void>;
}

async function inspect(paths:string[]):Promise<Info[]> {
  const rows = await native<Info[]>('inspect_folders',{paths});
  if (!Array.isArray(rows) || rows.length!==paths.length || rows.some((r,i)=>!r || r.path!==paths[i] || !r.stamp ||
    [r.files,r.images,r.captions,r.folders].some(n=>!Number.isInteger(n)||n<0))) throw new Error('目录检查结果无效，请刷新。');
  return rows;
}

function confirmFolders(rows:Info[]):Promise<boolean> {
  const dialog = createDialog('folder-confirm','移入 Windows 回收站');
  const items = element('ol','batch-targets','');
  const footer = element('footer','panel-foot','');
  const cancel = button('folder-cancel','取消','btn');
  const ok = button('folder-recycle-confirm','回收 ' + rows.length + ' 个文件夹','btn batch-remove');
  for (const row of rows) {
    const li = element('li','',row.path);
    li.append(element('p','muted',`${row.images} 张图片 · ${row.captions} 份 TXT · ${row.files-row.images-row.captions} 个其他文件 · ${row.folders} 个子目录`));
    items.append(li);
  }
  footer.append(cancel,ok);
  dialog.append(element('p','panel-body','将回收整个目录和全部内容。关联这些路径的计划可能无法继续。'),items,footer);
  cancel.onclick = ()=>dialog.close();
  ok.onclick = ()=>dialog.close('ok');
  dialog.showModal();
  cancel.focus();
  return new Promise(resolve=>{ dialog.onclose=()=>{ dialog.remove();resolve(dialog.returnValue==='ok'); }; });
}

export function folderManager(app:App,root:HTMLElement,desk:Desk,nav:Navigator) {
  const checked = new Set<string>();
  const bar = query(root,'#folder-tools');
  const btn = (id:string)=>query<HTMLButtonElement>(bar,'#folders-'+id);
  const visible = new Map<string,HTMLInputElement>();
  let anchor = '';
  let running = false;
  function update():void {
    for (const [path,box] of visible) {box.checked=checked.has(path);box.disabled=running;}
    bar.hidden = !checked.size;
    for (const control of bar.querySelectorAll('button')) control.disabled = running;
    btn('unlink').disabled = running || [...checked].some(p=>!nav.roots().includes(p));
    btn('rename').hidden = checked.size!==1;
    const hidden=[...checked].filter(path=>!visible.has(path)).length;
    btn('plan').textContent = '建计划 · ' + checked.size;
    btn('recycle').textContent='回收 '+(checked.size-hidden)+' 个可见目录';
    btn('recycle').disabled=running || hidden>0 || !checked.size;
    btn('unlink').disabled ||= hidden>0;
    btn('rename').disabled ||= hidden>0;
    btn('hidden').hidden=!hidden;
    btn('hidden').textContent='清除隐藏选择 · '+hidden;
  }
  function clear():void {checked.clear();anchor='';update();}
  async function work(task: (rows:string[])=>Promise<void>):Promise<void>{
    if (running || !checked.size) return;
    running=true;
    update();
    try { await task([...checked]); }
    finally { running=false;update(); }
  }
  function execute(task:(rows:string[])=>Promise<void>):void {run(app,()=>work(task));}
  btn('clear').onclick=clear;
  btn('hidden').onclick=()=>{for(const path of checked) if(!visible.has(path)) checked.delete(path);update();};
  btn('plan').onclick=()=>nav.plan([...checked]);
  btn('unlink').onclick=()=>execute(async paths=>{
    if (!paths.every(p=>nav.roots().includes(p))) throw new Error('只能移除已关联的顶层入口。');
    clear();
    nav.unlink(paths);
    folderUndo(app,'已取消关联 ' + paths.length + ' 个目录，文件保留','撤销取消关联',()=>nav.change([],paths));
  });
  btn('recycle').onclick=()=>execute(async paths=>{
    const rows=await inspect(paths);
    if (!await confirmFolders(rows)) return;
    try { await native<void>('recycle_folders',{items:rows}); }
    catch (error) { await nav.reload(); throw error; }
    clear();
    for (const path of paths) desk.prune(path);
    await nav.change(paths,[]);
    recycled(app,'已回收 ' + paths.length + ' 个文件夹，请从 Windows 回收站恢复。');
  });
  btn('rename').onclick=()=>{
    const path=[...checked][0];
    if (!path || checked.size!==1) return;
    const name=path.split('\\').at(-1)!;
    requestName(app,'重命名文件夹',name,async next=>{
      const dest=joinFile(path.slice(0,-name.length),next);
      const [info]=await inspect([path]);
      await native<void>('rename_folder',{info:info!,name:next});
      clear();
      desk.prune(path);
      relocatePlans(app,path,dest);
      await nav.change([path],[dest]);
      const [after]=await inspect([dest]);
      folderUndo(app,'已重命名为 ' + next,'撤销重命名',async()=>{
        await native<void>('rename_folder',{info:after!,name});
        desk.prune(dest);
        relocatePlans(app,dest,path);
        await nav.change([dest],[path]);
      });
    });
  };
  function attach(action:HTMLButtonElement,path:string):void{
    const row=element('div','row gallery-source','');
    row.dataset.folderDestination=path;
    const box=element('input','','');
    box.type='checkbox';
    box.id=action.id+'-select';
    box.setAttribute('aria-label','选择文件夹 ' + path);
    visible.set(path,box);
    box.checked=checked.has(path);
    function select(range:boolean,value:boolean):void {
      const keys=[...visible.keys()];
      const start=keys.indexOf(anchor);
      const end=keys.indexOf(path);
      const rows=range && start>=0 ? keys.slice(Math.min(start,end),Math.max(start,end)+1) : [path];
      for(const key of rows) if(value) checked.add(key); else checked.delete(key);
      anchor=path;
      update();
    }
    box.onclick=e=>select(e.shiftKey,box.checked);
    action.addEventListener('click',e=>{
      if(!e.ctrlKey && !e.shiftKey) return;
      e.stopImmediatePropagation();
      select(e.shiftKey,e.shiftKey || !checked.has(path));
    },true);
    row.oncontextmenu=e=>{
      if (!checked.has(path)) {clear();select(false,true);}
      actions(e,[
        {id:'folder-open',label:'打开文件夹',click:()=>action.click()},
        {id:'folder-new',label:'新建子文件夹',click:()=>nav.create(path)},
        {id:'folder-path',label:'复制路径',click:()=>run(app,()=>navigator.clipboard.writeText(path))},
        ...(desk.canPaste()?[{id:'paste',label:'粘贴到这里',click:()=>desk.pasteAt(path)}]:[]),
        ...['plan','rename','unlink','recycle','clear'].map(btn).filter(b=>!b.disabled&&!b.hidden).map(b=>({id:b.id,label:b.textContent!,click:()=>b.click()})),
      ]);
    };
    row.onkeydown=e=>{
      const id=e.code==='F2'?'rename':e.code==='Delete'?'recycle':e.code==='Escape'?'clear':'';
      if (!id) return;
      e.preventDefault();
      if (!checked.has(path)) {clear();select(false,true);}
      btn(id).click();
    };
    action.replaceWith(row);
    row.append(box,action);
  }
  return { attach, clear, update, reset:()=>visible.clear(), busy:()=>running };
}
