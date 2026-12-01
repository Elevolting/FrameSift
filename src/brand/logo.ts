const mark = '<path d="M12 24V12h12M40 12h12v12M12 40v12h12M52 40v12H40" fill="none" stroke="#FFFFFF" stroke-width="5.2" stroke-linecap="square" stroke-linejoin="miter"/><path fill="#8842FD" d="M32 18 43 32 32 46 21 32Z"/><path fill="#000000" d="M32 20 34.7 29.5 42 32 34.7 34.5 32 44 29.3 34.5 22 32 29.3 29.5Z"/>';
export const brandLogo = `<svg viewBox="0 0 64 64" aria-hidden="true">${mark}</svg>`;

const icons = {
  upload: '<path d="M12 16V4m-5 5 5-5 5 5M4 15v5h16v-5"/>',
  crop: '<path d="M7 3v14h14M3 7h14v14"/>',
  video: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16m10-16v16M3 9h4m-4 6h4m10-6h4m-4 6h4"/>',
  play: '<path d="m8 5 12 7-12 7Z"/>',
  pause: '<path d="M9 5v14m6-14v14"/>',
  previous: '<path d="M5 5v14m14-14L8 12l11 7Z"/>',
  next: '<path d="M19 5v14M5 5l11 7-11 7Z"/>',
  sparkle: '<path d="M12 3c0 6 3 9 9 9-6 0-9 3-9 9 0-6-3-9-9-9 6 0 9-3 9-9Z"/>',
  save: '<path d="M12 3v12m-4-4 4 4 4-4M5 17v4h14v-4"/>',
  folder: '<path d="M3 6h6l2 2h10v11H3Z"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  expand: '<path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  left: '<path d="m15 6-6 6 6 6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m4 18 5-4 4 3 4-6 4 4"/>',
} as const;

export function icon(name: keyof typeof icons): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

export function installFavicon(): void {
  const existing = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  const link = existing ?? document.createElement('link');
  link.rel = 'icon';
  link.type = 'image/svg+xml';
  link.href = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#000000"/>${mark}</svg>`);
  if (!existing) document.head.append(link);
}
