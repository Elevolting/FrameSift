import { exportZip } from '../core/exporter';
import { native } from '../core/runtime';
import type { GalleryItem } from '../core/types';
import { button, run } from './common';
import type { App } from './common';

export async function exportZipSelection(app: App, items: readonly GalleryItem[]): Promise<void> {
  const result = await exportZip(items, app.project ? await app.output('exports') : null, app.project);
  if (result.kind === 'cancelled') return app.notice('已取消 ZIP 导出', 'info');
  if (result.kind === 'web') {
    return app.notice(app.project ? `已导出 ${items.length} 张图像到 ZIP 导出目录` : '已请求浏览器下载 ZIP', 'ok');
  }
  const { path } = result;
  const directory = path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1);
  const open = button('reveal-exported-zip', '打开所在文件夹', 'btn');
  open.onclick = () => run(app, () => native<void>('workspace_open', { directory, child: '' }));
  app.notice(`已导出 ${items.length} 张图像 · ZIP\n${path}`, 'ok', open);
}
