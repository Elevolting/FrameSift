import { native } from '../core/runtime';
import { normalizeCaption } from '../core/exporter';
import { assetKey, assetName, assetPath } from './gallery-meta';
import type { Asset, Meta } from './gallery-meta';
import { folderUndo } from './gallery-folders';
import { confirmAction } from './common';
import type { App } from './common';

export type Action = 'copy' | 'move';
interface Receipt { token: string; id: string }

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
  rename: string | null, meta: Meta, refresh: (removed: string[]) => Promise<void>): Promise<void> {
  if (!assets.length) throw new Error('请先选择图片。');
  if (action === 'move' && assets.some(a=>'png' in a)) throw new Error('仅外置原图支持移动，请使用复制。');
  if (action === 'move' && !rename && !await confirmAction(`将 ${assets.length} 张图片和配对 TXT 移到 ${destination}？已有终审计划仍引用原路径。`)) return;
  const done: { asset: Asset; receipt: Receipt }[] = [];
  const failed: string[] = [];
  for (const asset of assets) {
    try {
      const receipt = await transfer(asset,destination,rename ?? assetName(asset),action);
      if (!receipt || !receipt.token || !receipt.id) throw new Error('文件回执无效，请检查目标目录。');
      done.push({asset,receipt});
      meta.patch(receipt.id,meta.get(assetKey(asset)));
    } catch (error) { failed.push(assetPath(asset) + ' · ' + String(error)); }
  }
  const label = rename ? '重命名' : action === 'move' ? '移动' : '复制';
  if (done.length) {
    folderUndo(app,`已${label} ${done.length} 张 · ${destination}`,'撤销' + label,async () => {
      const removed: string[] = [];
      try {
        while (done.length) {
          const { receipt } = done.at(-1)!;
          await native<void>('undo_transfer',{token:receipt.token});
          removed.push(receipt.id);
          done.pop();
        }
      } finally { await refresh(removed); }
    });
    await refresh(action === 'move' ? done.map(({asset})=>assetKey(asset)) : []);
  }
  if (failed.length) throw new Error(`${failed.length} 张未完成。${failed.join('\n')}`);
}
