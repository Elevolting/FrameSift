// Observe only while the next batch is available. A new observation also
// checks short pages that still fit inside the preload area after a resize.
export function galleryScroll(footer: HTMLElement, append: () => void) {
  const observer = new IntersectionObserver(entries => {
    if (footer.hidden || !entries.some(entry => entry.isIntersecting)) return;
    pause();
    append();
  }, { rootMargin: '0px 0px 760px 0px' });

  function pause(): void {
    observer.disconnect();
    observer.takeRecords();
    footer.hidden = true;
  }

  function ready(shown: number, total: number): void {
    pause();
    if (shown >= total) return;
    footer.textContent = `已显示 ${shown} / ${total} 张 · 下滑自动加载`;
    footer.hidden = false;
    observer.observe(footer);
  }

  return { pause, ready };
}
