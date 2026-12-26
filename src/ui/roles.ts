import { icon } from '../brand/logo';
import type { Role } from '../core/types';
import type { App } from './common';
import { confirmAction, blobImage, button, clearURLs, createDialog, element, query, rolePill, run } from './common';

const COLORS = ['#8842FD', '#16836B', '#CE6331', '#3379C1', '#C13A72', '#635B3F'];

export function roleLibrary(app: App) {
  const library = createDialog('roles-dialog', '角色库');
  const editor = createDialog('role-editor', '编辑角色');
  library.insertAdjacentHTML('beforeend', `<div class="panel-body stack">
    <div class="row spaced"><span id="library-count" class="muted"></span>
      <button id="role-add" type="button" class="btn plum">${icon('plus')}新增角色</button></div>
    <div id="role-list" class="stack small"></div></div>`);
  editor.insertAdjacentHTML('beforeend', `<form id="role-form" class="panel-body stack">
    <div class="field-grid"><label class="field">角色名<input id="role-name" required maxlength="80"></label>
      <label class="field">角色色标<input id="role-color" type="color"></label></div>
    <label class="field">特征描述<textarea id="role-description" rows="2" placeholder="发色、配饰、服装等辨识特征"></textarea></label>
    <div class="field-grid"><label class="field">训练触发词<input id="role-trigger" placeholder="例如 robot_amber"></label>
      <label class="field">外扩留白（%）<input id="role-padding" type="number" min="0" max="50" step="1" placeholder="使用批次默认"></label></div>
    <label class="field">参考图（可多选）<input type="file" id="role-reference-input" multiple accept="image/*"></label>
    <div id="role-reference-list" class="reference-grid"></div>
    <div class="row spaced"><label class="check"><input type="checkbox" id="role-enabled">启用识别</label>
      <button id="role-save" type="submit" class="btn plum">保存角色</button></div></form>`);
  const rows = query(library, '#role-list');
  const form = query<HTMLFormElement>(editor, '#role-form');
  const name = query<HTMLInputElement>(editor, '#role-name');
  const desc = query<HTMLTextAreaElement>(editor, '#role-description');
  const trigger = query<HTMLInputElement>(editor, '#role-trigger');
  const padding = query<HTMLInputElement>(editor, '#role-padding');
  const color = query<HTMLInputElement>(editor, '#role-color');
  const enabled = query<HTMLInputElement>(editor, '#role-enabled');
  const refs = query<HTMLInputElement>(editor, '#role-reference-input');
  const referencesGrid = query(editor, '#role-reference-list');
  const save = query<HTMLButtonElement>(editor, '#role-save');
  const urls: string[] = [];
  const libraryURLs: string[] = [];
  let current: Role | null = null;
  let references: Blob[] = [];
  let building = false;

  function thumbnails(): void {
    clearURLs(urls);
    referencesGrid.replaceChildren(...references.map((file, index) => {
      const tile = element('div', 'reference-tile', '');
      const remove = button(`reference-remove-${index}`, '', 'btn icon-button');
      remove.innerHTML = icon('close');
      remove.setAttribute('aria-label', `移除参考图 ${index + 1}`);
      remove.onclick = () => { references = references.filter((_, i) => i !== index); thumbnails(); };
      tile.append(blobImage(file, `参考图 ${index + 1}`, '', urls), remove);
      return tile;
    }));
    refs.setCustomValidity(references.length ? '' : '至少添加一张角色参考图');
  }

  function edit(role: Role | null): void {
    if (building) return;
    current = role;
    references = role ? [...role.references] : [];
    name.value = role?.name ?? '';
    desc.value = role?.description ?? '';
    trigger.value = role?.trigger ?? '';
    padding.value = role?.padding === undefined ? '' : String(Math.round(role.padding * 100));
    color.value = role?.color ?? COLORS[app.state.roles.length % COLORS.length]!;
    refs.value = '';
    enabled.checked = role?.enabled ?? true;
    query(editor, '#role-editor-title').textContent = role ? '编辑角色' : '新增角色';
    thumbnails();
    editor.showModal();
  }

  function render(): void {
    clearURLs(libraryURLs);
    query(library, '#library-count').textContent = `${app.state.roles.length} 个角色 · ${app.state.roles.filter(role => role.enabled).length} 个启用`;
    if (!app.state.roles.length) {
      rows.replaceChildren(element('p', 'empty-state', '添加角色和参考图，即可在视频中查找同一角色。'));
      return;
    }
    rows.replaceChildren(...app.state.roles.map(role => {
      const row = element('article', 'role-library-row', '');
      const meta = element('div', 'stack small grow', '');
      meta.append(rolePill(role.name, role.color), element('span', 'muted', `${role.references.length} 张参考图 · ${role.enabled ? '启用' : '停用'}`));
      row.append(blobImage(role.references[0]!, role.name, 'role-thumb', libraryURLs), meta);
      const editButton = button(`role-edit-${role.id}`, '编辑', 'btn');
      const remove = button(`role-remove-${role.id}`, '移除', 'btn');
      editButton.onclick = () => edit(role);
      remove.onclick = async () => {
        if (!await confirmAction(`从角色库移除「${role.name}」？已保存的图库图像会保留。`)) return;
        run(app, async () => { await app.storage.deleteRole(role.id); await app.refreshRoles(); render(); });
      };
      row.append(editButton, remove);
      return row;
    }));
  }

  refs.onchange = () => {
    references = [...references, ...Array.from(refs.files ?? [])];
    refs.value = '';
    thumbnails();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (building) return;
    run(app, async () => {
      if (!name.value.trim()) throw new Error('请输入有效的角色名');
      building = true;
      save.disabled = true;
      const role: Role = { id: current?.id ?? crypto.randomUUID(), name: name.value.trim(), description: desc.value.trim(),
        trigger: trigger.value, color: color.value, enabled: enabled.checked, references: [...references],
        ...(padding.value === '' ? {} : { padding: padding.valueAsNumber / 100 }) };
      try {
        for (const [index, file] of role.references.entries()) {
          try {
            const decoded = await createImageBitmap(file);
            decoded.close();
          } catch (error) {
            throw new Error(`第 ${index + 1} 张参考图无法解码`, { cause: error });
          }
        }
        await app.storage.putRole(role);
        await app.refreshRoles();
        editor.close();
        render();
        app.notice(`已保存角色「${role.name}」`, 'ok');
      } finally {
        building = false;
        save.disabled = false;
      }
    });
  };
  query<HTMLButtonElement>(library, '#role-add').onclick = () => edit(null);
  library.onclose = () => clearURLs(libraryURLs);
  editor.onclose = () => clearURLs(urls);
  return () => { render(); library.showModal(); };
}
