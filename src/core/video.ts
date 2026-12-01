import { clamp, fullFrame } from './crop-math';
import type { Playback, VideoInput } from './runtime';
import type { Rect, Size, Source } from './types';

const EPSILON = 0.0002;

export function sourceId(input: VideoInput): string {
  return JSON.stringify(input instanceof File ? [input.name, input.size, input.lastModified] : ['desktop', input.path]);
}

export function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function contextOf(canvas: HTMLCanvasElement, readOften: boolean): CanvasRenderingContext2D {
  const context = canvas.getContext('2d', { willReadFrequently: readOften });
  if (!context) throw new Error('无法创建 Canvas 2D 上下文');
  return context;
}

export function imageBlob(canvas: HTMLCanvasElement, mime: 'image/png' | 'image/jpeg'): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error(`Canvas 编码失败（${canvas.width} × ${canvas.height}，${mime}）`));
    }, mime, mime === 'image/jpeg' ? 0.87 : undefined);
  });
}

export function capture(video: HTMLVideoElement, crop: Rect): HTMLCanvasElement {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) throw new Error('当前视频帧尚未解码');
  const canvas = canvasOf(crop.width, crop.height);
  contextOf(canvas, false).drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
  return canvas;
}

function scaledSize(size: Size, side: number): Size {
  const scale = Math.min(1, side / Math.max(size.width, size.height));
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
}

export function previewFrame(video: HTMLVideoElement, side: number): HTMLCanvasElement {
  const { width, height } = scaledSize({ width: video.videoWidth, height: video.videoHeight }, side);
  const canvas = canvasOf(width, height);
  contextOf(canvas, false).drawImage(video, 0, 0, width, height);
  return canvas;
}

export async function resizeImage(blob: Blob, side: number): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(blob);
  try {
    const { width, height } = scaledSize(bitmap, side);
    const canvas = canvasOf(width, height);
    contextOf(canvas, false).drawImage(bitmap, 0, 0, width, height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

function waitForMedia(video: HTMLVideoElement, event: 'loadeddata' | 'seeked', act: () => void, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => fail(new Error(`视频解码超时（${event}，${video.currentTime.toFixed(3)} 秒）`)), 8000);
    function clean(): void {
      window.clearTimeout(timeout);
      video.removeEventListener(event, done);
      video.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    }
    function done(): void { clean(); resolve(); }
    function fail(error: Error): void { clean(); reject(error); }
    function onError(): void {
      fail(new Error(`视频读取失败（${video.error?.code ?? 0}），请检查文件与浏览器支持的编码`));
    }
    function onAbort(): void { fail(new DOMException('视频读取已取消', 'AbortError')); }
    video.addEventListener(event, done, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
    act();
  });
}

