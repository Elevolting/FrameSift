import {chooseDesktopDirectory,native} from '../core/runtime';
import {button,confirmAction,createDialog,element,query} from './common';
import type {App} from './common';
import {plansFor,savePlans,prepare,rememberPlan} from './review-plan';
import type {Plan,Session,Entry} from './review-plan';
import {joinFile} from './gallery-location';

interface Count {total:number;passed:number;rejected:number;pending:number;at:number}
interface Delivery {name:string;path:string;count:number;at:number;id:string}
function key(app:App):string {return 'framesift.history.'+(app.project?.id??'local');}
function countKey(app:App,plan:Plan):string {return key(app)+'.count.'+plan.id;}
export function progressOf(app:App,plan:Plan,numbers:Omit<Count,'at'>):void{
  const value=JSON.stringify(numbers);
  const id=countKey(app,plan);
  if(localStorage.getItem(id)!==value)localStorage.setItem(id,value);
}
function deliveries(app:App):Delivery[]{return JSON.parse(localStorage.getItem(key(app))??'[]');}
export function exported(app:App,entry:Delivery):void{
  localStorage.setItem(key(app),JSON.stringify([entry,...deliveries(app)].slice(0,200)));
}

export function planCenter(app:App,begin:(session:Session)=>Promise<void>,link:(path:string)=>Promise<void>,changed:()=>void){
  const dialog=createDialog('plan-center','工作计划与导出记录');
  dialog.insertAdjacentHTML('beforeend',`<div class="panel-body stack">
    <div class="row wrap"><button class="btn" id="center-live">进行中</button><button class="btn" id="center-archived">已归档</button>
      <button class="btn" id="center-history">导出记录</button><button class="btn plum" id="center-merge">合并所选为新计划</button></div>
    <div class="stack small desk-list" id="center-rows"></div><p class="error-text" id="center-error"></p>
  </div>`);
  const list=query(dialog,'#center-rows');
  const error=query(dialog,'#center-error');
  const merge=query<HTMLButtonElement>(dialog,'#center-merge');
  const checked=new Set<string>();
  let archive=false;
  let busy=false;
  async function perform(action:()=>Promise<void>):Promise<void>{
    if(busy)return;
    busy=true;
    error.textContent='';
    try{await action();}catch(e){error.textContent=String(e);}
    finally{busy=false;}
  }
  function control(id:string,title:string,action:()=>Promise<void>):HTMLButtonElement{
    const b=button('center-'+id,title,'btn');
    b.onclick=()=>void perform(action);
    return b;
  }
  function history():void{
    merge.hidden=true;
    list.replaceChildren();
    deliveries(app).forEach((entry,i)=>{
      const row=element('div','source-line row wrap','');
      row.append(element('span','grow',new Date(entry.at).toLocaleString()+' · '+entry.name+' · '+entry.count+' 张\n'+entry.path),
        control('open-'+i,'打开',()=>native<void>('workspace_open',{directory:entry.path,child:''})),
        control('link-'+i,'加入图库',async()=>{await link(entry.path);dialog.close();}));
      list.append(row);
    });
    if(!list.childElementCount) list.append(element('p','muted','暂无文件夹导出记录'));
  }
  function render():void{
    checked.clear();list.replaceChildren();error.textContent='';
    merge.hidden=archive;
    merge.disabled=true;
    const rows=plansFor(app).filter(p=>!!p.archived===archive);
    rows.forEach((p,i)=>{
      const row=element('div','source-line stack small','');
      const top=element('div','row','');
      const box=element('input','','');
      box.id='center-check-'+i;
      box.type='checkbox';
      box.hidden=archive||!!p.sharedWorkspace;
      box.onchange=()=>{if(box.checked)checked.add(p.id);else checked.delete(p.id);merge.disabled=checked.size<2;};
      const raw=localStorage.getItem(countKey(app,p));
      const stats:Count|null=raw?JSON.parse(raw):null;
      const label=stats?`${stats.passed} 通过 · ${stats.rejected} 拒绝 · ${stats.pending} 待审 / ${stats.total}`:'未打开';
      top.append(box,element('strong','grow',p.name+(p.sharedWorkspace?' · MCP':'')),element('span','muted',label));
      const paths=element('span','muted',[(p.updated?new Date(p.updated).toLocaleString():''),...(p.sources??[]).map(s=>s.name),...p.directories,...(p.sharedWorkspace?[p.sharedWorkspace]:[]),...(p.picked?['选图 '+(p.picked.ids.length+p.picked.files.length)+' 张']:[])].filter(Boolean).join(' · '));
      const actions=element('div','row wrap','');
      if(!archive)actions.append(control('continue-'+i,'继续',async()=>{const session=await prepare(p,app);await begin(session);rememberPlan(app,p);changed();dialog.close();}));
      if(!p.sharedWorkspace && !archive){
        actions.append(control('clone-'+i,'复制来源',async()=>{
          rememberPlan(app,{...p,id:crypto.randomUUID(),name:p.name.slice(0,84)+' 副本'});changed();render();
        }),control('relink-'+i,'重新关联',async()=>{
          const roots=[...new Set([...p.directories,...(p.picked?.files??[]).map(f=>f.directory)])];
          if(!roots.length)throw new Error('此计划没有外置目录。');
          const edit=createDialog('center-relink','选择要替换的目录');
          const body=element('div','panel-body stack','');
          const note=element('p','error-text','');
          roots.forEach((root,j)=>{
            const pick=button('relink-root-'+j,root,'source-entry');
            pick.onclick=async()=>{
              try{
                const target=await chooseDesktopDirectory('选择新的来源目录');
                if(!target)return;
                const directories=p.directories.map(path=>path===root?target:path);
                const files:Entry[]=[];
                for(const entry of p.picked?.files??[]){
                  if(entry.directory!==root){files.push(entry);continue;}
                  const next=await native<Entry>('dataset_entry',{directory:target,key:entry.key});
                  files.push(next);
                }
                const updated={...p,directories,...(p.picked?{picked:{ids:p.picked.ids,files}}:{})};
                const test=await prepare(updated,app);
                if(!await confirmAction(`关联到 ${target}，共 ${test.group.images.length} 张。图片版本改变的项目将重新待审。`))return;
                rememberPlan(app,updated);edit.close();changed();render();
              }catch(e){note.textContent=String(e);}
            };
            body.append(pick);
          });
          body.append(note);edit.append(body);edit.onclose=()=>edit.remove();edit.showModal();
        }));
      }
      actions.append(control('archive-'+i,archive?'恢复':'归档',async()=>{
        savePlans(app,plansFor(app).map(q=>q.id===p.id?{...q,archived:!archive}:q));changed();render();
      }));
      if(archive)actions.append(control('delete-'+i,'移除计划',async()=>{
        if(!await confirmAction('移除本机计划入口「'+p.name+'」？原图、共享计划和导出目录保留。'))return;
        savePlans(app,plansFor(app).filter(q=>q.id!==p.id));changed();render();
      }));
      row.append(top,paths,actions);list.append(row);
    });
    if(!rows.length)list.append(element('p','muted',archive?'暂无归档':'还没有工作计划'));
  }
  merge.onclick=()=>void perform(async()=>{
    const plans=plansFor(app).filter(p=>checked.has(p.id)&&!p.sharedWorkspace);
    if(plans.length<2)return;
    const files=new Map(plans.flatMap(p=>p.picked?.files??[]).map(f=>[joinFile(f.directory,f.key).toLowerCase(),f]));
    const ids=[...new Set(plans.flatMap(p=>p.picked?.ids??[]))];
    const sources=[...new Map(plans.flatMap(p=>p.sources??[]).map(s=>[s.id,s])).values()];
    const directories=[...new Set(plans.flatMap(p=>p.directories))];
    const plan={id:crypto.randomUUID(),name:'合并 · '+plans[0]!.name.slice(0,76),directories,sources,...(files.size||ids.length?{picked:{ids,files:[...files.values()]}}:{})};
    const session=await prepare(plan,app);
    if(!await confirmAction(`合并 ${plans.length} 个计划的来源，共 ${session.group.images.length} 张，重新独立审核？`))return;
    rememberPlan(app,plan);render();changed();
  });
  query(dialog,'#center-live').onclick=()=>{archive=false;render();};
  query(dialog,'#center-archived').onclick=()=>{archive=true;render();};
  query(dialog,'#center-history').onclick=history;
  return ()=>{archive=false;render();dialog.showModal();};
}
