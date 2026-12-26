import type { Asset } from './gallery-meta';
import type { Desk } from './gallery-desk';
import { undoGallery } from './gallery-actions';
import { galleryWindow } from './gallery-window';
import { galleryMarquee } from './gallery-marquee';
import { button, createDialog, element, run } from './common';
import type { App } from './common';

export function confirmRemoval(title: string, warning: string, names: readonly string[]): Promise<boolean> {
  const dialog = createDialog('confirm-action', title);
  const actions = element('footer', 'panel-foot', '');
  const cancel = button('confirm-cancel', '取消', 'btn');
  const accept = button('confirm-accept', `确认操作 · ${names.length} 张`, 'btn batch-remove');
  cancel.onclick = () => dialog.close();
  accept.onclick = () => dialog.close('yes');
  const list = element('ol', 'batch-targets', '');
  list.append(...names.map(name => element('li', '', name)));
  actions.append(cancel, accept);
  dialog.append(element('p', 'panel-body', warning), list, actions);
  return new Promise(resolve => {
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
    dialog.showModal();
    cancel.focus();
  });
}

export function gallerySelection<T extends Asset>(desk: Desk, app: App, prefix: string, grid: HTMLElement, label: string,
  remove: (items: readonly T[]) => Promise<void>, selectionChanged: (count: number) => void) {
  const bar = element('div', 'row wrap batch-bar', '');
  bar.id = prefix + '-selection';
  const count = element('strong', 'batch-count', '');
  count.id = prefix + '-selected';
  count.setAttribute('aria-live', 'polite');
  const action = (suffix: string, title: string) => button(prefix + '-select-' + suffix, title, 'btn');
  const loaded = action('loaded', '选已加载');
  const all = action('all', '全选当前筛选');
  const clear = action('clear', '取消选择');
  const drop = button(prefix + '-remove-selected', label, 'btn batch-remove');
  const hint = element('span', 'muted grow', 'Shift 连选 · Ctrl+A 全选');
  bar.append(count, loaded, all, clear, hint, drop);
  grid.before(bar);
  let selected = new Set<number>();
  let previous = new Set<number>();
  const boxes = new Map<number, HTMLInputElement>();
  let scope: readonly T[] = [];
  let anchor = -1;
  let busy = false;

  function setRange(index: number, range: boolean, checked: boolean): void {
    const from = range && anchor >= 0 ? anchor : index;
    for (let i = Math.min(from, index); i <= Math.max(from, index); i++) {
      if (checked) selected.add(i);
      else selected.delete(i);
    }
    anchor = index;
    refresh();
  }

  const viewport=galleryWindow(grid,(card,i)=>{
    boxes.delete(i);
    card.querySelector('img')?.dispatchEvent(new Event('detach'));
  });
  const marquee = galleryMarquee(viewport.bounds,grid, bar, () => busy, () => selected, next => {
    selected = next;
    anchor = -1;
    refresh();
  }, (index, range) => setRange(index, range, !selected.has(index)));

  function refresh(): void {
    desk.sync(scope,previous,selected);
    previous = new Set(selected);
    bar.hidden = !scope.length;
    selectionChanged(selected.size);
    hint.textContent = '';
    count.textContent = `当前已选 ${selected.size} / ${scope.length} 张`;
    all.textContent = `全选当前筛选（${scope.length}）`;
    loaded.hidden = !!viewport.bounds() || boxes.size === scope.length;
    loaded.disabled = busy || !boxes.size;
    all.disabled = busy || selected.size === scope.length;
    clear.disabled = drop.disabled = busy || !selected.size;
    drop.textContent = selected.size ? `${label}（${selected.size}）` : label;
    for (const [i, box] of boxes) {
      if (box.checked !== selected.has(i)) box.checked = selected.has(i);
      if (box.disabled !== busy) box.disabled = busy;
    }
  }

  function reset(items: readonly T[]): void {
    viewport.reset();
    marquee.reset();
    scope = items;
    selected = new Set<number>();
    scope.forEach((a,i)=>{ if (desk.has(a)) selected.add(i); });
    previous = new Set(selected);
    boxes.clear();
    anchor = -1;
    refresh();
  }

  function attach(card: HTMLElement, index: number, name: string): void {
    marquee.attach(card, index);
    const wrap = element('label', 'batch-box', '');
    const check = element('input', '', '');
    check.type = 'checkbox';
    check.id = prefix + '-check-image-' + index;
    check.setAttribute('aria-label', '选择图片 ' + name);
    wrap.title = '选择图片，按住 Shift 连选';
    wrap.append(check);
    card.prepend(wrap);
    boxes.set(index, check);
    check.checked = selected.has(index);
    check.disabled = busy;
    loaded.hidden = !!viewport.bounds() || boxes.size === scope.length;
    loaded.disabled = busy;
    check.onclick = event => setRange(index, event.shiftKey, check.checked);
  }

  loaded.onclick = () => { selected = new Set(boxes.keys()); anchor = -1; refresh(); };
  all.onclick = () => { scope.forEach((_, i) => selected.add(i)); anchor = -1; refresh(); };
  clear.onclick = () => { selected.clear(); anchor = -1; refresh(); };
  drop.onclick = () => run(app, async () => {
    if (busy || !selected.size) return;
    busy = true;
    refresh();
    try { await remove(scope.filter((_, index) => selected.has(index))); }
    finally { busy = false; refresh(); }
  });

  window.addEventListener('keydown', event => {
    if (marquee.active()) {
      if (event.code === 'Escape') { event.preventDefault(); marquee.cancel(); }
      return;
    }
    if (event.defaultPrevented || event.repeat || busy || event.altKey || event.shiftKey || event.metaKey ||
        !grid.getClientRects().length || document.querySelector('dialog[open]') ||
        (event.target instanceof Element && event.target.closest('input:not([type=checkbox]),textarea,select,[contenteditable]'))) return;
    if (event.ctrlKey && event.code === 'KeyZ') {
      event.preventDefault();
      undoGallery();
    }
    if (bar.hidden) return;
    if (!event.ctrlKey && event.code === 'Space' && !(event.target instanceof Element && event.target.closest('button, input:not(.batch-box input)'))) {
      const card = grid.querySelector<HTMLElement>('[data-selection-index="' + (anchor >= 0 ? anchor : [...selected][0] ?? 0) + '"]');
      if (card) {event.preventDefault(); card.querySelector<HTMLButtonElement>('.gallery-image-button')?.click();}
    }
    if (event.ctrlKey && event.code === 'KeyA') { event.preventDefault(); all.click(); }
    if (!event.ctrlKey && selected.size && event.code === 'Delete') { event.preventDefault(); drop.click(); }
    if (!event.ctrlKey && event.code === 'Escape') clear.click();
  });
  reset([]);
  function focus(index:number):void {
    selected = new Set([index]);
    anchor = index;
    refresh();
  }
  return { windowed:viewport.open, attach, reset, focus, selected:(i:number)=>selected.has(i), busy: () => busy, picked: () => scope.filter((_, i) => selected.has(i)), targets: () => scope.filter((_, i) => !selected.size || selected.has(i)) };
}
