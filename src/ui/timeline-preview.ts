import { clamp } from '../core/crop-math';
import { clock, query } from './common';

export function timelinePreview(panel: HTMLElement, slider: HTMLInputElement, player: HTMLVideoElement): () => void {
  const preview = query<HTMLVideoElement>(panel, 'video');
  const caption = query(panel, 'span');
  let requested: number | null = null;
  let timer = 0;

  function dismiss(): void {
    window.clearTimeout(timer);
    timer = 0;
    requested = null;
    panel.hidden = true;
    if (preview.hasAttribute('src')) {
      preview.removeAttribute('src');
      preview.load();
    }
  }

  function update(): void {
    timer = 0;
    if (requested === null || slider.disabled || !player.currentSrc) return;
    if (!preview.hasAttribute('src')) {
      preview.muted = true;
      preview.crossOrigin = player.crossOrigin;
      preview.src = player.currentSrc;
      return;
    }
    if (preview.readyState < HTMLMediaElement.HAVE_METADATA || preview.seeking) return;
    const time = requested;
    requested = null;
    preview.currentTime = time;
  }

  preview.onloadedmetadata = update;
  preview.onseeked = () => {
    if (!preview.hasAttribute('src')) return;
    caption.textContent = clock(preview.currentTime);
    panel.hidden = false;
    if (requested !== null && !timer) update();
  };
  preview.onerror = () => {
    if (!preview.hasAttribute('src')) return;
    caption.textContent = '此处无法预览';
    panel.hidden = false;
  };
  slider.onpointermove = event => {
    if (slider.disabled || event.buttons || event.pointerType === 'touch' || !Number.isFinite(player.duration)) return;
    const rect = slider.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const position = clamp((x - 7) / (rect.width - 14), 0, 1);
    requested = Math.min(position * player.duration, Math.max(0, player.duration - 0.0002));
    panel.style.left = 'clamp(0px, ' + (x - 88) + 'px, 100% - 176px)';
    if (!timer) timer = window.setTimeout(update, preview.hasAttribute('src') ? 65 : 120);
  };
  slider.onpointerdown = slider.onpointerleave = dismiss;
  return dismiss;
}
