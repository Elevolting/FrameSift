import { desktop, postDesktop } from './runtime';
import { canvasOf, contextOf, resizeImage } from './video';
import type { AIConfig, Box, Json, JsonObject, Match, Protocol, Role, VisionResult } from './types';

export type VisionTarget =
  | { mode: 'roles'; roles: readonly Role[] }
  | { mode: 'text'; description: string };

export type CaptionStyle = 'natural' | 'tags';

interface InlineImage { url: string; mime: 'image/jpeg' }
interface VisionRequest {
  config: AIConfig;
  protocol: Protocol;
  signal: AbortSignal;
}

export class VisionHTTPError extends Error {
  readonly status: number;
  readonly response: string;

  constructor(status: number, endpoint: string, model: string, response: string) {
    super(`HTTP ${status} · POST ${endpoint} · model=${model} · ${response.slice(0, 700)}`);
    this.name = 'VisionHTTPError';
    this.status = status;
    this.response = response;
  }
}

function object(value: Json | undefined, field: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${field} 必须是对象`);
  }
  return value;
}

function optionalText(value: Json | undefined, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TypeError(`${field} 必须为文本`);
  return value.trim();
}

function modelJSON(content: string): JsonObject {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('模型响应缺少 JSON 对象');
  try {
    const value: Json = JSON.parse(content.slice(start, end + 1));
    return object(value, '模型响应');
  } catch (error) {
    throw new SyntaxError(`模型 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
}

function withExtraPrompt(prompt: string, extraPrompt: string): string {
  return [prompt, extraPrompt.trim()].filter(Boolean).join('\n\n额外提示：');
}

export function buildCropCaptionPrompt(roleName: string, trigger: string, style: CaptionStyle, extraPrompt: string): string {
  const subject = JSON.stringify({ roleName, trigger });
  const format = style === 'natural'
    ? 'Write a concise English caption describing visible pose, expression, outfit, framing, and lighting.'
    : 'Write comma-separated lowercase English Danbooru-style tags for LoRA training. Use underscores within multi-word tags.';
  return [
    withExtraPrompt(`[FrameSift:crop-caption]\nTarget subject: ${subject}`, extraPrompt),
    'Inspect only the single cropped image. Describe only the target subject and details visible in the crop.',
    'Never mention other people who are cropped out or partially visible at the edges. Never attribute their features to the target.',
    'Use the role name and trigger only as subject labels. Omit both from the caption.',
    format,
    'Return only a strict JSON object in the form {"caption": "..."}, without Markdown or surrounding text.',
  ].join('\n');
}

export function parseCropCaption(content: string): string {
  const caption = optionalText(modelJSON(content).caption, 'caption');
  if (!caption) throw new TypeError('模型响应缺少非空 caption 字段');
  return caption;
}

function parseBox(value: Json | undefined): Box {
  if (!Array.isArray(value) || value.length !== 4
    || value.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1000)) {
    throw new RangeError('命中项 bbox 必须为 0..1000 内的四个数值');
  }
  const [top, left, bottom, right] = value as [number, number, number, number];
  if (bottom <= top || right <= left) throw new RangeError('命中项 bbox 坐标倒置或面积为零');
  return [top, left, bottom, right];
}

function resolveRole(match: JsonObject, roles: readonly Role[]): Role {
  const id = optionalText(match.characterId, 'characterId');
  const exact = roles.find(role => role.enabled && role.id === id);
  if (exact) return exact;
  const name = optionalText(match.characterName, 'characterName');
  const named = roles.filter(role => role.enabled && role.name.trim() === name);
  if (named.length === 1) return named[0]!;
  throw new TypeError(`命中项无法绑定唯一的启用角色（ID=${id || '空'}，名称=${name || '空'}）`);
}