function frameTime(video: HTMLVideoElement, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const handle = video.requestVideoFrameCallback((_, frame) => {
      cleanup();
      resolve(frame.mediaTime);
    });
    const timeout = window.setTimeout(() => fail(new Error('未取得视频帧的显示时间戳，请保持 FrameSift 标签页可见')), 5000);
    function cleanup(): void {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    }
    function fail(error: Error): void {
      video.cancelVideoFrameCallback(handle);
      cleanup();
      reject(error);
    }
    function onAbort(): void { fail(new DOMException('帧定位已取消', 'AbortError')); }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDecoder(video: HTMLVideoElement) {
  let url: string | null = null;
  let time: number | null = null;
  let observer: number | null = null;

  function observe(): void {
    observer = video.requestVideoFrameCallback((_, frame) => {
      time = frame.mediaTime;
      observe();
    });
  }

  function close(): void {
    if (observer !== null) video.cancelVideoFrameCallback(observer);
    observer = null;
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('crossorigin');
    video.load();
    if (url) URL.revokeObjectURL(url);
    url = null;
    time = null;
  }

  async function open(input: Playback, signal: AbortSignal): Promise<Source> {
    close();
    const name = input instanceof File ? input.name : input.originalPath.split(/[/\\]/).at(-1) ?? input.originalPath;
    const source = input instanceof File ? input : { path: input.originalPath };
    url = input instanceof File ? URL.createObjectURL(input) : null;
    if (!(input instanceof File)) video.crossOrigin = 'anonymous';
    const playbackURL = input instanceof File ? url ?? '' : input.url;
    const linked = AbortSignal.any([signal, AbortSignal.timeout(8500)]);
    const presented = frameTime(video, linked);
    const loaded = waitForMedia(video, 'loadeddata', () => { video.src = playbackURL; video.load(); }, linked);
    try {
      [time] = await Promise.all([presented, loaded]);
      if (video.videoWidth < 1 || video.videoHeight < 1 || !Number.isFinite(video.duration) || video.duration <= 0) {
        throw new Error(`无法读取视频尺寸或时长（${name}）`);
      }
    } catch (error) {
      close();
      throw error;
    }
    observe();
    const nativeSize = !(input instanceof File) && input.strategy === 'transcode' ? input : null;
    return { id: sourceId(source), name, width: nativeSize?.width ?? video.videoWidth,
      height: nativeSize?.height ?? video.videoHeight, duration: video.duration };
  }

  async function seek(target: number, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    video.pause();
    const value = clamp(target, 0, video.duration);
    if (Math.abs(video.currentTime - value) < EPSILON / 3 && time !== null && !video.seeking) return time;
    const presented = frameTime(video, signal);
    const seeked = waitForMedia(video, 'seeked', () => { video.currentTime = value; }, signal);
    [time] = await Promise.all([presented, seeked]);
    return time;
  }

  async function step(direction: -1 | 1, signal: AbortSignal): Promise<number> {
    video.pause();
    const current = time;
    if (current === null) throw new Error('请先加载视频');
    if (direction === -1) return seek(current - EPSILON, signal);

    const end = video.duration;
    let low = current;
    let delta = 0.002;
    while (low < end) {
      const target = Math.min(end, current + delta);
      const next = await seek(target, signal);
      if (next > current + EPSILON / 2) {
        let upper = next;
        while (upper - low > EPSILON * 2) {
          const probe = await seek(upper - EPSILON, signal);
          if (probe <= current + EPSILON / 2) break;
          const middle = (upper + low) / 2;
          const earlier = await seek(middle, signal);
          if (earlier > current + EPSILON / 2) upper = earlier;
          else low = middle;
        }
        return seek(upper + EPSILON, signal);
      }
      low = target;
      delta *= 2;
    }
    return current;
  }

  return { video, open, close, seek, step, time: () => time ?? video.currentTime };
}

export interface FrameStats {
  time: number;
  clarity: number;
  hash: bigint;
  sceneColors: Uint8ClampedArray;
}

export function measureFrame(video: HTMLVideoElement, time: number): FrameStats {
  const canvas = canvasOf(64, 36);
  const ctx = contextOf(canvas, true);
  ctx.drawImage(video, 0, 0, 64, 36);
  const pixels = ctx.getImageData(0, 0, 64, 36).data;
  const gray = new Float32Array(64 * 36);
  for (let i = 0; i < gray.length; i++) {
    const r = pixels[4 * i]!;
    const g = pixels[4 * i + 1]!;
    const b = pixels[4 * i + 2]!;
    gray[i] = r * 0.2126 + g * 0.7152 + b * 0.0722;
  }
  let sum = 0;
  let squares = 0;
  for (let y = 1; y < 35; y++) {
    for (let x = 1; x < 63; x++) {
      const i = 64 * y + x;
      const lap = gray[i - 1]! + gray[i + 1]! + gray[i - 64]! + gray[i + 64]! - 4 * gray[i]!;
      sum += lap;
      squares += lap * lap;
    }
  }
  const count = 62 * 34;
  const hashCanvas = canvasOf(9, 8);
  const hashContext = contextOf(hashCanvas, true);
  hashContext.imageSmoothingQuality = 'high';
  hashContext.drawImage(canvas, 0, 0, 9, 8);
  const hashPixels = hashContext.getImageData(0, 0, 9, 8).data;
  const luma = (offset: number): number => 0.2126 * hashPixels[offset]! + 0.7152 * hashPixels[offset + 1]! + 0.0722 * hashPixels[offset + 2]!;
  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = 4 * (y * 9 + x);
      hash = (hash << 1n) | BigInt(luma(left) > luma(left + 4));
    }
  }
  const sceneCanvas = canvasOf(12, 8);
  const sceneContext = contextOf(sceneCanvas, true);
  sceneContext.imageSmoothingQuality = 'high';
  sceneContext.drawImage(canvas, 0, 0, 12, 8);
  const sceneColors = sceneContext.getImageData(0, 0, 12, 8).data;
  return { time, clarity: squares / count - (sum / count) ** 2, hash, sceneColors };
}

function sceneDistance(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let delta = 0;
  for (let i = 0; i < a.length; i += 4) {
    delta += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
  }
  return delta / (a.length / 4 * 3 * 255);
}

function hashDistance(a: bigint, b: bigint): number {
  let differences = a ^ b;
  let count = 0;
  while (differences) { differences &= differences - 1n; count++; }
  return count;
}

export function selectFrames(samples: readonly FrameStats[], threshold: number, maxGap: number, similarity: number) {
  const scenes: FrameStats[] = [];
  let sharpest: FrameStats | undefined;
  let start = 0;
  for (const [index, sample] of samples.entries()) {
    const previous = samples[index - 1];
    if (sharpest && previous) {
      const distance = sceneDistance(sample.sceneColors, previous.sceneColors);
      if (distance >= threshold || sample.time - start >= maxGap) {
        scenes.push(sharpest);
        sharpest = undefined;
      }
    }
    if (!sharpest) { start = sample.time; sharpest = sample; }
    else if (sample.clarity > sharpest.clarity) sharpest = sample;
  }
  if (sharpest) scenes.push(sharpest);

  const prioritized = [...scenes].sort((a, b) => b.clarity - a.clarity);
  const kept: FrameStats[] = [];
  for (const sample of prioritized) {
    if (!kept.some(prior => hashDistance(prior.hash, sample.hash) <= similarity)) kept.push(sample);
  }
  return { frames: kept.sort((a, b) => a.time - b.time), scenes: scenes.length };
}

export function emptyFrame(video: HTMLVideoElement): Rect {
  return fullFrame({ width: video.videoWidth, height: video.videoHeight });
}
