export function openWebLink(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return;
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return;

  if (typeof window.runtime?.BrowserOpenURL === 'function') {
    window.runtime.BrowserOpenURL(target.href);
  } else {
    window.open(target.href, '_blank', 'noopener,noreferrer');
  }
}
