import { fitText, textWidth } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { formatBytes } from './formatters.js';
import { stripOuterLinkParens } from './markdown.js?v=3.0.12';
import { openExternalAppLink, parseExternalAppUrl } from './web-links.js';

export function buildMessageTrayPlan({
  idx,
  m,
  isUser,
  bodyW,
  state,
  hasArtifacts,
  hasFiles,
  mdLinks,
  explorerLinks,
  hasCustomWebOpener = false,
  cleanFileUrlToPath,
  previewableFileExtRe,
  canOpenDeviceFile,
  getNative,
  showNotice,
  draw,
  downloadMediaFile,
  openMarkdownArtifactModal,
  openMarkdownArtifactByPath,
  openConversationLink,
  openStorageView,
  openExplorerLink,
  openWebLink,
  openWebLinkExternal,
  openFileLink = null,
}) {
  const shownArtNames = new Set();
  const imagePreviews = [];
  const chips = [];

  // 1. Captured Markdown artifacts (.md from write_file or AGY brain/)
  if (!isUser && !m.streaming && hasArtifacts) {
    m.artifacts.slice(0, 6).forEach((art, aIdx) => {
      if (art.name) shownArtNames.add(art.name.toLowerCase());
      if (art.missing) {
        const missTxt = fitText(`✕ файл «${art.name || art.title || 'без имени'}» не найден`, Math.max(12, bodyW), true);
        const missW = textWidth(missTxt);
        chips.push({
          width: missW,
          parts: [{ offsetX: 0, item: { id: `mar-${idx}-${aIdx}`, type: 'text', width: Math.max(1, missW), text: missTxt, color: PALETTE.dim } }],
        });
        return;
      }
      const sz = formatBytes(art.size);
      const szPart = sz ? ` · ${sz}` : '';
      const lbl = fitText(art.title || art.name || 'artifact.md', Math.max(10, bodyW - textWidth(szPart) - 6), true);
      const artTxt = `[≡ ${lbl}${szPart}]`;
      const artW = textWidth(artTxt);
      chips.push({
        width: artW,
        parts: [
          {
            offsetX: 0,
            item: {
              id: `mar-${idx}-${aIdx}`,
              type: 'button',
              text: artTxt,
              label: `открыть файл ${art.name || lbl}`,
              onActivate: () => openMarkdownArtifactModal(art),
            },
          },
        ],
      });
    });
  }

  // 2. Duplicated clickable buttons for markdown links (http(s)://, app URIs, file://, or conversation://)
  if (!isUser && !m.streaming && mdLinks.length) {
    const ownerId = state.me?.owner || '';
    mdLinks.slice(0, 8).forEach((lnk, li) => {
      const isWeb = /^https?:\/\//i.test(lnk.url);
      const isFile = !state.snapshotMode && /^file:\/\//i.test(lnk.url);
      const isConv = !state.snapshotMode && /^conversation:\/\//i.test(lnk.url);
      const isApp = !isWeb && !isFile && !isConv && Boolean(parseExternalAppUrl(lnk.url));
      if (!isWeb && !isFile && !isConv && !isApp) return;
      const convId = isConv ? lnk.url.replace(/^conversation:\/\//i, '').replace(/[/?#].*$/, '').trim() : '';
      const cleanFilePath = isFile ? cleanFileUrlToPath(lnk.url) : '';
      const baseName = cleanFilePath.split(/[\\/]/).pop() || '';
      const isMdFile = isFile && /\.(?:md|markdown)$/i.test(cleanFilePath);
      const isPreviewable = isFile && previewableFileExtRe.test(cleanFilePath);
      if (isMdFile && baseName && shownArtNames.has(baseName.toLowerCase())) return;
      const storageMarkers = ownerId ? [`/users/${ownerId}`, `/user-repos/${ownerId}`] : [];
      const matchedStorageMarker = isFile ? storageMarkers.find((mk) => cleanFilePath.includes(mk)) || '' : '';
      const inPersonalStorage = Boolean(matchedStorageMarker);
      const isSandboxPersonal = isFile && /^\/(?:repo|files)\//.test(cleanFilePath);
      const isSandboxPath = isSandboxPersonal || (isFile && /^\/project-\d+\//.test(cleanFilePath));
      const rawLabel =
        stripOuterLinkParens(lnk.label) ||
        (isConv ? `разговор ${convId.slice(0, 8)}` : isWeb || isApp ? lnk.url : baseName || 'файл');

      if (isWeb && hasCustomWebOpener) {
        const arrowTxt = '[↗]';
        const arrowW = textWidth(arrowTxt);
        const labelBudget = Math.max(6, bodyW - arrowW - 2);
        const btnLabel = fitText(rawLabel, labelBudget, true);
        const mainTxt = `[${btnLabel}]`;
        const mainW = textWidth(mainTxt);
        chips.push({
          width: mainW + arrowW,
          parts: [
            {
              offsetX: 0,
              item: {
                id: `mlk-${idx}-${li}`,
                type: 'button',
                text: mainTxt,
                onActivate: () => openWebLink(lnk.url),
              },
            },
            {
              offsetX: mainW,
              item: {
                id: `mlk-ext-${idx}-${li}`,
                type: 'button',
                text: arrowTxt,
                label: `открыть в системном браузере · ${rawLabel}`,
                onActivate: () => openWebLinkExternal(lnk.url),
              },
            },
          ],
        });
        return;
      }

      const prefix = isConv
        ? '💬 '
        : isWeb || isApp
          ? '↗ '
          : isMdFile
            ? '≡ '
            : inPersonalStorage || (isSandboxPersonal && !isPreviewable)
              ? '▸ '
              : '≡ ';
      const btnLabel = fitText(rawLabel, Math.max(6, bodyW - textWidth(prefix) - 2), true);
      const btnTxt = `[${prefix}${btnLabel}]`;
      const btnW = textWidth(btnTxt);
      chips.push({
        width: btnW,
        parts: [
          {
            offsetX: 0,
            item: {
              id: `mlk-${idx}-${li}`,
              type: 'button',
              text: btnTxt,
              onActivate: () => {
                if (isConv) {
                  openConversationLink?.(convId, lnk.label || 'разговор');
                } else if (isWeb) {
                  openWebLink(lnk.url);
                } else if (isApp) {
                  openExternalAppLink(lnk.url);
                } else if (openFileLink) {
                  openFileLink(lnk.url, lnk.label || baseName);
                } else if (inPersonalStorage && !isMdFile) {
                  const rel = cleanFilePath.slice(cleanFilePath.indexOf(matchedStorageMarker) + matchedStorageMarker.length).replace(/^\/+/, '');
                  const parts = rel ? rel.split('/') : [];
                  const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
                  openStorageView?.(dirRel, rel);
                } else if (isSandboxPersonal && !isPreviewable) {
                  const rel = cleanFilePath.replace(/^\/(?:repo|files)\/+/, '');
                  const parts = rel ? rel.split('/') : [];
                  const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
                  openStorageView?.(dirRel, rel);
                } else if (isPreviewable || canOpenDeviceFile(cleanFilePath, inPersonalStorage || isSandboxPath)) {
                  openMarkdownArtifactByPath(cleanFilePath, lnk.label || baseName);
                } else if (!isSandboxPath && getNative()?.openInExplorer) {
                  openExplorerLink({ path: cleanFilePath, label: baseName || cleanFilePath });
                } else {
                  navigator.clipboard?.writeText(cleanFilePath).catch(() => {});
                  showNotice(`путь скопирован: ${cleanFilePath}`);
                }
              },
            },
          },
        ],
      });
    });
  }

  // 3. Attached media/files received from Kurisu / AGY or attached by the user
  if (hasFiles) {
    m.files.forEach((f, fIdx) => {
      if (f.missing) {
        const missTxt = fitText(`✕ файл «${f.name || 'без имени'}» не найден`, Math.max(12, bodyW), true);
        const missW = textWidth(missTxt);
        chips.push({
          width: missW,
          parts: [{ offsetX: 0, item: { id: `mfm-${idx}-${fIdx}`, type: 'text', width: Math.max(1, missW), text: missTxt, color: PALETTE.dim } }],
        });
        return;
      }
      const sz = formatBytes(f.size);
      const szPart = sz ? ` · ${sz}` : '';
      if (f.kind === 'image') {
        if (f.url && !m.streaming) {
          const imgH = 10;
          const imgW = Math.max(18, Math.min(bodyW - 2, 42));
          imagePreviews.push({ fIdx, f, imgW, imgH });
        }
        const dlTxt = '[↓ скачать]';
        const dlW = textWidth(dlTxt);
        const nameBudget = Math.max(10, bodyW - dlW - 9);
        const prevTxt = `[⊞ ${fitText(f.name || 'image.png', nameBudget, true)}]`;
        const prevW = textWidth(prevTxt);
        const szW = sz ? textWidth(sz) : 0;
        const showSz = Boolean(sz && prevW + 1 + dlW + 1 + szW <= bodyW);
        const totalW = prevW + 1 + dlW + (showSz ? 1 + szW : 0);
        const parts = [
          {
            offsetX: 0,
            item: {
              id: `mfv-${idx}-${fIdx}`,
              type: 'button',
              text: prevTxt,
              label: `открыть изображение ${f.name}`,
              onActivate: () => {
                state.modal = { kind: 'media-preview', file: f };
                draw();
              },
            },
          },
          {
            offsetX: prevW + 1,
            item: {
              id: `mfd-${idx}-${fIdx}`,
              type: 'button',
              text: dlTxt,
              label: `скачать ${f.name}`,
              onActivate: () => downloadMediaFile(f),
            },
          },
        ];
        if (showSz) {
          parts.push({
            offsetX: prevW + 1 + dlW + 1,
            item: { id: `mfs-${idx}-${fIdx}`, type: 'text', width: Math.max(1, szW), text: sz, color: PALETTE.dim },
          });
        }
        chips.push({ width: totalW, parts });
      } else if (f.kind === 'video' && f.url) {
        const dlTxt = '[↓ скачать]';
        const dlW = textWidth(dlTxt);
        const nameBudget = Math.max(10, bodyW - dlW - 9);
        const prevTxt = `[▶ ${fitText(f.name || 'video.mp4', nameBudget, true)}]`;
        const prevW = textWidth(prevTxt);
        const szW = sz ? textWidth(sz) : 0;
        const showSz = Boolean(sz && prevW + 1 + dlW + 1 + szW <= bodyW);
        const totalW = prevW + 1 + dlW + (showSz ? 1 + szW : 0);
        const parts = [
          {
            offsetX: 0,
            item: {
              id: `mfv-${idx}-${fIdx}`,
              type: 'button',
              text: prevTxt,
              label: `открыть видео ${f.name}`,
              onActivate: () => {
                state.modal = { kind: 'media-preview', file: f };
                draw();
              },
            },
          },
          {
            offsetX: prevW + 1,
            item: {
              id: `mfd-${idx}-${fIdx}`,
              type: 'button',
              text: dlTxt,
              label: `скачать ${f.name}`,
              onActivate: () => downloadMediaFile(f),
            },
          },
        ];
        if (showSz) {
          parts.push({
            offsetX: prevW + 1 + dlW + 1,
            item: { id: `mfs-${idx}-${fIdx}`, type: 'text', width: Math.max(1, szW), text: sz, color: PALETTE.dim },
          });
        }
        chips.push({ width: totalW, parts });
      } else {
        const icon = f.kind === 'audio' ? '♪' : f.kind === 'video' ? '▶' : '≡';
        const nameBudget = Math.max(10, bodyW - textWidth(szPart) - 10);
        const fileTxt = `[${icon} ${fitText(f.name || 'file', nameBudget, true)}${szPart} ↓]`;
        const fileW = textWidth(fileTxt);
        chips.push({
          width: fileW,
          parts: [
            {
              offsetX: 0,
              item: {
                id: `mfd-${idx}-${fIdx}`,
                type: 'button',
                text: fileTxt,
                label: `скачать файл ${f.name}`,
                onActivate: () => downloadMediaFile(f),
              },
            },
          ],
        });
      }
    });
  }

  // 4. Clickable PC Explorer / Finder links extracted from Kurisu's message
  if (!state.snapshotMode && explorerLinks.length) {
    explorerLinks.forEach((lnk, lIdx) => {
      const nameBudget = Math.max(10, bodyW - 6);
      const btnTxt = `[▸ ${fitText(lnk.label, nameBudget, true)}]`;
      const btnW = textWidth(btnTxt);
      chips.push({
        width: btnW,
        parts: [
          {
            offsetX: 0,
            item: {
              id: `mel-${idx}-${lIdx}`,
              type: 'button',
              text: btnTxt,
              label: `открыть в проводнике ${lnk.path}`,
              onActivate: () => openExplorerLink(lnk),
            },
          },
        ],
      });
    });
  }

  return {
    imagePreviews,
    chips,
    hasTray: imagePreviews.length > 0 || chips.length > 0,
  };
}

export function emitMessageTrayItems({
  items,
  idx,
  startY,
  bodyW,
  alignRight,
  rightRailX,
  railColor,
  imagePreviews,
  chips,
  state,
  draw,
}) {
  let y = startY;
  let maxRightW = 0;

  if (imagePreviews.length) {
    const imgRows = [];
    let curRow = [];
    let curRowW = 0;
    for (const prev of imagePreviews) {
      const needed = curRow.length ? curRowW + 1 + prev.imgW : prev.imgW;
      if (curRow.length && needed > bodyW) {
        imgRows.push({ items: curRow, totalW: curRowW, height: Math.max(...curRow.map((p) => p.imgH)) });
        curRow = [prev];
        curRowW = prev.imgW;
      } else {
        curRow.push(prev);
        curRowW = needed;
      }
    }
    if (curRow.length) {
      imgRows.push({ items: curRow, totalW: curRowW, height: Math.max(...curRow.map((p) => p.imgH)) });
    }
    imgRows.forEach((row, rIdx) => {
      if (alignRight) {
        if (row.totalW > maxRightW) maxRightW = row.totalW;
      } else {
        for (let ri = 0; ri < row.height; ri++) {
          items.push({ id: `mfi-r-${idx}-${rIdx}-${ri}`, type: 'text', x: 1, y: y + ri, width: 2, text: '│ ', color: railColor });
        }
      }
      let cx = alignRight ? Math.max(1, rightRailX - 1 - row.totalW) : 3;
      for (const prev of row.items) {
        items.push({
          id: `mfi-${idx}-${prev.fIdx}`,
          type: 'image',
          x: cx,
          y,
          width: prev.imgW,
          height: prev.imgH,
          src: prev.f.url,
          fit: 'contain',
          label: prev.f.name || 'image.png',
          onActivate: () => {
            state.modal = { kind: 'media-preview', file: prev.f };
            draw();
          },
        });
        cx += prev.imgW + 1;
      }
      y += row.height;
    });
  }

  if (chips.length) {
    const chipRows = [];
    let curRow = [];
    let curRowW = 0;
    for (const chip of chips) {
      const needed = curRow.length ? curRowW + 1 + chip.width : chip.width;
      if (curRow.length && needed > bodyW) {
        chipRows.push({ chips: curRow, totalW: curRowW });
        curRow = [chip];
        curRowW = chip.width;
      } else {
        curRow.push(chip);
        curRowW = needed;
      }
    }
    if (curRow.length) {
      chipRows.push({ chips: curRow, totalW: curRowW });
    }
    chipRows.forEach((row, rIdx) => {
      if (alignRight) {
        if (row.totalW > maxRightW) maxRightW = row.totalW;
      } else {
        items.push({ id: `mtr-r-${idx}-${rIdx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
      }
      let cx = alignRight ? Math.max(1, rightRailX - 1 - row.totalW) : 3;
      for (const chip of row.chips) {
        for (const part of chip.parts) {
          items.push({ ...part.item, x: cx + part.offsetX, y });
        }
        cx += chip.width + 1;
      }
      y++;
    });
  }

  return { nextY: y, maxRightW };
}
