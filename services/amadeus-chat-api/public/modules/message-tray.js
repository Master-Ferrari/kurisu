import { fitText, textWidth } from '/app/framemono/index.js';
import {
  ATTACH_CARD_GAP,
  ATTACH_CARD_HEIGHT,
  buildAttachmentCardItems,
  formatAttachmentSubtitle,
  generateVideoThumbnail,
  getCachedVideoThumbnail,
  inferAttachmentKind,
} from './composer-attachments.js';
import { PALETTE } from './constants.js';
import { formatBytes } from './formatters.js';
import { stripOuterLinkParens } from './markdown.js?v=3.0.12';
import { resolveArtifactMediaFile, resolveArtifactTextFile } from './media-viewer.js';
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
  openMediaViewer = null,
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
  const fileCards = [];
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

  // 3. Attached media/files received from Kurisu / AGY or attached by the user — rendered as composer-style cards
  if (hasFiles) {
    const cardW = Math.max(12, Math.min(26, bodyW));
    m.files.forEach((f, fIdx) => {
      if (!f || typeof f !== 'object') return;
      const name = String(f.name || 'файл');
      const kind = f.kind || inferAttachmentKind(name, f.mime);
      const mediaSrc = f.previewUrl || f.url || '';
      const isMissing = Boolean(f.missing);
      const normalized = !isMissing && mediaSrc ? { source: f.source || 'cloud', ...f, kind, url: mediaSrc } : null;
      const mediaFile = normalized ? resolveArtifactMediaFile(normalized) : null;
      const textFile = normalized && !mediaFile ? resolveArtifactTextFile(normalized) : null;
      const previewTarget = mediaFile || textFile;
      const canDownload = !isMissing && Boolean(f.downloadUrl || mediaSrc);

      if (!isMissing && kind === 'video' && mediaSrc && !f.thumbUrl) {
        const cachedThumb = getCachedVideoThumbnail(mediaSrc);
        if (cachedThumb) {
          f.thumbUrl = cachedThumb;
        } else if (!f._thumbRequested && typeof document !== 'undefined') {
          f._thumbRequested = true;
          generateVideoThumbnail(mediaSrc).then((thumb) => {
            if (!thumb) return;
            f.thumbUrl = thumb;
            draw?.();
          });
        }
      }

      const openPreview = previewTarget
        ? () => {
            if (typeof openMediaViewer === 'function') {
              openMediaViewer(previewTarget, { artifact: f.id ? f : null });
            } else {
              state.modal = { kind: 'media-preview', file: previewTarget };
              draw?.();
            }
          }
        : null;
      const triggerDownload = canDownload ? () => downloadMediaFile?.(f) : null;

      fileCards.push({
        fIdx,
        f,
        name,
        kind,
        isMissing,
        cardW,
        cardH: ATTACH_CARD_HEIGHT,
        openPreview,
        triggerDownload,
      });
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
    fileCards,
    chips,
    hasTray: fileCards.length > 0 || chips.length > 0,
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
  fileCards = [],
  chips = [],
  hasBodyText = true,
}) {
  let y = startY;
  let maxRightW = 0;

  if (fileCards.length) {
    if (alignRight && hasBodyText) {
      y++;
    }
    const cardRows = [];
    let curRow = [];
    let curRowW = 0;
    for (const card of fileCards) {
      const needed = curRow.length ? curRowW + ATTACH_CARD_GAP + card.cardW : card.cardW;
      if (curRow.length && needed > bodyW) {
        cardRows.push({ cards: curRow, totalW: curRowW, height: Math.max(...curRow.map((c) => c.cardH)) });
        curRow = [card];
        curRowW = card.cardW;
      } else {
        curRow.push(card);
        curRowW = needed;
      }
    }
    if (curRow.length) {
      cardRows.push({ cards: curRow, totalW: curRowW, height: Math.max(...curRow.map((c) => c.cardH)) });
    }
    cardRows.forEach((row, rIdx) => {
      if (alignRight) {
        if (row.totalW > maxRightW) maxRightW = row.totalW;
      } else {
        for (let ri = 0; ri < row.height; ri++) {
          items.push({ id: `mfa-r-${idx}-${rIdx}-${ri}`, type: 'text', x: 1, y: y + ri, width: 2, text: '│ ', color: railColor });
        }
      }
      let cx = alignRight ? Math.max(1, rightRailX - 1 - row.totalW) : 3;
      for (const card of row.cards) {
        const key = `${idx}-${card.fIdx}`;
        const statusText = card.isMissing
          ? 'не найден'
          : Number(card.f.size || 0) > 0
            ? formatBytes(card.f.size)
            : formatAttachmentSubtitle({ ...card.f, kind: card.kind });
        const statusColor = card.isMissing ? PALETTE.negative : PALETTE.muted;
        const bottomItem = ({ infoW }) => {
          if (card.isMissing) {
            return {
              id: `mfa-sub-${key}`,
              type: 'text',
              text: fitText('недоступен', infoW, true),
              color: PALETTE.dim,
            };
          }
          if (card.openPreview) {
            const openText = infoW >= textWidth('[открыть]') ? '[открыть]' : '[откр.]';
            return {
              id: `mfa-act-${key}`,
              type: 'button',
              text: openText,
              color: PALETTE.muted,
              label: `открыть ${card.name}`,
              onActivate: card.openPreview,
            };
          }
          if (card.triggerDownload) {
            const dlText =
              infoW >= textWidth('[↓ скачать]')
                ? '[↓ скачать]'
                : infoW >= textWidth('[скачать]')
                  ? '[скачать]'
                  : '[↓]';
            return {
              id: `mfa-act-${key}`,
              type: 'button',
              text: dlText,
              color: PALETTE.muted,
              label: `скачать ${card.name}`,
              onActivate: card.triggerDownload,
            };
          }
          return null;
        };
        const topRightButton =
          !card.isMissing && card.openPreview && card.triggerDownload
            ? {
                idSuffix: 'dl',
                text: '[↓]',
                color: PALETTE.muted,
                label: `скачать ${card.name}`,
                onActivate: card.triggerDownload,
              }
            : null;
        items.push(
          ...buildAttachmentCardItems({
            att: card.f,
            key,
            idPrefix: 'mfa',
            x: cx,
            y,
            cardW: card.cardW,
            cardH: card.cardH,
            palette: PALETTE,
            missing: card.isMissing,
            borderColor: card.isMissing ? PALETTE.negative : PALETTE.line,
            nameColor: card.isMissing ? PALETTE.negative : PALETTE.foreground,
            statusText,
            statusColor,
            onThumbActivate: card.openPreview || card.triggerDownload || null,
            bottomItem,
            topRightButton,
          })
        );
        cx += card.cardW + ATTACH_CARD_GAP;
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
