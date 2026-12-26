import type { CardBounds } from './gallery-window';
import { element } from './common';

interface Drag {
  pointer: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  mode: 'replace' | 'add' | 'toggle';
  initial: ReadonlySet<number>;
  moved: boolean;
}

function cardIndex(target: Element): number | null {
  const card = target.closest<HTMLElement>('[data-selection-index]');
  return card ? Number(card.dataset.selectionIndex) : null;
}

export function galleryMarquee(boundsOf:()=>CardBounds[]|null, grid: HTMLElement, bar: HTMLElement, busy: () => boolean,
  current: () => ReadonlySet<number>, update: (next: Set<number>) => void,
  toggle: (index: number, range: boolean) => void) {
  const box = element('div', 'gallery-marquee', '');
  box.hidden = true;
  box.setAttribute('aria-hidden', 'true');
  document.body.append(box);
  grid.classList.add('selectable');
  grid.tabIndex = -1;
  let drag: Drag | null = null;
  let frame = 0;
  let blockClick = false;
  let rects: { index:number; left:number; top:number; right:number; bottom:number }[] | null = null;

  // A four-pixel grid track reserves the measured height without rebalancing prior pages.
  const layout = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement) || !entry.target.isConnected) continue;
      const height = entry.borderBoxSize[0]!.blockSize;
      if (height > 0) entry.target.style.gridRowEnd = 'span ' + Math.ceil((height + 16) / 4);
    }
    rects = null;
    // Resume an edge drag when slow thumbnails extend the scroll range.
    schedule();
  });

  function paint(state: Drag): void {
    const bounds = grid.getBoundingClientRect();
    const x = state.startX - window.scrollX;
    const y = state.startY - window.scrollY;
    const left = Math.max(bounds.left, Math.min(x, state.x));
    const top = Math.max(bounds.top, Math.min(y, state.y));
    const right = Math.min(bounds.right, Math.max(x, state.x));
    const bottom = Math.min(bounds.bottom, Math.max(y, state.y));
    const next = new Set(state.mode === 'replace' ? [] : state.initial);
    // Grid-relative positions stay valid across scroll frames until layout changes.
    rects ??= boundsOf() ?? [...grid.querySelectorAll<HTMLElement>('[data-selection-index]')].map(card => {
      const r = card.getBoundingClientRect();
      return {index:Number(card.dataset.selectionIndex),left:r.left-bounds.left,right:r.right-bounds.left,
        top:r.top-bounds.top,bottom:r.bottom-bounds.top};
    });
    for (const r of rects) {
      if (r.top >= bottom - bounds.top) break;
      if (r.right <= left-bounds.left || r.bottom <= top-bounds.top || r.left >= right-bounds.left) continue;
      const index = r.index;
      if (state.mode === 'toggle' && state.initial.has(index)) next.delete(index);
      else next.add(index);
    }
    box.hidden = false;
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = Math.max(1, right - left) + 'px';
    box.style.height = Math.max(1, bottom - top) + 'px';
    const prior = current();
    if (prior.size !== next.size || [...prior].some(i => !next.has(i))) update(next);
  }

  function tick(): void {
    frame = 0;
    if (!drag?.moved) return;
    const top = bar.getBoundingClientRect().bottom;
    const edge = 44;
    const speed = drag.y > innerHeight - edge ? Math.min(24, Math.ceil((drag.y + edge - innerHeight) / 2))
      : drag.y < top + edge && drag.y < drag.startY - scrollY ? -Math.min(24, Math.ceil((top + edge - drag.y) / 2)) : 0;
    const before = scrollY;
    if (speed) window.scrollBy(0, speed);
    paint(drag);
    if (scrollY !== before) schedule();
  }

  function schedule(): void {
    if (drag?.moved && !frame) frame = requestAnimationFrame(tick);
  }

  function end(): void {
    const state = drag;
    drag = null;
    rects = null;
    cancelAnimationFrame(frame);
    frame = 0;
    box.hidden = true;
    grid.classList.remove('drag-selecting');
    if (state && grid.hasPointerCapture(state.pointer)) grid.releasePointerCapture(state.pointer);
  }

  function cancel(): void {
    const prior = drag;
    end();
    if (prior?.moved) update(new Set(prior.initial));
  }

  grid.addEventListener('dragstart', event => event.preventDefault());
  grid.addEventListener('pointerdown', event => {
    blockClick = false;
    if (busy() || !event.isPrimary || event.button !== 0 || event.pointerType === 'touch'
      || !(event.target instanceof Element) || event.target.closest('input,label,a,button:not(.gallery-image-button)')) return;
    drag = { pointer: event.pointerId, startX: event.pageX, startY: event.pageY, x: event.clientX, y: event.clientY,
      mode: event.ctrlKey || event.metaKey ? 'toggle' : event.shiftKey ? 'add' : 'replace', initial: new Set(current()), moved: false };
  });

  window.addEventListener('pointermove', event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!(event.buttons & 1)) return cancel();
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.moved) {
      if (Math.hypot(event.pageX - drag.startX, event.pageY - drag.startY) < 5) return;
      drag.moved = true;
      blockClick = true;
      grid.setPointerCapture(event.pointerId);
      grid.focus({ preventScroll: true });
      grid.classList.add('drag-selecting');
    }
    event.preventDefault();
    schedule();
  });
  window.addEventListener('pointerup', event => {
    if (!drag || drag.pointer !== event.pointerId) return;
    if (drag.moved) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      paint(drag);
    }
    end();
  });
  grid.addEventListener('click', event => {
    if (event.detail === 0 || !(event.target instanceof Element)) return;
    if (blockClick) {
      blockClick = false;
      event.stopImmediatePropagation();
      event.preventDefault();
      return;
    }
    if (busy()) return;
    const index = cardIndex(event.target);
    if (index !== null && event.target.closest('.gallery-image-button') && (event.ctrlKey || event.metaKey || event.shiftKey)) {
      event.stopImmediatePropagation();
      event.preventDefault();
      toggle(index, event.shiftKey);
    } else if (event.target === grid && !event.ctrlKey && !event.shiftKey) update(new Set());
  }, true);
  window.addEventListener('pointercancel', e => { if (e.pointerId === drag?.pointer) cancel(); });
  grid.addEventListener('lostpointercapture', e => { if (e.pointerId === drag?.pointer) cancel(); });
  window.addEventListener('blur', cancel);
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', cancel);
  return {
    attach(card: HTMLElement, index: number) {
      rects = null;
      card.dataset.selectionIndex = String(index);
      if(!grid.classList.contains('windowed')) layout.observe(card);
    },
    reset() { end(); layout.disconnect(); },
    active: () => !!drag?.moved,
    cancel,
  };
}
