import { chooseDesktopDirectory, native } from '../core/runtime';
import { button, createDialog, element, query, run } from './common';
import type { App } from './common';
import type { LibraryFile, DiskEntry } from '../core/library';
import { joinFile } from './gallery-location';

interface FileRef {directory:string;key:string;id:string}
export function ref(file:LibraryFile):FileRef {
  if(!file.directory || !file.stamp) throw new Error('请选择外置目录中的图片。');
  return {directory:file.directory,key:file.path,id:file.stamp};
}

export async function captionEditor(app:App,file:FileRef,refresh:()=>Promise<void>):Promise<void>{
  const result=await native<{text:string|null}>('caption_read',{file});
  const dialog=createDialog('caption-editor','编辑配对 TXT');
  const body=element('div','stack panel-body','');
  const text=element('textarea','','');
  text.rows=10;
  text.id='caption-value';
  text.value=result.text ?? '';
  const save=button('caption-save','保存 TXT','btn plum');
  const status=element('span','muted','');
  body.append(element('span','source-line',joinFile(file.directory,file.key)),text,status,save);
  dialog.append(body);
  text.oninput=()=>{status.textContent=text.value.length+' 字符';};
  save.onclick=async()=>{
    save.disabled=true;
    try {
      await native('caption_update',{input:{file,text:text.value}});
      dialog.close();
      app.notice('已保存 '+file.key+' 的标注','ok');
      await refresh();
    } catch(e){if(dialog.open) status.textContent=String(e);else app.notice(String(e),'error');}
    finally{save.disabled=false;}
  };
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  text.focus();
}

interface Progress {state:'running'|'failed'|'cancelled'|'done';total:number;done:number;error:string|null;counts:Record<string,number>}
interface Issue {key:string;kind:string;detail:string}
export function datasetPanel(app:App,refresh:()=>Promise<void>) {
  const dialog=createDialog('dataset','数据集检查');
  dialog.insertAdjacentHTML('beforeend',`<div class="panel-body stack">
    <div class="row"><input class="grow" id="audit-directory" aria-label="检查目录" placeholder="图片文件夹"><button id="audit-choose" class="btn">选择目录</button></div>
    <div class="row wrap"><label class="field grow">触发词（可选）<input id="audit-trigger"></label>
    <label class="field">短边下限<input type="number" min="0" max="65536" id="audit-side" value="512"></label>
    <button class="btn plum" id="audit-start">开始检查</button><button id="audit-stop" class="btn" hidden>取消</button></div>
    <progress class="wide" id="audit-progress"></progress>
    <div class="row"><strong class="grow" id="audit-state"></strong><select aria-label="问题类型" id="audit-kind"></select></div>
    <div class="stack small desk-list" id="audit-list"></div>
    <div class="row spaced"><button class="btn" id="audit-prev">上一页</button><span id="audit-count"></span><button class="btn" id="audit-next">下一页</button></div>
  </div>`);
  const el=<T extends HTMLElement>(name:string)=>query<T>(dialog,'#audit-'+name);
  const dir=el<HTMLInputElement>('directory');
  const filter=el<HTMLSelectElement>('kind');
  const state=el('state');
  const progress=el<HTMLProgressElement>('progress');
  const list=el('list');
  const start=el<HTMLButtonElement>('start');
  const stop=el<HTMLButtonElement>('stop');
  const prev=el<HTMLButtonElement>('prev');
  const next=el<HTMLButtonElement>('next');
  let task='';
  let source='';
  let offset=0;
  let generation=0;
  async function page():Promise<void>{
    if(!task) return;
    const token=++generation;
    const result=await native<{total:number;rows:Issue[]}>('audit_page',{input:{task,kind:filter.value,offset}});
    if(token!==generation)return;
    list.replaceChildren();
    for(const [i,row] of result.rows.entries()){
      const item=element('div','row source-line','');
      const info=element('span','grow',row.kind+' · '+row.key+(row.detail?'　'+row.detail:''));
      const open=button('audit-show-'+i,'定位','table-link');
      const directory=source;
      open.onclick=()=>run(app,()=>native<void>('dataset_reveal',{directory,key:row.key}));
      item.append(info,open);
      if(!/\.txt$/i.test(row.key)){
        const edit=button('audit-edit-'+i,'标注','table-link');
        edit.onclick=()=>run(app,async()=>{
          const file=await native<DiskEntry>('dataset_entry',{directory,key:row.key});
          await captionEditor(app,{directory,key:row.key,id:file.id},refresh);
        });
        item.append(edit);
      }
      list.append(item);
    }
    list.scrollTop=0;
    prev.disabled=!offset;
    next.disabled=offset+100>=result.total;
    el('count').textContent=result.total?`${offset+1}–${offset+result.rows.length} / ${result.total} 条`:'未发现问题';
  }
  function load():void {run(app,page);}
  filter.onchange=()=>{offset=0;load();};
  prev.onclick=()=>{offset-=100;load();};
  next.onclick=()=>{offset+=100;load();};
  el('choose').onclick=()=>run(app,async()=>{const path=await chooseDesktopDirectory('检查数据集'); if(path) dir.value=path;});
  stop.onclick=()=>run(app,()=>native<void>('cancel_task',{task}));
  start.onclick=async()=>{
    if(!dir.value.trim()){state.textContent='请选择目录';return;}
    source=dir.value.trim();
    progress.value=0;
    start.disabled=dir.disabled=el<HTMLButtonElement>('choose').disabled=true;
    filter.replaceChildren();
    generation++;
    list.replaceChildren();
    offset=0;
    prev.disabled=next.disabled=true;
    el('count').textContent='';
    try{
      task=await native<string>('dataset_audit',{input:{directory:source,trigger:el<HTMLInputElement>('trigger').value.trim(),min_side:el<HTMLInputElement>('side').valueAsNumber}});
      stop.hidden=false;
      for(;;){
        const status=await native<Progress>('task_status',{task});
        progress.max=status.total||1;
        progress.value=status.done;
        state.textContent=`${status.state==='running'?'检查中':status.state==='cancelled'?'已取消':'检查完成'} · ${status.done} / ${status.total} 个文件`;
        if(status.error) throw new Error(status.error);
        if(status.state!=='running'){
          filter.replaceChildren(new Option('全部问题',''),...Object.entries(status.counts).map(([k,n])=>new Option(k+' · '+n,k)));
          await page();
          if(!dialog.open)app.notice(state.textContent,'ok');
          break;
        }
        await new Promise<void>(resolve=>window.setTimeout(resolve,300));
      }
    }catch(e){state.textContent=String(e); if(!dialog.open)app.notice(String(e),'error');}
    finally{stop.hidden=true; start.disabled=dir.disabled=el<HTMLButtonElement>('choose').disabled=false;}
  };
  progress.value=0;
  prev.disabled=next.disabled=true;
  return (directory:string)=>{
    if(!start.disabled && directory && directory!==dir.value){
      dir.value=directory;
      if(source && directory!==source) state.textContent='上次结果 · '+source;
    }
    dialog.showModal();
  };
}
