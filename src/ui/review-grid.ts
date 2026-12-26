import { cropPNG } from '../core/image-review';
import type { Decisions, Picture } from '../core/image-review';
import { imageBlob, resizeImage } from '../core/video';
import { blobImage, button, clearURLs, createDialog, element, query } from './common';

export function reviewGrid(jump: (item: Picture) => void) {
  const dialog = createDialog('proof-grid', '总览与改判');
  dialog.insertAdjacentHTML('beforeend', `<div class="panel-body stack">
    <div class="row wrap">
      <label class="field grow">按文件名或路径查找<input id="overview-find" type="search"></label>
      <label class="field">审核状态<select id="overview-filter"><option value="">全部图片</option>
        <option>待审</option><option>通过</option><option>拒绝</option><option>待定</option><option>修图</option><option>重裁</option><option>重标</option><option>疑似重复</option></select></label>
      <span id="overview-count" class="mono"></span>
    </div>
    <div id="overview-list"></div>
    <div class="row spaced"><button class="btn" id="overview-prev">上一页</button>
      <span class="muted">点击缩略图回到单张审核。通过项按实际裁框预览。</span>
      <button class="btn" id="overview-next">下一页</button></div>
  </div>`);
  const filter = query<HTMLSelectElement>(dialog, '#overview-filter');
  const search = query<HTMLInputElement>(dialog, '#overview-find');
  const prev = query<HTMLButtonElement>(dialog, '#overview-prev');
  const next = query<HTMLButtonElement>(dialog, '#overview-next');
  const list = query(dialog, '#overview-list');
  const urls: string[] = [];
  let pictures: Picture[] = [];
  let decisions: Decisions = {};
  let offset = 0;
  let generation = 0;
  const size = 24;
  async function render(): Promise<void> {
    const token = ++generation;
    clearURLs(urls);
    const word = search.value.trim().toLowerCase();
    const rows = pictures.filter(p => (!filter.value || (decisions[p.id]?.decision ?? '待审') === filter.value)
      && p.path.toLowerCase().includes(word));
    prev.disabled = !offset;
    next.disabled = offset + size >= rows.length;
    query(dialog, '#overview-count').textContent = rows.length ? `${offset + 1}–${Math.min(offset + size, rows.length)} / ${rows.length}` : '没有匹配项';
    list.replaceChildren();
    list.scrollTop = 0;
    for (const [i, item] of rows.slice(offset, offset + size).entries()) {
      const mark = decisions[item.id];
      const action = button('overview-image-' + i, '', 'overview-item');
      action.title = item.path;
      action.onclick = () => { dialog.close(); jump(item); };
      action.append(element('span', 'truncate', (mark?.decision ?? '待审') + ' · ' + item.path.split('/').at(-1)));
      list.append(action);
      try {
        const data = await item.read();
        if (generation !== token) return;
        const view = mark?.crop ? await cropPNG(data, mark.crop) : data;
        const thumb = await imageBlob(await resizeImage(view, 300), 'image/jpeg');
        if (generation !== token) return;
        action.prepend(blobImage(thumb, item.path, '', urls));
      } catch (error) {
        if (generation !== token) return;
        action.prepend(element('span', 'error-text', String(error)));
      }
    }
  }
  search.oninput = filter.onchange = () => { offset = 0; void render(); };
  prev.onclick = () => { offset -= size; void render(); };
  next.onclick = () => { offset += size; void render(); };
  dialog.onclose = () => { generation++; pictures = []; decisions = {}; clearURLs(urls); list.replaceChildren(); };
  return (items: Picture[], marks: Decisions, status: string) => {
    filter.value = status;
    search.value = '';
    pictures = items;
    decisions = marks;
    offset = 0;
    dialog.showModal();
    void render();
  };
}
