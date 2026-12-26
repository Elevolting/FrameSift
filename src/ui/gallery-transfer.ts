import { relocatePlans } from './review-plan';
import { joinFile } from './gallery-location';
import { native } from '../core/runtime';
import { normalizeCaption } from '../core/exporter';
import { assetKey, assetName, assetPath } from './gallery-meta';
import type { Asset, Meta } from './gallery-meta';
import { folderUndo } from './gallery-folders';
import { confirmAction } from './common';
import type { App } from './common';

export type Action = 'copy' | 'move';
interface Receipt { token: string; id: string; entry:import('../core/library').DiskEntry }

async function transfer(asset: Asset, destination: string, name: string, action: Action): Promise<Receipt> {
  if ('png' in asset) {
    if (action === 'move') throw new Error('本机图库和工作区请使用复制，原记录由图库管理。');
    const caption = normalizeCaption(asset.trigger,asset.caption) || null;
    const header = JSON.stringify({directory:destination,name,caption}) + '\n';
    return native<Receipt>('transfer_png',await new Blob([header,asset.png]).arrayBuffer());
  }
  if (!asset.directory || !asset.stamp) throw new Error('请刷新图片目录再试。');
  const item = { directory: asset.directory, key: asset.path, id: asset.stamp, destination };
  return native<Receipt>('transfer_image',{item, name, action});
}

export async function transferBatch(app: App, assets: readonly Asset[], destination: string, action: Action,
  rename: string | string[] | null, meta: Meta, refresh: (removed: string[]) => Promise<void>): Promise<void> {
  if (!assets.length) throw new Error('请先选择图片。');
  if (action === 'move' && assets.some(a=>'png' in a)) throw new Error('仅外置原图支持移动，请使用复制。');
  if (action === 'move' && !rename && !await confirmAction(`将 ${assets.length} 张图片和配对 TXT 移到 ${destination}？私人计划随文件更新，共享计划需重新关联。`)) return;
  const done: { asset: Asset; receipt: Receipt }[] = [];
  const failed: string[] = [];
  const progress=document.querySelector<HTMLElement>('#desk-job')!;
  progress.hidden=false;
  let cancelled=false;
  progress.onclick=()=>{cancelled=true;};
  for (const [i,asset] of assets.entries()) {
    if(cancelled) {failed.push('已取消，剩余 '+(assets.length-i)+' 张未执行');break;}
    progress.textContent=`${i+1}/${assets.length} · 取消`;
    try {
      const folder=Array.isArray(rename)?assetPath(asset).slice(0,-assetName(asset).length):destination;
      const name=Array.isArray(rename)?rename[i]!:rename ?? assetName(asset);
      if(rename && name===assetName(asset))continue;
      const receipt = await transfer(asset,folder,name,action);
      if (!receipt || !receipt.token || !receipt.id) throw new Error('文件回执无效，请检查目标目录。');
      done.push({asset,receipt});
      if(action==='move') relocatePlans(app,assetPath(asset),joinFile(receipt.entry.directory,receipt.entry.key));
      if(receipt.entry.asset!==assetKey(asset)) meta.patch(receipt.entry.asset,meta.get(assetKey(asset)));
    } catch (error) { failed.push(assetPath(asset) + ' · ' + String(error)); }
  }
  progress.hidden=true;
  progress.onclick=null;
  const label = rename ? '重命名' : action === 'move' ? '移动' : '复制';
  if (done.length) {
    const undo=folderUndo(app,`已${label} ${done.length} 张 · ${destination}`,'撤销' + label,async () => {
      const removed: string[] = [];
      try {
        while (done.length) {
          const { receipt,asset } = done.at(-1)!;
          await native<void>('undo_transfer',{token:receipt.token});
          if(action==='move') relocatePlans(app,joinFile(receipt.entry.directory,receipt.entry.key),assetPath(asset));
          removed.push(receipt.entry.asset);
          done.pop();
        }
      } finally { await refresh(removed); }
    });
    undo.addEventListener('expired',()=>{ void native<void>('forget_transfers',{tokens:done.map(d=>d.receipt.token)}).catch((e:Error)=>app.notice(e.message,'error')); });
    await refresh(action === 'move' ? done.map(({asset})=>assetKey(asset)) : []);
  }
  if (failed.length) throw new Error(`${failed.length} 张未完成。${failed.join('\n')}`);
}
