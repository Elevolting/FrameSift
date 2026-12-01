import { Channel, convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import type { Rect } from './types';

export const desktop = isTauri();
export type VideoInput = File | { path: string };
export type Playback = File | PreparedVideo;

interface VideoResult {
  id: string;
  originalPath: string;
  playablePath: string;
  strategy: 'direct' | 'remux' | 'transcode';
  width: number;
  height: number;
  fps: number;
  duration: number;
  codec: string;
  pixFmt: string;
  container: string;
}

export interface PreparedVideo extends VideoResult {
  url: string;
  retain(): () => Promise<void>;
  release(): Promise<void>;
}

interface Detection {
  available: boolean;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  version: string | null;
  detail: string | null;
}

interface HttpReply {
  status: number;
  body: string;
  retryAfter: string | null;
}

interface FrameTarget {
  directory: string;
  role: string;
  stem: string;
  caption: string;
}

const FFMPEG_DIRECTORY = 'framesift.desktop.ffmpegDirectory';
const EXPORT_DIRECTORY = 'framesift.desktop.exportDirectory';
const VIDEO_FILTER = ['mp4', 'mkv', 'mov', 'avi', 'flv', 'ts', 'm2ts', 'wmv', 'webm', 'm4v', 'mpg', 'mpeg', 'ogv', 'asf', 'vob', 'mts', '3gp', 'mxf', 'rm', 'rmvb'];

async function native<T>(command: string, args: Record<string, string | number | null | object> | ArrayBuffer): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${command}：${detail}`, { cause: error });
  }
}

export function readDesktopDirectory(): string | null {
  return desktop ? localStorage.getItem(EXPORT_DIRECTORY) : null;
}

export function saveDesktopDirectory(path: string | null): void {
  if (path === null) localStorage.removeItem(EXPORT_DIRECTORY);
  else localStorage.setItem(EXPORT_DIRECTORY, path);
}

export function readFfmpegDirectory(): string {
  return localStorage.getItem(FFMPEG_DIRECTORY) ?? '';
}

export function saveFfmpegDirectory(path: string): void {
  localStorage.setItem(FFMPEG_DIRECTORY, path.trim());
}

export function chooseDesktopDirectory(title: string): Promise<string | null> {
  return open({ title, directory: true, multiple: false });
}

export async function chooseDesktopVideo(): Promise<VideoInput | null> {
  const path = await open({ title: '打开视频', multiple: false, filters: [
    { name: '视频', extensions: VIDEO_FILTER },
    { name: '所有文件', extensions: ['*'] },
  ] });
  return path === null ? null : { path };
}

export function watchDesktopDrop(target: HTMLElement, use: (input: VideoInput) => void): Promise<() => void> {
  return getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === 'leave') {
      delete target.dataset.dragging;
      return;
    }
    const bounds = target.getBoundingClientRect();
    const x = payload.position.x / window.devicePixelRatio;
    const y = payload.position.y / window.devicePixelRatio;
    const over = bounds.width > 0 && bounds.height > 0 && x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
    if (payload.type === 'drop') {
      delete target.dataset.dragging;
      const path = payload.paths[0];
      if (over && path) use({ path });
    } else if (over) target.dataset.dragging = 'true';
    else delete target.dataset.dragging;
  });
}

export function detectFfmpeg(directory: string): Promise<Detection> {
  return native('detect_ffmpeg', { directory: directory.trim() || null });
}

export async function prepareDesktopVideo(path: string, onStrategy: (strategy: VideoResult['strategy']) => void): Promise<PreparedVideo> {
  const video = await native<VideoResult>('prepare_video', { path, ffmpegDirectory: readFfmpegDirectory() || null,
    progress: new Channel(onStrategy) });
  let references = 1;
  async function release(): Promise<void> {
    references--;
    if (references === 0) await native('release_video', { id: video.id });
  }
  return {
    ...video, url: convertFileSrc(video.playablePath), release,
    retain() {
      references++;
      return release;
    },
  };
}

export async function cropSourceFrame(video: PreparedVideo, time: number, crop: Rect): Promise<Blob> {
  const bytes = await native<ArrayBuffer>('crop_source_frame', { id: video.id, time, crop });
  return new Blob([bytes], { type: 'image/png' });
}

export async function postDesktop(url: string, headers: Headers, body: string, timeoutMs: number, signal: AbortSignal): Promise<HttpReply> {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const request = native<HttpReply>('ai_http_post', { post: { id, url, headers: Object.fromEntries(headers), body, timeoutMs } });
  const abort = (): void => {
    void native('cancel_ai_http_post', { id }).catch((error: Error) => {
      console.warn('FrameSift native request cancellation failed', { id, error: error.message });
    });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await request;
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function writeDesktopPair(target: FrameTarget, png: Blob): Promise<void> {
  const metadata = new TextEncoder().encode(JSON.stringify(target));
  const payload = new ArrayBuffer(4 + metadata.length + png.size);
  new DataView(payload).setUint32(0, metadata.length, true);
  const bytes = new Uint8Array(payload);
  bytes.set(metadata, 4);
  bytes.set(new Uint8Array(await png.arrayBuffer()), 4 + metadata.length);
  await native('export_frame_pair', payload);
}
