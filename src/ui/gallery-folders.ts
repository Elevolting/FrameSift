import { chooseDesktopDirectory, native } from '../core/runtime';
import { button, createDialog, query, run } from './common';
import type { App } from './common';
import { recordUndo } from './gallery-actions';
import { joinFile } from './gallery-location';

export function folderUndo(app: App, message: string, label: string, restore: () => Promise<void>): HTMLButtonElement {
  const undo = button('gallery-undo-folder-' + crypto.randomUUID(), label, 'btn');
  undo.onclick = () => run(app, async () => {
    undo.disabled = true;
    try {
      await restore();
      undo.dispatchEvent(new Event('completed'));
      undo.closest('.notice')?.remove();
    } finally { undo.disabled = false; }
  });
  recordUndo(app,message,undo);
  return undo;
}

export function folderDialog(app: App, created: (path: string, mode: string) => Promise<void>, removed: (path: string) => Promise<void>) {
  const dialog = createDialog('new-folder', '新建文件夹');
  dialog.insertAdjacentHTML('beforeend', `
    <form class="panel-body stack">
      <div class="row">
        <label class="field grow">创建位置<input id="new-folder-parent" required placeholder="选择或粘贴父目录完整路径"></label>
        <button id="new-folder-choose" class="btn" type="button">选择位置</button>
      </div>
      <label class="field">文件夹名称<input id="new-folder-name" required maxlength="255" autocomplete="off"></label>
      <label class="field">创建后<select id="new-folder-mode"><option value="">打开空文件夹</option><option value="copy">复制所选图片和 TXT</option><option value="move">移动所选图片和 TXT</option></select></label>
      <p class="error-text" role="alert" id="new-folder-error"></p>
      <div class="row"><button class="btn plum" id="new-folder-create" type="submit">创建并打开</button>
        <button class="btn" type="button" id="new-folder-cancel">取消</button></div>
    </form>`);
  const form = query<HTMLFormElement>(dialog, 'form');
  const mode = query<HTMLSelectElement>(form,'#new-folder-mode');
  const parent = query<HTMLInputElement>(form, '#new-folder-parent');
  const name = query<HTMLInputElement>(form, '#new-folder-name');
  const error = query(form, '#new-folder-error');
  const choose = query<HTMLButtonElement>(form, '#new-folder-choose');
  const submit = query<HTMLButtonElement>(form, '#new-folder-create');
  query(form, '#new-folder-cancel').onclick = () => dialog.close();
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  choose.onclick = async () => {
    try {
      const path = await chooseDesktopDirectory('选择新文件夹的创建位置');
      if (path) { parent.value = path; name.focus(); }
    } catch (reason) { error.textContent = String(reason); }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const directory = parent.value.trim();
    const leaf = name.value;
    error.textContent = '';
    const controls = dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button');
    for (const control of controls) control.disabled = true;
    try {
      const token = await native<string>('create_folder', { directory, name: leaf });
      const path = joinFile(directory, leaf);
      dialog.close();
      const undo = folderUndo(app, '已新建 ' + path, '撤销新建', async () => {
        await native<void>('undo_folder', { token });
        await removed(path);
      });
      undo.addEventListener('expired', () => run(app, () => native<void>('forget_folder_undo', { token })));
      run(app, () => created(path,mode.value));
    } catch (reason) { error.textContent = String(reason); }
    finally { for (const control of controls) control.disabled = false; }
  };
  return (directory: string, count:number, movable:boolean) => {
    mode.parentElement!.hidden = !count;
    mode.options[2]!.disabled = !movable;
    mode.value = count ? 'copy' : '';
    submit.textContent = count ? '创建 · 已选 ' + count + ' 张' : '创建并打开';
    parent.value = directory;
    name.value = '';
    error.textContent = '';
    dialog.showModal();
    (directory ? name : parent).focus();
  };
}
