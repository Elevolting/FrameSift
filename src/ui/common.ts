import { icon } from '../brand/logo';
import type { Storage } from '../core/storage';
import { cropSourceFrame } from '../core/runtime';
import type { Playback } from '../core/runtime';
import type { AppState, GalleryItem, Page, Rect, Role, Source } from '../core/types';
import { capture, imageBlob } from '../core/video';

export interface App {
  state: AppState;
  storage: Storage;
  go(page: Page): void;
  notice(message: string, kind: 'ok' | 'error' | 'info'): void;
  refreshRoles(): Promise<void>;
  saveGallery(items: readonly GalleryItem[]): Promise<void>;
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

export async function galleryItem(video: HTMLVideoElement, playback: Playback, source: Source, time: number, rect: Rect,
  role: Role | null, label: string, caption: string): Promise<GalleryItem> {
  const png = !(playback instanceof File) && playback.strategy === 'transcode'
    ? await cropSourceFrame(playback, time, rect)
    : await imageBlob(capture(video, rect), 'image/png');
  return { id: crypto.randomUUID(), source, time, png, width: rect.width, height: rect.height,
    label, roleId: role?.id ?? null, color: role?.color ?? '#737373', trigger: role?.trigger ?? '', caption, createdAt: Date.now() };
}
