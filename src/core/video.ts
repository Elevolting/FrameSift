import { clamp, fullFrame } from './crop-math';
import type { Playback, VideoInput } from './runtime';
import type { FilterFunnelStats, Rect, Size, Source } from './types';

const EPSILON = 0.0002;
const DEDUP_SIMILARITY = 6;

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
    const display = { width: video.videoWidth, height: video.videoHeight };
    if (input instanceof File) return { id: sourceId(source), name, ...display, duration: video.duration };
    // Square-pixel proxies can have a padded edge beyond the original pixel bounds.
    const size = input.strategy === 'transcode' && input.displaySize === undefined
      ? { width: input.width, height: input.height } : display;
    if (input.strategy !== 'transcode' || input.displaySize !== undefined) input.displaySize = size;
    return { id: sourceId(source), name, ...size, duration: video.duration };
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

function downsampleFrame(pixels: Uint8ClampedArray, width: number, height: number): Uint8ClampedArray {
  // Use the same pixel-area weights and rounding as the desktop sampler.
  const area = 64 * 36;
  const output = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const top = y * 36;
    const bottom = top + 36;
    for (let x = 0; x < width; x++) {
      const left = x * 64;
      const right = left + 64;
      const sums = [0, 0, 0, 0];
      for (let sy = Math.floor(top / height); sy < Math.ceil(bottom / height); sy++) {
        const weightY = Math.min(bottom, (sy + 1) * height) - Math.max(top, sy * height);
        for (let sx = Math.floor(left / width); sx < Math.ceil(right / width); sx++) {
          const weightX = Math.min(right, (sx + 1) * width) - Math.max(left, sx * width);
          const offset = 4 * (sy * 64 + sx);
          for (let c = 0; c < 4; c++) sums[c] = sums[c]! + pixels[offset + c]! * weightX * weightY;
        }
      }
      const offset = 4 * (y * width + x);
      for (let c = 0; c < 4; c++) output[offset + c] = Math.floor((sums[c]! + area / 2) / area);
    }
  }
  return output;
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
  const hashPixels = downsampleFrame(pixels, 9, 8);
  const luma = (offset: number): number => 0.2126 * hashPixels[offset]! + 0.7152 * hashPixels[offset + 1]! + 0.0722 * hashPixels[offset + 2]!;
  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = 4 * (y * 9 + x);
      hash = (hash << 1n) | BigInt(luma(left) > luma(left + 4));
    }
  }
  const sceneColors = downsampleFrame(pixels, 12, 8);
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

function sharpestByScene(samples: readonly FrameStats[], threshold: number, maxGap: number): FrameStats[] {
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
  return scenes;
}

function deduplicate(prioritized: readonly FrameStats[], similarity: number): FrameStats[] {
  const kept: FrameStats[] = [];
  for (const sample of prioritized) {
    if (!kept.some(prior => hashDistance(prior.hash, sample.hash) <= similarity)) kept.push(sample);
  }
  return kept;
}

type LocalFilterStats = Pick<FilterFunnelStats,
  'plannedSamples' | 'sceneSegments' | 'sharpnessSelected' | 'dedupRemoved' | 'afterLocalFilter'>;

export function selectFramesWithStats(samples: readonly FrameStats[], threshold: number, maxFrames: number,
  dedupEnabled: boolean): { selected: FrameStats[]; stats: LocalFilterStats } {
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 0) throw new RangeError(`候选帧上限须为非负整数（${maxFrames}）`);
  const prioritized = sharpestByScene(samples, threshold, Infinity).sort((a, b) => b.clarity - a.clarity);
  const kept = dedupEnabled ? deduplicate(prioritized, DEDUP_SIMILARITY) : prioritized;
  const selected = kept.slice(0, maxFrames).sort((a, b) => a.time - b.time);
  return { selected, stats: { plannedSamples: samples.length, sceneSegments: prioritized.length, sharpnessSelected: prioritized.length,
    dedupRemoved: prioritized.length - kept.length, afterLocalFilter: selected.length } };
}

function isAdaptiveSceneCut(changes: readonly number[], index: number, sensitivity: number): boolean {
  const distance = changes[index]!;
  const radius = 2;
  const start = Math.max(0, index - radius);
  const end = Math.min(changes.length, index + radius + 1);
  let neighboringChanges = 0;
  for (let neighbor = start; neighbor < end; neighbor++) {
    if (neighbor !== index) neighboringChanges += changes[neighbor]!;
  }
  const baseline = neighboringChanges / Math.max(1, end - start - 1);
  return distance >= sensitivity && distance > baseline && distance >= 2 * baseline;
}

function diverseShotFrames(samples: FrameStats[], limit: number): FrameStats[] {
  const kept: FrameStats[] = [];
  for (const sample of samples.toSorted((a, b) => b.clarity - a.clarity)) {
    if (kept.every(prior => hashDistance(prior.hash, sample.hash) >= DEDUP_SIMILARITY)) kept.push(sample);
    if (kept.length === limit) break;
  }
  return kept;
}

export function selectFramesAdaptive(samples: readonly FrameStats[], sensitivity: number, maxPerScene: number,
  maxFrames: number, dedupEnabled: boolean): { selected: FrameStats[]; stats: LocalFilterStats } {
  if (!Number.isFinite(sensitivity) || sensitivity < 0) throw new RangeError(`场景变化阈值须为非负有限数（${sensitivity}）`);
  if (!Number.isFinite(maxPerScene)) throw new RangeError(`单场景候选帧上限须为有限数（${maxPerScene}）`);
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 0) throw new RangeError(`候选帧上限须为非负整数（${maxFrames}）`);

  const shotLimit = Math.max(1, Math.floor(maxPerScene));
  const changes = samples.slice(1).map((sample, index) => sceneDistance(samples[index]!.sceneColors, sample.sceneColors));
  const sceneEnds: number[] = [];
  for (const index of changes.keys()) {
    if (isAdaptiveSceneCut(changes, index, sensitivity)) sceneEnds.push(index + 1);
  }
  if (samples.length > 0) sceneEnds.push(samples.length);

  const prioritized = sceneEnds.flatMap((end, index) => diverseShotFrames(samples.slice(sceneEnds[index - 1] ?? 0, end), shotLimit))
    .sort((a, b) => b.clarity - a.clarity);
  const kept = dedupEnabled ? deduplicate(prioritized, DEDUP_SIMILARITY) : prioritized;
  const selected = kept.slice(0, maxFrames).sort((a, b) => a.time - b.time);
  return { selected, stats: { plannedSamples: samples.length, sceneSegments: sceneEnds.length, sharpnessSelected: prioritized.length,
    dedupRemoved: prioritized.length - kept.length, afterLocalFilter: selected.length } };
}

export function selectFrames(samples: readonly FrameStats[], threshold: number, maxGap: number, similarity: number) {
  const scenes = sharpestByScene(samples, threshold, maxGap);
  const kept = deduplicate(scenes.sort((a, b) => b.clarity - a.clarity), similarity);
  return { frames: kept.sort((a, b) => a.time - b.time), scenes: scenes.length };
}

export function emptyFrame(video: HTMLVideoElement): Rect {
  return fullFrame({ width: video.videoWidth, height: video.videoHeight });
}
