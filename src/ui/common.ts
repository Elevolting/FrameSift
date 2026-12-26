import { icon } from '../brand/logo';
import type { Storage } from '../core/storage';
import { cropSourceFramesBatch, cropSourceFrameWithProvenance } from '../core/runtime';
import type { Playback, PreparedVideo, SourceFrameCrop } from '../core/runtime';
import type { AppState, Box, CropProvenance, GalleryItem, Match, Page, Rect, Role, Size, Source } from '../core/types';
import { capture, imageBlob } from '../core/video';

export interface App {
  state: AppState;
  storage: Storage;
  registry: Storage;
  project: import('../core/project').Project | null;
  output(name: import('../core/project-files').Output): Promise<AppState['directory']>;
  busy(): boolean;
  go(page: Page): void;
  notice(message: string, kind: 'ok' | 'error' | 'info', action?: HTMLButtonElement): void;
  refreshRoles(): Promise<void>;
  saveGallery(items: readonly GalleryItem[], folder: 'captures' | 'gallery'): Promise<void>;
  refreshGallery(): Promise<void>;
  openSource(source: Source, time: number): Promise<void>;
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function query<K extends HTMLElement>(parent: ParentNode, selector: string): K {
  const node = parent.querySelector<K>(selector);
  if (!node) throw new Error(`界面节点缺失：${selector}`);
  return node;
}

export function button(id: string, label: string, style: string): HTMLButtonElement {
  const node = element('button', style, label);
  node.type = 'button';
  node.id = id;
  return node;
}

export function errorText(error: Error | object | string | number | boolean | null | undefined): string {
  return error instanceof Error ? error.message : String(error);
}

export function run(app: App, action: () => Promise<void>): void {
  void action().catch((error: Error) => app.notice(errorText(error), 'error'));
}

export function rolePill(label: string, color: string): HTMLElement {
  const node = element('span', 'role-pill', label);
  const dot = element('span', 'role-dot', '');
  dot.style.backgroundColor = color;
  node.prepend(dot);
  return node;
}

export function clock(time: number): string {
  const ms = Math.max(0, Math.round(time * 1000));
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor(ms / 1000) % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export function keyLabel(code: string): string {
  const labels: Record<string, string> = { Space: '空格', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' };
  return labels[code] ?? code.replace(/^(?:Key|Digit)/, '');
}

export function sectionHeading(title: string, description: string): string {
  return `<div class="page-heading"><div><h1>${title}</h1><p>${description}</p></div></div>`;
}

export function selectOptions(select: HTMLSelectElement, options: ReadonlyArray<readonly [string, string]>): void {
  const previous = select.value;
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  if (options.some(([value]) => value === previous)) select.value = previous;
}

export function blobImage(blob: Blob, alt: string, className: string, urls: string[]): HTMLImageElement {
  const image = element('img', className, '');
  image.alt = alt;
  image.decoding = 'async';
  const url = URL.createObjectURL(blob);
  urls.push(url);
  image.src = url;
  return image;
}

export function clearURLs(urls: string[]): void {
  for (const url of urls) URL.revokeObjectURL(url);
  urls.length = 0;
}

export function createDialog(id: string, title: string): HTMLDialogElement {
  const dialog = element('dialog', 'dialog', '');
  dialog.id = id;
  dialog.setAttribute('aria-labelledby', id + '-title');
  const header = element('header', 'panel-head', '');
  const heading = element('h2', '', title);
  heading.id = id + '-title';
  const close = button(id + '-close', '', 'btn icon-button');
  close.innerHTML = icon('close');
  close.setAttribute('aria-label', '关闭');
  close.onclick = () => dialog.close();
  header.append(heading, close);
  dialog.append(header);
  document.body.append(dialog);
  return dialog;
}

export function confirmAction(message: string): Promise<boolean> {
  const dialog = createDialog('confirm-action', '确认操作');
  const actions = element('footer', 'panel-foot', '');
  const cancel = button('confirm-cancel', '取消', 'btn');
  const accept = button('confirm-accept', '继续', 'btn ink');
  cancel.onclick = () => dialog.close();
  accept.onclick = () => dialog.close('yes');
  actions.append(cancel, accept);
  dialog.append(element('p', 'panel-body', message), actions);
  return new Promise(resolve => {
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
    dialog.showModal();
    cancel.focus();
  });
}

export function toBox(rect: Rect, size: Size): Box {
  return [rect.y / size.height * 1000, rect.x / size.width * 1000,
    (rect.y + rect.height) / size.height * 1000, (rect.x + rect.width) / size.width * 1000];
}

interface CapturedCrop {
  png: Blob;
  rect: Rect;
  provenance: CropProvenance & { finalBox: Box };
}

function nativeCrop({ png, crop, pts, sourcePath, cropPath, rotation }: SourceFrameCrop, size: Size): CapturedCrop {
  return { png, rect: crop, provenance: { pts, sourcePath, cropPath, rotation, finalBox: toBox(crop, size) } };
}

function cropPlayback(video: HTMLVideoElement, playback: PreparedVideo): PreparedVideo {
  // Square-pixel proxies can be padded, but their crop coordinates already use source pixels.
  if (playback.strategy === 'transcode' && playback.displaySize === undefined) return playback;
  return { ...playback, displaySize: { width: video.videoWidth, height: video.videoHeight } };
}

export async function captureCrop(video: HTMLVideoElement, playback: Playback, time: number, rect: Rect): Promise<CapturedCrop> {
  if (playback instanceof File) {
    const png = await imageBlob(capture(video, rect), 'image/png');
    return { png, rect, provenance: { pts: time, finalBox: toBox(rect, { width: video.videoWidth, height: video.videoHeight }),
      cropPath: 'canvas' } };
  }
  return nativeCrop(await cropSourceFrameWithProvenance(cropPlayback(video, playback), time, rect), playback);
}

export function itemFromCrop({ png, rect: { width, height }, provenance }: CapturedCrop, source: Source, time: number,
  role: Role | null, label: string, caption: string, detectedBox: Box | undefined): GalleryItem {
  return { id: crypto.randomUUID(), source, time, png, width, height,
    label, roleId: role?.id ?? null, color: role?.color ?? '#737373', trigger: role?.trigger ?? '', caption,
    createdAt: Date.now(), provenance: { ...provenance, originalBox: detectedBox ?? provenance.finalBox,
      edited: false, uncertain: false, originalCaption: caption } };
}

export async function galleryItem(video: HTMLVideoElement, playback: Playback, source: Source, time: number, rect: Rect,
  role: Role | null, label: string, caption: string, detectedBox?: Box): Promise<GalleryItem> {
  return itemFromCrop(await captureCrop(video, playback, time, rect), source, time, role, label, caption, detectedBox);
}

export async function galleryItemsFromFrame(video: HTMLVideoElement, playback: Playback, source: Source, time: number,
  candidates: readonly { rect: Rect; match: Match }[], signal: AbortSignal): Promise<GalleryItem[]> {
  signal.throwIfAborted();
  if (!(playback instanceof File) && playback.strategy === 'transcode' && candidates.length > 1) {
    const crops = await cropSourceFramesBatch(cropPlayback(video, playback), time, candidates.map(({ rect }) => rect));
    signal.throwIfAborted();
    return crops.map((crop, index) => {
      const { role, label, caption, bbox } = candidates[index]!.match;
      return itemFromCrop(nativeCrop(crop, playback), source, time, role, label, caption, bbox);
    });
  }
  const items: GalleryItem[] = [];
  for (const { rect, match: { role, label, caption, bbox } } of candidates) {
    items.push(await galleryItem(video, playback, source, time, rect, role, label, caption, bbox));
    signal.throwIfAborted();
  }
  return items;
}
