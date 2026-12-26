import { button, createDialog, element, query, run } from './common';
import type { App } from './common';

export interface Command { id: string; label: string; click: () => void }
export function actions(event: MouseEvent, commands: Command[]): void {
  event.preventDefault();
  event.stopPropagation();
  document.getElementById('gallery-context')?.remove();
  const menu = element('div','panel stack gallery-context','');
  menu.id = 'gallery-context';
  for (const action of commands) {
    const row = button('context-' + action.id,action.label,'source-entry');
    row.onclick = () => { close(); action.click(); };
    menu.append(row);
  }
  function close(): void {
    menu.remove();
    controller.abort();
  }
  const controller = new AbortController();
  const options = { signal: controller.signal };
  document.body.append(menu);
  menu.style.left = Math.max(4,Math.min(innerWidth - menu.offsetWidth - 10,event.clientX)) + 'px';
  menu.style.top = Math.max(4,Math.min(innerHeight - menu.offsetHeight - 10,event.clientY)) + 'px';
  window.addEventListener('pointerdown', e => { if (!menu.contains(e.target as Node)) close(); }, options);
  window.addEventListener('blur',close,options);
  window.addEventListener('keydown',e => { if (e.code === 'Escape') { e.preventDefault(); close(); } }, { ...options, capture: true });
  window.addEventListener('scroll',close,options);
}

export function requestName(app: App, label: string, value: string, commit: (name: string) => Promise<void>): void {
  const dialog = createDialog('gallery-rename',label);
  const form = element('form','panel-body row','');
  const input = element('input','grow','');
  input.id = 'rename-value';
  input.required = true;
  input.value = value;
  const confirm = button('rename-save','保存','btn plum');
  confirm.type = 'submit';
  form.append(input,confirm);
  dialog.append(form);
  form.onsubmit = event => {
    event.preventDefault();
    const name = input.value.trim();
    dialog.close();
    if (name && name !== value) run(app,() => commit(name));
  };
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  input.select();
}

export function previewKeys(dialog: HTMLDialogElement, move: (step: number) => void, index: number, count: number): void {
  dialog.querySelector('.preview-nav')?.remove();
  const nav = element('div','row preview-nav','');
  const prev = button(dialog.id + '-prev','←','btn');
  const next = button(dialog.id + '-next','→','btn');
  prev.disabled = index <= 0;
  next.disabled = index + 1 >= count;
  prev.onclick = () => move(-1);
  next.onclick = () => move(1);
  nav.append(prev,element('span','muted',`${index + 1} / ${count}`),next);
  query(dialog,'.panel-head').insertBefore(nav,query(dialog,'.panel-head').lastElementChild);
  if (dialog.open) query<HTMLButtonElement>(dialog,'#'+dialog.id+'-close').focus({preventScroll:true});
  dialog.onkeydown = e => {
    if(e.code==='Delete' && !e.repeat) {
      e.preventDefault();e.stopPropagation();
      dialog.querySelector<HTMLButtonElement>('#library-one-delete,#preview-delete')?.click();
      return;
    }
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight' || e.code === 'Space') {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Space') dialog.close();
      else (e.code === 'ArrowLeft' ? prev : next).click();
    }
  };
}

export function recycled(app:App,message:string):void {
  const action=button('gallery-undo-recycle-'+crypto.randomUUID(),'恢复方式','btn');
  action.onclick=()=>app.notice('请在 Windows 回收站还原，再回图库按 F5。更早的操作可从历史单独撤销。','info');
  recordUndo(app,message,action);
}

export function undoGallery(): void {
  document.querySelector<HTMLButtonElement>('#gallery-history-list button')?.click();
}

export function historyPanel(root:HTMLElement):void {
  const dialog=createDialog('gallery-history','操作历史');
  const list=element('div','stack panel-body desk-list','');
  list.id='gallery-history-list';
  dialog.append(list);
  const undo=query<HTMLButtonElement>(root,'#desk-undo');
  const show=query<HTMLButtonElement>(root,'#desk-history');
  show.onclick=()=>dialog.showModal();
  function update():void {
    undo.disabled=show.disabled=!list.childElementCount;
    undo.title=list.firstElementChild?.firstElementChild?.textContent ?? '没有可撤销的操作';
  }
  new MutationObserver(update).observe(list,{childList:true});
  update();
}

export function recordUndo(app:App,message:string,undo:HTMLButtonElement):void {
  const list=query(document,'#gallery-history-list');
  const row=element('div','row','');
  const execute=button('history-'+undo.id,undo.textContent!,'btn');
  row.append(element('span','grow',message),execute);
  list.prepend(row);
  execute.onclick=()=>{
    if(undo.disabled) return;
    query<HTMLDialogElement>(document,'#gallery-history').close();
    undo.click();
  };
  undo.addEventListener('completed',()=>row.remove(),{once:true});
  row.addEventListener('expire',()=>{
    undo.dispatchEvent(new Event('expired'));
    undo.closest('.notice')?.remove();
    row.remove();
  });
  if(list.childElementCount>20) list.lastElementChild!.dispatchEvent(new Event('expire'));
  app.notice(message,'ok',undo);
  const notices = document.querySelectorAll('#notifications [id^="gallery-undo-"]');
  for (const action of [...notices].slice(2)) action.closest('.notice')?.remove();
}
