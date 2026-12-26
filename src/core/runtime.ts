import { Channel, convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import type { Json, Rect, Size } from './types';
import type { FrameStats } from './video';

export const desktop = isTauri();
export type VideoInput = File | { path: string };
export type Playback = File | PreparedVideo;

export type DesktopCropPath = 'direct' | 'remux' | 'transcode';

interface VideoResult {
  id: string;
  originalPath: string;
  playablePath: string;
  strategy: DesktopCropPath;
  width: number;
  height: number;
  displaySize?: Size;
  fps: number;
  hasAudio: boolean;
  startTime: number;
  rotation: number;
  duration: number;
  codec: string;
  pixFmt: string;
  colorSpace: string | null;
  container: string;
}

export interface PreparedVideo extends VideoResult {
  sourcePath: string;
  cropPath: DesktopCropPath;
  url: string;
  retain(): () => Promise<void>;
  release(): Promise<void>;
}

export interface SourceFrameCrop {
  png: Blob;
  pts: number;
  targetPts: number;
  crop: Rect;
  sourcePath: string;
  cropPath: DesktopCropPath;
  rotation: number;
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

export async function native<T>(command: string, args: Record<string, string | number | boolean | null | object> | ArrayBuffer): Promise<T> {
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

export async function prepareDesktopVideo(path: string, workspace: string | null, onStrategy: (strategy: VideoResult['strategy']) => void,
  jobId?: string, onProgress?: (percent: number) => void): Promise<PreparedVideo> {
  const video = await native<VideoResult>('prepare_video', { path, workspace, ffmpegDirectory: readFfmpegDirectory() || null,
    progress: new Channel(onStrategy), jobId: jobId ?? null, percentProgress: onProgress ? new Channel(onProgress) : null });
  if (!video || typeof video.id !== 'string' || typeof video.originalPath !== 'string' || typeof video.playablePath !== 'string' ||
      !['direct', 'remux', 'transcode'].includes(video.strategy) ||
      ![video.width, video.height].every(value => Number.isSafeInteger(value) && value > 0) ||
      (video.displaySize !== undefined && (!video.displaySize ||
        ![video.displaySize.width, video.displaySize.height].every(value => Number.isSafeInteger(value) && value > 0))) ||
      ![video.fps, video.duration].every(value => Number.isFinite(value) && value > 0) ||
      typeof video.hasAudio !== 'boolean' || !Number.isFinite(video.startTime) || !Number.isInteger(video.rotation) ||
      typeof video.codec !== 'string' || typeof video.pixFmt !== 'string' || typeof video.container !== 'string' ||
      (video.colorSpace !== null && typeof video.colorSpace !== 'string')) {
    throw new TypeError(`桌面解码器返回的视频信息无效（${path}）`);
  }
  let references = 1;
  async function release(): Promise<void> {
    references--;
    if (references === 0) await native('release_video', { id: video.id });
  }
  return {
    ...video, sourcePath: video.originalPath, cropPath: video.strategy, url: convertFileSrc(video.playablePath), release,
    retain() {
      references++;
      return release;
    },
  };
}

export function cancelVideoJob(jobId: string): Promise<void> {
  return native('cancel_video_job', { jobId });
}

interface SampleProgress {
  done: number;
  total: number;
}

export async function sampleVideoFrames(video: PreparedVideo, interval: number, jobId: string,
  onProgress: (done: number, total: number) => void): Promise<FrameStats[]> {
  const progress = new Channel<SampleProgress>(({ done, total }) => onProgress(done, total));
  const result = await native<Json>('sample_video_frames', { id: video.id, interval, jobId, progress });
  const invalid = (): TypeError => new TypeError(`桌面解码器返回的采样结果无效（${video.sourcePath}）`);
  if (!Array.isArray(result)) throw invalid();
  return result.map(sample => {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw invalid();
    const { time, clarity, hash, sceneColors } = sample;
    if (typeof time !== 'number' || !Number.isFinite(time) || typeof clarity !== 'number' || !Number.isFinite(clarity) ||
        typeof hash !== 'string' || !/^[\da-f]{16}$/i.test(hash) || !Array.isArray(sceneColors) || sceneColors.length !== 12 * 8 * 4) {
      throw invalid();
    }
    const colors = Uint8ClampedArray.from(sceneColors, byte => {
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) throw invalid();
      return byte;
    });
    return { time, clarity, hash: BigInt(`0x${hash}`), sceneColors: colors };
  });
}

export async function cropSourceFrame(video: PreparedVideo, time: number, crop: Rect): Promise<Blob> {
  const bytes = await native<ArrayBuffer>('crop_source_frame', { id: video.id, time, crop, displaySize: video.displaySize ?? null });
  return new Blob([bytes], { type: 'image/png' });
}

export async function cropSourceFrameWithProvenance(video: PreparedVideo, time: number, crop: Rect): Promise<SourceFrameCrop> {
  const bytes = await native<ArrayBuffer>('crop_source_frame_with_provenance', {
    id: video.id, time, crop, displaySize: video.displaySize ?? null,
  });
  const invalid = (): TypeError => invalidCrop(video, time);
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 5) throw invalid();
  const pngOffset = 4 + new DataView(bytes).getUint32(0, true);
  if (pngOffset >= bytes.byteLength) throw invalid();
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, pngOffset - 4))) as Json;
  return readSourceFrameCrop(video, header, new Uint8Array(bytes, pngOffset), invalid);
}

function invalidCrop(video: PreparedVideo, time: number): TypeError {
  return new TypeError(`桌面解码器返回的源帧裁剪信息无效（${video.sourcePath}，${time} 秒）`);
}

function readSourceFrameCrop(video: PreparedVideo, header: Json, png: Uint8Array<ArrayBuffer>,
  invalid: () => TypeError): SourceFrameCrop {
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw invalid();
  const { pts, targetPts, crop: actual } = header;
  if (typeof pts !== 'number' || !Number.isFinite(pts) || typeof targetPts !== 'number' || !Number.isFinite(targetPts) ||
      !actual || typeof actual !== 'object' || Array.isArray(actual)) throw invalid();
  const { x, y, width, height } = actual;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
      ![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
      x + width > video.width || y + height > video.height) throw invalid();
  return { png: new Blob([png], { type: 'image/png' }), pts, targetPts, crop: { x, y, width, height },
    sourcePath: video.sourcePath, cropPath: video.cropPath, rotation: video.rotation };
}

export async function cropSourceFramesBatch(video: PreparedVideo, time: number, crops: readonly Rect[]): Promise<SourceFrameCrop[]> {
  const results = await native<Json>('crop_source_frames_batch', {
    sourcePath: video.sourcePath, id: video.id, time, rects: crops, displaySize: video.displaySize ?? null,
  });
  const invalid = (): TypeError => invalidCrop(video, time);
  if (!Array.isArray(results) || results.length !== crops.length) throw invalid();
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  return results.map(result => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw invalid();
    const { png } = result;
    if (!Array.isArray(png) || !signature.every((byte, index) => png[index] === byte)) throw invalid();
    const bytes = Uint8Array.from(png, byte => {
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) throw invalid();
      return byte;
    });
    return readSourceFrameCrop(video, result, bytes, invalid);
  });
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
