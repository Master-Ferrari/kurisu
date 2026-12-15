// FrameMono images. Keep the motif in the central square so narrow crops still work.
const covers = new Map([
  ['browser', ['#091b43', '#086aa8', '#5afffa', `
    <g transform="rotate(-18 100 48)" fill="none" stroke="#9affff" stroke-width="2">
      <circle cx="100" cy="48" r="33" fill="#083a74"/>
      <ellipse cx="100" cy="48" rx="15" ry="33"/>
      <path d="M67 48h66M100 15v66M72 31q28 9 56 0M72 65q28-9 56 0"/>
      <path d="M68 39C9 62 31 84 117 57S174 13 134 24" stroke="white" stroke-width="3"/>
      <circle cx="153" cy="42" r="4" fill="white"/>
    </g>`]],
  ['localhost', ['#151434', '#693dac', '#ffb6ed', `
    <g stroke="#e7cfff" stroke-width="2">
      <rect x="68" y="22" width="78" height="56" rx="6" fill="#9e66fa"/>
      <rect x="59" y="15" width="78" height="56" rx="6" fill="#201638"/>
      <path d="M60 28h76"/>
    </g>
    <path stroke="#ffb6ed" stroke-width="5" stroke-dasharray="4 4" d="M66 22h21"/>
    <path stroke="#83ffcd" stroke-width="5" fill="none" d="m77 38 12 11-12 11m20-2h20"/>`]],
  ['personal-mascot', ['#3e163e', '#ca498a', '#ffcd8f', `
    <g shape-rendering="crispEdges" transform="translate(60 10) scale(4)">
      <path fill="#381831" d="M3 2h2v1h2v1h6V3h2V2h2v6h1v5h-1v2h-3v2H6v-2H3v-2H2V8h1z"/>
      <path fill="#fff1ce" d="M4 4h2v1h8V4h2v5h1v4h-2v1H5v-1H3V9h1z"/>
      <path fill="#ff8f98" d="M5 5h1v2H5zm9 0h1v2h-1zM4 11h2v1H4zm10 0h2v1h-2zM7 15h6v1H7z"/>
      <path fill="#381831" d="M6 8h1v3H6zm7 0h1v3h-1zm-4 3h2v1H9z"/>
      <path fill="#ff7a9c" d="M18 4V2h1v1h1V2h1v2h-1v1h-1V4z"/>
    </g>`]],
  ['provider-limits-footer', ['#112139', '#12615e', '#beff94', `
    <path d="M56 65a44 44 0 0 1 88 0" stroke="#12323d" stroke-width="17" fill="none"/>
    <path d="M56 65a44 44 0 0 1 88 0" stroke="#aeffd8" stroke-width="11" stroke-dasharray="8 4" fill="none"/>
    <path d="M56 65a44 44 0 0 1 67-37" stroke="#eaff92" stroke-width="11" stroke-dasharray="8 4" fill="none"/>
    <path fill="#fff" d="m95 60 37-25-27 35z"/><circle fill="white" cx="100" cy="65" r="8"/>
    <path stroke="#eaff92" stroke-width="3" d="M60 77h80"/>`]],
  ['amadeus-official', ['#130e20', '#5b2c86', '#ffb4d1', `
    <g fill="none" stroke="#ffd6e8" stroke-width="2.5">
      <rect x="54" y="16" width="92" height="62" rx="4" fill="#1b112e"/>
      <path d="M54 30h92" stroke="#ffb4d1" stroke-width="1.8"/>
      <path d="M84 66 100 38 116 66M89 58h22" stroke="#8be9a8" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
    <circle cx="63" cy="23" r="2.2" fill="#ff6b98"/>
    <circle cx="71" cy="23" r="2.2" fill="#f1c27d"/>
    <circle cx="79" cy="23" r="2.2" fill="#8be9a8"/>`]],
]);

// A mirrored pixel emblem derived from the whole id for local and future plugins.
function emblem(id) {
  let seed = 2166136261;
  for (const ch of id) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619);
  const hue = (seed >>> 0) % 360;
  let pixels = '';
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 4; x++) {
      if (!(seed & (1 << (4 * y + x)))) continue;
      pixels += `M${66 + 10*x} ${14 + 10*y}h8v8h-8z`;
      if (x !== 3) pixels += `M${126 - 10*x} ${14 + 10*y}h8v8h-8z`;
    }
  }
  return [`hsl(${hue},55%,14%)`, `hsl(${hue + 30},54%,37%)`, `hsl(${hue},88%,78%)`,
    `<path fill="white" d="${pixels}"/>`];
}

const CUSTOM_ICON_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

const cache = new Map();
export function pluginThumbnail(id, customIcon = '') {
  if (typeof customIcon === 'string' && customIcon.length <= 96 * 1024 && CUSTOM_ICON_RE.test(customIcon)) {
    return customIcon;
  }
  if (cache.has(id)) return cache.get(id);
  const [dark, mid, light, subject] = covers.get(id) || emblem(id);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="96" viewBox="0 0 200 96">
    <defs>
      <linearGradient id="sky" x2="0" y2="1"><stop stop-color="${dark}"/><stop offset=".72" stop-color="${mid}"/><stop offset="1" stop-color="${light}"/></linearGradient>
      <pattern id="grid" width="12" height="12" patternUnits="userSpaceOnUse"><path d="M12 0H0V12" stroke="${light}" fill="none" opacity=".23"/></pattern>
    </defs>
    <path fill="url(#sky)" d="M0 0h200v96H0z"/>
    <path fill="url(#grid)" d="M0 0h200v96H0z"/>
    <path fill="${dark}" opacity=".55" d="M0 57 23 41 74 85 134 75 174 50 200 64V96H0Z"/>
    <path fill="${dark}" d="M0 50 32 75 44 68 84 95 128 89 163 67 176 72 200 48V96H0Z"/>
    <path fill="${light}" d="m36 17 2 6 6 2-6 2-2 6-2-6-6-2 6-2zm126 22 2 5 5 2-5 2-2 5-2-5-5-2 5-2zM19 40h3v3h-3zm156-23h3v3h-3zM51 9h2v2h-2zm94 1h2v2h-2z"/>
    ${subject}</svg>`;
  const src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  if (cache.size >= 256) cache.clear();
  cache.set(id, src);
  return src;
}