export function parseVision(content: string, target: VisionTarget): VisionResult {
  const root = modelJSON(content);
  const candidates = root.matches ?? (root.matched === undefined ? undefined : [root]);
  if (!Array.isArray(candidates)) throw new TypeError('模型响应必须包含 matches 数组或 matched 字段');
  if (root.matched !== undefined && typeof root.matched !== 'boolean') throw new TypeError('matched 必须为布尔值');
  const matches: Match[] = [];
  for (const candidate of candidates) {
    const entry = object(candidate, 'matches 项');
    if (typeof entry.matched !== 'boolean') throw new TypeError('命中项 matched 必须为布尔值');
    if (!entry.matched) continue;
    const bbox = parseBox(entry.bbox);
    const role = target.mode === 'roles' ? resolveRole(entry, target.roles) : null;
    const confidence = entry.confidence ?? null;
    if (confidence !== null && (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      throw new RangeError('命中项 confidence 必须在 0..1 内');
    }
    matches.push({ role, bbox, confidence,
      label: role?.name ?? (optionalText(entry.characterName, 'characterName') || '描述命中'),
      caption: optionalText(entry.caption, 'caption') });
  }
  return { matches, summaryReason: optionalText(root.summaryReason, 'summaryReason') };
}

function parseGrid(content: string, count: number): number[] {
  const result = modelJSON(content);
  if (!Array.isArray(result.hits) || !result.hits.every(hit => typeof hit === 'number' && Number.isInteger(hit) && hit >= 1 && hit <= count)) {
    throw new RangeError(`拼图 hits 必须是 1..${count} 范围内的整数数组`);
  }
  optionalText(result.notes, 'notes');
  return [...new Set(result.hits as number[])].sort((a, b) => a - b);
}

function readText(protocol: Protocol, body: string): string {
  const payload: Json = JSON.parse(body);
  const root = object(payload, protocol);
  let parts: Json | undefined;
  if (protocol === 'openai') {
    const first = Array.isArray(root.choices) ? root.choices[0] : undefined;
    parts = object(object(first, 'choices[0]').message, 'choices[0].message').content;
    if (typeof parts === 'string' && parts.trim()) return parts;
  } else {
    const first = Array.isArray(root.candidates) ? root.candidates[0] : undefined;
    if (!first) throw new TypeError(`Gemini 未返回候选内容 · ${body.slice(0, 500)}`);
    parts = object(object(first, 'candidates[0]').content, 'candidates[0].content').parts;
  }

  if (!Array.isArray(parts)) throw new TypeError(`${protocol} 响应没有可读取的内容块`);
  const text = parts.map(part => {
    const entry = object(part, '内容块');
    const isText = protocol === 'openai' ? entry.type === 'text' : entry.thought !== true;
    return isText && typeof entry.text === 'string' ? entry.text : '';
  }).join('');
  if (!text.trim()) throw new TypeError(`${protocol} 响应文本为空`);
  return text;
}

function endpointFor(protocol: Protocol, config: AIConfig): URL {
  if (!config.model.trim()) throw new Error('请先在设置中填写视觉模型 ID');
  const endpoint = new URL(config.baseUrl);
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw new TypeError('API 地址必须是无账号、查询参数或片段的 HTTP(S) URL');
  }
  const base = endpoint.pathname.replace(/\/+$/, '');
  if (protocol === 'openai') {
    endpoint.pathname = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
  } else {
    const model = config.model.trim().replace(/^models\//, '');
    if (!model) throw new Error('请输入 Gemini 模型 ID');
    const root = base.replace(/\/models(?:\/.*)?$/, '') || '/v1beta';
    endpoint.pathname = `${root}/models/${encodeURIComponent(model)}:generateContent`;
  }
  return endpoint;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort(): void {
      window.clearTimeout(timeout);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function requestText(request: VisionRequest, text: string, images: readonly InlineImage[]): Promise<string> {
  const { protocol, config, signal } = request;
  const endpoint = endpointFor(protocol, config);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (config.key) {
    headers.set(protocol === 'openai' ? 'Authorization' : 'x-goog-api-key',
      protocol === 'openai' ? `Bearer ${config.key}` : config.key);
  }
  const payload = protocol === 'openai'
    ? { model: config.model.trim(), messages: [{ role: 'user', content: [
        { type: 'text', text }, ...images.map(image => ({ type: 'image_url', image_url: { url: image.url } })),
      ] }] }
    : { contents: [{ role: 'user', parts: [
        { text }, ...images.map(image => ({ inline_data: { mime_type: image.mime, data: image.url.split(',')[1]! } })),
      ] }] };

  for (const attempt of [1, 2, 3]) {
    signal.throwIfAborted();
    const content = JSON.stringify(payload);
    const response = desktop
      ? await postDesktop(endpoint.href, headers, content, 65000, signal).catch((error: Error) => {
        signal.throwIfAborted();
        throw new Error(`桌面请求 POST ${endpoint.href}（model=${config.model}）失败：${error.message}`, { cause: error });
      })
      : await fetch(endpoint, { method: 'POST', headers, body: content, redirect: 'follow',
        signal: AbortSignal.any([signal, AbortSignal.timeout(65000)]) })
        .catch((error: Error) => {
          signal.throwIfAborted();
          throw new Error(`无法访问 POST ${endpoint.href}（model=${config.model}）。请检查服务、CORS 与网络：${error.message}`, { cause: error });
        })
        .then(async response => ({ status: response.status, body: await response.text(), retryAfter: response.headers.get('Retry-After') }));
    const { body, status, retryAfter } = response;
    if (status >= 200 && status < 300) return readText(protocol, body);
    const safeBody = config.key ? body.replaceAll(config.key, '[已隐藏]') : body;
    const error = new VisionHTTPError(status, endpoint.href, config.model, safeBody);
    if (attempt === 3 || (status !== 429 && status < 500)) throw error;
    const waitMs = retryAfter === null ? 300 * 2 ** (attempt - 1)
      : Math.min(15000, Math.max(0, /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) || 300);
    console.warn('FrameSift vision retry', { protocol, endpoint: endpoint.href, model: config.model, attempt, status, waitMs });
    await wait(waitMs, signal);
  }
  throw new Error('视觉请求重试次数配置无效');
}

const asImage = (canvas: HTMLCanvasElement): InlineImage => ({ url: canvas.toDataURL('image/jpeg', 0.86), mime: 'image/jpeg' });

async function targetContext(target: VisionTarget, side: number, signal: AbortSignal) {
  if (target.mode === 'text') return { instruction: `目标描述：${target.description}`, references: [] };
  const roles = target.roles.filter(role => role.enabled);
  const references: InlineImage[] = [];
  const details: string[] = [];
  for (const role of roles) {
    const start = references.length + 1;
    for (const image of role.references) {
      signal.throwIfAborted();
      references.push(asImage(await resizeImage(image, Math.min(side, 512))));
    }
    const range = references.length >= start ? `参考图 ${start}–${references.length}` : '无参考图';
    details.push(JSON.stringify({ characterId: role.id, characterName: role.name, description: role.description, references: range }));
  }
  return { instruction: `只识别下列角色。目标画面之后的图像均为角色参考图：\n${details.join('\n')}`, references };
}

export async function createVisionClient(request: VisionRequest, target: VisionTarget) {
  const { instruction, references } = await targetContext(target, request.config.uploadSide, request.signal);
  return {
    async test(): Promise<void> {
      await probeVision(request);
    },
    async locate(frame: HTMLCanvasElement): Promise<VisionResult> {
      const prompt = `[FrameSift:vision]\n第一张图是待识别的视频帧。请列出目标的每个可见实例，给出紧贴可见范围的边界框，不要输出参考图结果。\n${instruction}\n仅返回 JSON 且坐标以整帧宽高归一到 0..1000，顺序严格为 [ymin,xmin,ymax,xmax]。caption 用短训练标签描述画面。格式：{"matches":[{"matched":true,"characterId":"已知 ID 或空字符串","characterName":"角色名","bbox":[15,20,980,990],"confidence":0.9,"caption":"tag"}],"summaryReason":"可选"}。无命中时用 {"matches":[]}。`;
      const text = withExtraPrompt(prompt, request.config.extraPrompt);
      return parseVision(await requestText(request, text, [asImage(frame), ...references]), target);
    },
    async scanGrid(frames: readonly HTMLCanvasElement[]): Promise<number[]> {
      if (frames.length < 1 || frames.length > 9) throw new RangeError('一张拼图只能包含 1–9 帧');
      const cellW = Math.max(64, Math.floor(request.config.uploadSide / 3));
      const first = frames[0]!;
      const cellH = Math.max(48, Math.round(cellW * first.height / first.width));
      const sheet = canvasOf(cellW * 3, cellH * 3);
      const ctx = contextOf(sheet, false);
      ctx.fillStyle = '#e9e7ef';
      ctx.fillRect(0, 0, sheet.width, sheet.height);
      for (const [index, frame] of frames.entries()) {
        const x = (index % 3) * cellW;
        const y = Math.floor(index / 3) * cellH;
        ctx.drawImage(frame, x, y, cellW, cellH);
        ctx.fillStyle = '#000';
        ctx.fillRect(x + 4, y + 4, 23, 21);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 15px sans-serif';
        ctx.fillText(String(index + 1), x + 11, y + 19);
      }
      const prompt = `[FrameSift:grid]\n第一张图是 3×3 编号拼图，共 ${frames.length} 帧。只判断哪些编号可能含有目标，忽略未编号方格。\n${instruction}\n仅返回 JSON 对象 {"hits":[编号整数]}，编号范围 1..${frames.length}。无命中返回空数组，可附 notes 文本。`;
      const text = withExtraPrompt(prompt, request.config.extraPrompt);
      return parseGrid(await requestText(request, text, [asImage(sheet), ...references]), frames.length);
    },
    async captionCrop(png: Blob, roleName: string, trigger: string, style: CaptionStyle, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted();
      const crop = await resizeImage(png, request.config.uploadSide);
      signal.throwIfAborted();
      const prompt = buildCropCaptionPrompt(roleName, trigger, style, request.config.extraPrompt);
      return parseCropCaption(await requestText({ ...request, signal }, prompt, [asImage(crop)]));
    },
  };
}

export async function probeVision(request: VisionRequest): Promise<void> {
  const canvas = canvasOf(64, 64);
  const ctx = contextOf(canvas, false);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#741a66';
  ctx.fillRect(16, 16, 32, 32);
  const prompt = withExtraPrompt('[FrameSift:test]\n请用短文本描述图像中的形状。', request.config.extraPrompt);
  await requestText(request, prompt, [asImage(canvas)]);
}
