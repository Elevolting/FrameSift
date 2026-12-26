import { getCurrentWebview } from '@tauri-apps/api/webview';
import { native } from '../core/runtime';
import { diskFile } from '../core/library';
import type { DiskEntry } from '../core/library';
import { assetName, assetPath } from './gallery-meta';
import type { Asset } from './gallery-meta';
import { confirmAction,createDialog,element,query,run } from './common';
import type { App } from './common';
import type { Action } from './gallery-transfer';

export function batchNames(app:App,items:Asset[],apply:(names:string[])=>Promise<void>):void{
  const dialog=createDialog('rename-batch','批量重命名 · '+items.length+' 张');
  dialog.insertAdjacentHTML('beforeend',`<form class="panel-body stack">
    <div class="row wrap"><label class="field grow">前缀<input required id="rename-prefix" value="image_" maxlength="100"></label>
    <label class="field">起始序号<input type="number" required id="rename-start" min="0" max="9999999" value="1"></label>
    <label class="field">位数<input type="number" required id="rename-width" min="1" max="8" value="4"></label></div>
    <div id="rename-list" class="desk-list"></div><p class="muted">保留原格式和目录，配对 TXT 同步改名。重名跳过。</p>
    <button id="rename-apply" class="btn plum">确认重命名</button></form>`);
  const field=(id:string)=>query<HTMLInputElement>(dialog,'#rename-'+id);
  const list=query(dialog,'#rename-list');
  function names():string[]{
    return items.map((a,i)=>field('prefix').value+String(field('start').valueAsNumber+i).padStart(Math.min(8,field('width').valueAsNumber),'0')+assetName(a).slice(assetName(a).lastIndexOf('.')));
  }
  function render():void{
    list.replaceChildren(...names().map((s,i)=>element('p','source-line',assetPath(items[i]!)+' → '+s)));
  }
  dialog.oninput=render;
  query<HTMLFormElement>(dialog,'form').onsubmit=e=>{e.preventDefault();const next=names();dialog.close();run(app,()=>apply(next));};
  dialog.onclose=()=>dialog.remove();
  render();dialog.showModal();
}

export function dragFiles(root:HTMLElement,app:App,path:()=>string,send:(items:Asset[],dest:string,action:Action)=>Promise<void>){
  function target(x:number,y:number):HTMLElement|null{
    return document.elementFromPoint(x,y)?.closest<HTMLElement>('[data-folder-destination]')??null;
  }
  function mark(node:HTMLElement|null):void{
    root.querySelector('.file-over')?.classList.remove('file-over');
    node?.classList.add('file-over');
  }
  run(app,async()=>{
    await getCurrentWebview().onDragDropEvent(({payload})=>{
      if(root.hidden || document.querySelector('dialog[open]'))return;
      if(payload.type==='leave'){mark(null);return;}
      const node=target(payload.position.x/devicePixelRatio,payload.position.y/devicePixelRatio);
      if(payload.type!=='drop'){mark(node);return;}
      mark(null);
      const dir=node?.dataset.folderDestination || path();
      if(!dir){app.notice('请拖到左侧目标文件夹。','info');return;}
      run(app,async()=>{
        const files=await native<DiskEntry[]>('import_paths',{paths:payload.paths});
        if(await confirmAction(`复制 ${files.length} 张图片及配对 TXT 到 ${dir}？`)) await send(files.map(diskFile),dir,'copy');
      });
    });
  });
  return (e:PointerEvent,items:Asset[])=>{
    if(e.button!==0)return;
    e.stopPropagation();e.preventDefault();
    const handle=e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    handle.onpointermove=p=>mark(target(p.clientX,p.clientY));
    handle.onlostpointercapture=()=>{mark(null);handle.onpointermove=null;handle.onpointerup=null;};
    handle.onpointerup=p=>{
      const dir=target(p.clientX,p.clientY)?.dataset.folderDestination;
      if(dir)run(app,()=>send(items,dir,p.ctrlKey||items.some(a=>'png' in a)?'copy':'move'));
    };
  };
}
