import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';

export function parseInlineMarkdown(raw, baseStyle = {}, linksOut = null) {
  const s = String(raw || '');
  const runs = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      runs.push({ ...baseStyle, text: buf });
      buf = '';
    }
  };
  let i = 0;
  while (i < s.length) {
    // Escaped markdown char \* \_ \` \~ \[
    if (s[i] === '\\' && i + 1 < s.length && '*_`~[]\\'.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    // Inline code: `code`
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        runs.push({
          ...baseStyle,
          text: s.slice(i + 1, end),
          color: PALETTE.codeInk,
          bg: PALETTE.codeBg,
          italic: false,
        });
        i = end + 1;
        continue;
      }
    }
    // Markdown link: [label](url)
    if (s[i] === '[') {
      const closeBr = s.indexOf(']', i + 1);
      if (closeBr > i + 1 && s[closeBr + 1] === '(') {
        const closePar = s.indexOf(')', closeBr + 2);
        if (closePar > closeBr + 2) {
          const label = s.slice(i + 1, closeBr);
          const url = s.slice(closeBr + 2, closePar).trim();
          if (/^(?:https?:\/\/|file:\/\/\/|explorer:\/\/|conversation:\/\/)/i.test(url)) {
            flush();
            runs.push({ ...baseStyle, text: label, color: PALETTE.positive, underline: true, href: url, linkLabel: label });
            if (Array.isArray(linksOut)) linksOut.push({ label, url });
            i = closePar + 1;
            continue;
          }
        }
      }
    }
    // Bare web / conversation URL: https://... or http://... or conversation://...
    if (
      (s[i] === 'h' && (s.startsWith('https://', i) || s.startsWith('http://', i))) ||
      (s[i] === 'c' && s.startsWith('conversation://', i))
    ) {
      const rest = s.slice(i);
      const mUrl = rest.match(/^(?:https?:\/\/|conversation:\/\/)[^\s<>)\]"'`]+/i);
      if (mUrl && mUrl[0].length > 10) {
        let url = mUrl[0];
        while (url.length > 10 && /[.,;:!?]$/.test(url)) url = url.slice(0, -1);
        flush();
        runs.push({ ...baseStyle, text: url, color: PALETTE.positive, underline: true, href: url, linkLabel: url });
        if (Array.isArray(linksOut)) linksOut.push({ label: url, url });
        i += url.length;
        continue;
      }
    }
    // Bold + italic: ***text***
    if (s.startsWith('***', i)) {
      const end = s.indexOf('***', i + 3);
      if (end > i + 3) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 3, end), { ...baseStyle, bold: true, italic: true }, linksOut));
        i = end + 3;
        continue;
      }
    }
    // Bold: **text**
    if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, bold: true }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Strikethrough: ~~text~~
    if (s.startsWith('~~', i)) {
      const end = s.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, strike: true, color: PALETTE.muted }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Italic: *text* (not followed by space)
    if (s[i] === '*' && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '*') {
      const end = s.indexOf('*', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ') {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    // Italic: _text_ (word boundary only, preserves snake_case)
    if (s[i] === '_' && (i === 0 || /[\s([{"'«]/.test(s[i - 1])) && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '_') {
      const end = s.indexOf('_', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ' && (!s[end + 1] || /[\s.,;:!?)\]}"'»]/.test(s[end + 1]))) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    buf += s[i];
    i++;
  }
  flush();
  return runs;
}

export function wrapRichRuns(runs, maxWidth) {
  const width = Math.max(4, maxWidth);
  const lines = [];
  let curLine = [];
  let curW = 0;

  const pushLine = () => {
    lines.push(curLine.length ? curLine : [{ text: ' ' }]);
    curLine = [];
    curW = 0;
  };
  const appendRun = (style, text) => {
    if (!text) return;
    const prev = curLine[curLine.length - 1];
    if (
      prev &&
      prev.color === style.color &&
      prev.bg === style.bg &&
      prev.href === style.href &&
      Boolean(prev.bold) === Boolean(style.bold) &&
      Boolean(prev.italic) === Boolean(style.italic) &&
      Boolean(prev.strike) === Boolean(style.strike) &&
      Boolean(prev.underline) === Boolean(style.underline)
    ) {
      prev.text += text;
    } else {
      curLine.push({ ...style, text });
    }
    curW += textWidth(text);
  };

  for (const run of runs) {
    if (!run || !run.text) continue;
    const { text: raw, ...style } = run;
    const tokens = String(raw).replace(/\t/g, '    ').split(/( +)/);
    for (const tok of tokens) {
      if (!tok) continue;
      const tw = textWidth(tok);
      if (curW + tw <= width) {
        appendRun(style, tok);
      } else if (/^ +$/.test(tok)) {
        if (curW > 0) pushLine();
      } else if (tw <= width) {
        if (curW > 0) pushLine();
        appendRun(style, tok);
      } else {
        if (curW > 0) pushLine();
        let chunk = '';
        let cw = 0;
        for (const ch of [...tok]) {
          const gw = textWidth(ch);
          if (cw + gw > width && chunk) {
            appendRun(style, chunk);
            pushLine();
            chunk = '';
            cw = 0;
          }
          chunk += ch;
          cw += gw;
        }
        if (chunk) appendRun(style, chunk);
      }
    }
  }
  if (curLine.length || !lines.length) lines.push(curLine.length ? curLine : [{ text: ' ' }]);
  return lines;
}

export function stripInlineMdPlain(s) {
  return String(s || '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/\/|explorer:\/\/|conversation:\/\/)[^)]+\)/gi, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s([{"'«])\*([^*\s][^*]*?)\*/g, '$1$2')
    .trim();
}

export function isTableSepLine(line) {
  const t = line.trim();
  return t.includes('|') && /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

export function splitTableRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

export function parseMessageBlocks(raw) {
  const text = String(raw || '');
  const parts = [];
  const re = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  const pushTextChunk = (chunk) => {
    const lines = chunk.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Markdown table detection
      if (line.includes('|') && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
        const headers = splitTableRow(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        parts.push({ kind: 'table', headers, rows });
        continue;
      }
      // Horizontal rule
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        parts.push({ kind: 'hr' });
        i++;
        continue;
      }
      // Heading
      const hm = line.match(/^\s*(#{1,4})\s+(.+)$/);
      if (hm) {
        parts.push({ kind: 'heading', level: hm[1].length, text: hm[2].trim() });
        i++;
        continue;
      }
      // Blockquote or GitHub-style Alert (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const alertM = qLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertM) {
          const bodyLines = [];
          if (alertM[2] && alertM[2].trim()) bodyLines.push(alertM[2].trim());
          bodyLines.push(...qLines.slice(1));
          parts.push({
            kind: 'alert',
            alertType: alertM[1].toUpperCase(),
            lines: bodyLines.length ? bodyLines : [''],
          });
        } else {
          parts.push({ kind: 'quote', lines: qLines });
        }
        continue;
      }
      // Checklist / bullet / numbered list item
      const chkM = line.match(/^(\s*)[-*+]\s+\[([ xX✓])\]\s+(.*)$/);
      if (chkM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(chkM[1].length / 2) * 2),
          bullet: chkM[2] === ' ' ? '☐ ' : '☑ ',
          bulletColor: chkM[2] === ' ' ? 'muted' : 'green',
          text: chkM[3],
        });
        i++;
        continue;
      }
      const ulM = line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (ulM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(ulM[1].length / 2) * 2),
          bullet: '• ',
          bulletColor: 'positive',
          text: ulM[2],
        });
        i++;
        continue;
      }
      const olM = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
      if (olM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(olM[1].length / 2) * 2),
          bullet: olM[2] + ' ',
          bulletColor: 'positive',
          text: olM[3],
        });
        i++;
        continue;
      }
      // Blank line or plain paragraph line
      parts.push({ kind: 'line', text: line });
      i++;
    }
  };

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pushTextChunk(text.slice(last, m.index));
    parts.push({ kind: 'code', lang: m[1] || 'code', content: m[2].replace(/\n$/, '') });
    last = m.index + m[0].length;
  }
  if (last < text.length) pushTextChunk(text.slice(last));
  if (!parts.length) parts.push({ kind: 'line', text: '' });
  return parts;
}

export function extractExplorerLinks(rawText, ws, pcMount = null) {
  if (!rawText || typeof rawText !== 'string') return [];
  const links = [];
  const seen = new Set();
  const add = (label, rawPath) => {
    const clean = String(rawPath || '').trim().replace(/[.,;:!?)'"`]+$/, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ label: label || clean, path: clean });
  };

  // 1. Explicit markdown explorer links: [label](explorer://path)
  const mdRe = /\[([^\]]+)\]\(explorer:\/\/([^)\s]+(?:\s+[^)\s]+)*)\)/gi;
  let m;
  while ((m = mdRe.exec(rawText)) !== null) {
    let target = m[2];
    try { target = decodeURIComponent(target); } catch {}
    add(m[1].trim(), target);
  }

  // 2. Bare explorer:// links
  const bareRe = /\bexplorer:\/\/([^\s`"'<>)\]]+)/gi;
  while ((m = bareRe.exec(rawText)) !== null) {
    let target = m[1];
    try { target = decodeURIComponent(target); } catch {}
    add(target, target);
  }

  // 3. When PC workspace is bound (or mounted), auto-detect matching Windows/local paths in Kurisu's reply
  const pcRoot = (ws?.mode === 'pc' ? ws.localPath : '') || pcMount?.localPath || '';
  const pcName = (ws?.mode === 'pc' ? ws.name : '') || pcMount?.name || '';
  if (pcRoot || pcName) {
    const rootLower = pcRoot.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    const winRe = /([A-Za-z]:\\[^\n\r`"'<>|?*]+)/g;
    while ((m = winRe.exec(rawText)) !== null) {
      const candidate = m[1].trim().replace(/[.,;:!?)'"`]+$/, '');
      const candLower = candidate.replace(/\//g, '\\').toLowerCase();
      if (!rootLower || candLower === rootLower || candLower.startsWith(rootLower + '\\')) {
        const shortLbl = rootLower && candLower.startsWith(rootLower + '\\')
          ? (pcName ? pcName + '\\' : '') + candidate.slice(rootLower.length + 1)
          : candidate;
        add(shortLbl, candidate);
      }
    }
    if (pcName) {
      const escapedName = pcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const relRe = new RegExp('`(' + escapedName + '[\\\\/][^`\\n\\r]+)`', 'gi');
      while ((m = relRe.exec(rawText)) !== null) {
        add(m[1], m[1]);
      }
    }
  }
  return links.slice(0, 6);
}

export function alertStyleFor(alertType) {
  const t = String(alertType || 'NOTE').toUpperCase();
  if (t === 'TIP') return { label: '✦ СОВЕТ', color: PALETTE.green };
  if (t === 'IMPORTANT') return { label: '◈ ВАЖНО', color: PALETTE.positive };
  if (t === 'WARNING') return { label: '▲ ВНИМАНИЕ', color: PALETTE.amber };
  if (t === 'CAUTION') return { label: '✕ ОСТОРОЖНО', color: PALETTE.negative };
  return { label: 'ℹ ЗАМЕТКА', color: PALETTE.positive };
}

export function highlightRunsForSearch(runs, searchHighlight, rowY) {
  if (!searchHighlight?.needleLower || !Array.isArray(runs) || !runs.length) return runs;
  const needle = searchHighlight.needleLower;
  const nLen = needle.length;
  const out = [];
  for (const run of runs) {
    const txt = String(run?.text || '');
    if (!txt) continue;
    const low = txt.toLowerCase();
    let pos = 0;
    let idx = low.indexOf(needle, pos);
    if (idx < 0) {
      out.push(run);
      continue;
    }
    while (idx >= 0) {
      if (idx > pos) out.push({ ...run, text: txt.slice(pos, idx) });
      const matchNum = searchHighlight.counter.n++;
      searchHighlight.matchRows.push(rowY);
      const isFocused = matchNum === searchHighlight.activeIndex;
      out.push({
        ...run,
        text: txt.slice(idx, idx + nLen),
        color: PALETTE.background,
        bg: isFocused ? PALETTE.positive : PALETTE.amber,
        bold: isFocused || Boolean(run.bold),
      });
      pos = idx + nLen;
      idx = low.indexOf(needle, pos);
    }
    if (pos < txt.length) out.push({ ...run, text: txt.slice(pos) });
  }
  return out;
}

export function renderMarkdownBlocksToItems(
  blocks,
  { idPrefix, startY = 0, bodyX = 3, bodyW = 60, railColor = null, baseTextColor = PALETTE.foreground, onCollectLink = null, onOpenLink = null, copiedCodeKey = null, onCopyCode = null, searchHighlight = null } = {}
) {
  const items = [];
  let y = startY;
  let linkHitSeq = 0;
  const pushRail = (id) => {
    if (railColor) items.push({ id, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
  };
  const collectLink = (lnk) => {
    if (onCollectLink) onCollectLink(lnk);
  };
  const activateLink = (url, label) => {
    if (onOpenLink) {
      onOpenLink(url, label);
    } else if (/^https?:\/\//i.test(url)) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };
  const emitInlineLinkHits = (rowY, startX, runs, maxW) => {
    let col = startX;
    const limitX = startX + maxW;
    for (const run of runs || []) {
      if (!run || !run.text) continue;
      const rw = textWidth(String(run.text));
      if (run.href && rw > 0 && col < limitX) {
        const hitW = Math.min(rw, limitX - col);
        const targetUrl = run.href;
        const targetLabel = run.linkLabel || run.text;
        items.push({
          id: `${idPrefix}-ilnk-${linkHitSeq++}`,
          type: 'button',
          hitOnly: true,
          x: col,
          y: rowY,
          width: Math.max(1, hitW),
          fullHitWidth: true,
          text: String(run.text),
          label: `открыть ссылку ${targetLabel}`,
          onActivate: () => activateLink(targetUrl, targetLabel),
        });
      }
      col += rw;
      if (col >= limitX) break;
    }
  };

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const b = blocks[bIdx];
    if (b.kind === 'code') {
      const codeW = Math.max(16, bodyW - 1);
      const codeLines = [];
      for (const rawLine of b.content.split('\n')) codeLines.push(...wrapWords(rawLine, codeW - 2));
      const copyKey = `${idPrefix}-${bIdx}`;
      const copyTxt = copiedCodeKey === copyKey ? '[скопировано]' : '[копировать]';
      const copyW = textWidth(copyTxt);
      const codeHead = fitText(`╭─ ${b.lang} `, Math.max(4, codeW - copyW - 1), true);
      const codeRule = Math.max(1, codeW - textWidth(codeHead) - copyW);

      pushRail(`${idPrefix}-cr-${bIdx}-top`);
      items.push(
        { id: `${idPrefix}-ch-${bIdx}`, type: 'text', x: bodyX, y, width: Math.max(1, codeW - copyW), text: codeHead + '─'.repeat(codeRule), color: PALETTE.dim, bg: PALETTE.codeBg },
        {
          id: `${idPrefix}-cp-${bIdx}`,
          type: 'button',
          x: bodyX + Math.max(1, codeW - copyW),
          y,
          text: copyTxt,
          color: copiedCodeKey === copyKey ? PALETTE.positive : PALETTE.dim,
          bg: PALETTE.codeBg,
          onActivate: () => {
            if (onCopyCode) onCopyCode(copyKey, b.content);
            else navigator.clipboard?.writeText(b.content).catch(() => {});
          },
        }
      );
      y++;

      codeLines.forEach((cl, li) => {
        pushRail(`${idPrefix}-cl-${bIdx}-${li}`);
        const codeRuns = [
          { text: '│ ', color: PALETTE.dim, bg: PALETTE.codeBg },
          ...highlightRunsForSearch([{ text: cl, color: PALETTE.codeInk, bg: PALETTE.codeBg }], searchHighlight, y),
        ];
        items.push({ id: `${idPrefix}-cc-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: codeW, bg: PALETTE.codeBg, runs: codeRuns });
        y++;
      });

      pushRail(`${idPrefix}-cb-r-${bIdx}`);
      items.push({ id: `${idPrefix}-cb-${bIdx}`, type: 'text', x: bodyX, y, width: codeW, text: '╰' + '─'.repeat(Math.max(1, codeW - 1)), color: PALETTE.dim, bg: PALETTE.codeBg });
      y++;
    } else if (b.kind === 'hr') {
      pushRail(`${idPrefix}-hr-r-${bIdx}`);
      items.push({ id: `${idPrefix}-hr-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: '─'.repeat(Math.max(4, Math.min(bodyW, 44))), color: PALETTE.dim });
      y++;
    } else if (b.kind === 'heading') {
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: PALETTE.positive, bold: true }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        const finalRuns = highlightRunsForSearch(rLine, searchHighlight, y);
        pushRail(`${idPrefix}-h-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-hd-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    } else if (b.kind === 'alert') {
      const st = alertStyleFor(b.alertType);
      const aW = Math.max(8, bodyW - 2);
      pushRail(`${idPrefix}-al-rh-${bIdx}`);
      items.push({
        id: `${idPrefix}-al-h-${bIdx}`,
        type: 'rich',
        x: bodyX,
        y,
        width: bodyW,
        bg: PALETTE.codeBg,
        runs: [
          { text: '┃ ', color: st.color, bold: true, bg: PALETTE.codeBg },
          { text: st.label, color: st.color, bold: true, bg: PALETTE.codeBg },
        ],
      });
      y++;
      b.lines.forEach((al, ai) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(al, { color: baseTextColor, bg: PALETTE.codeBg }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, aW);
        wrapped.forEach((rLine, li) => {
          const finalRuns = [{ text: '┃ ', color: st.color, bg: PALETTE.codeBg }, ...highlightRunsForSearch(rLine, searchHighlight, y)];
          pushRail(`${idPrefix}-al-r-${bIdx}-${ai}-${li}`);
          items.push({
            id: `${idPrefix}-al-${bIdx}-${ai}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            bg: PALETTE.codeBg,
            runs: finalRuns,
          });
          emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
          y++;
        });
      });
    } else if (b.kind === 'quote') {
      const qW = Math.max(8, bodyW - 2);
      b.lines.forEach((ql, qi) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(ql, { color: PALETTE.muted, italic: true }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, qW);
        wrapped.forEach((rLine, li) => {
          const finalRuns = [{ text: '┃ ', color: PALETTE.dim }, ...highlightRunsForSearch(rLine, searchHighlight, y)];
          pushRail(`${idPrefix}-q-r-${bIdx}-${qi}-${li}`);
          items.push({
            id: `${idPrefix}-q-${bIdx}-${qi}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            runs: finalRuns,
          });
          emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
          y++;
        });
      });
    } else if (b.kind === 'list') {
      const pad = ' '.repeat(b.indent || 0);
      const bCol = b.bulletColor === 'green' ? PALETTE.green : b.bulletColor === 'muted' ? PALETTE.muted : PALETTE.positive;
      const prefixW = (b.indent || 0) + textWidth(b.bullet);
      const itemW = Math.max(8, bodyW - prefixW);
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, itemW);
      wrapped.forEach((rLine, li) => {
        const leadRuns =
          li === 0
            ? [
                ...(pad ? [{ text: pad, color: baseTextColor }] : []),
                { text: b.bullet, color: bCol, bold: b.bulletColor === 'positive' },
              ]
            : [{ text: ' '.repeat(prefixW), color: baseTextColor }];
        const finalRuns = [...leadRuns, ...highlightRunsForSearch(rLine, searchHighlight, y)];
        pushRail(`${idPrefix}-l-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-l-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    } else if (b.kind === 'table') {
      const colCount = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
      const rawHeaders = Array.from({ length: colCount }, (_, ci) => String(b.headers[ci] || ''));
      const rawRows = b.rows.map((r) => Array.from({ length: colCount }, (_, ci) => String(r[ci] || '')));
      const cleanHeaders = rawHeaders.map((h) => stripInlineMdPlain(h));
      const cleanRows = rawRows.map((r) => r.map((c) => stripInlineMdPlain(c)));
      const widths = Array.from({ length: colCount }, (_, ci) =>
        Math.max(4, textWidth(cleanHeaders[ci]), ...cleanRows.map((r) => textWidth(r[ci])))
      );
      const overhead = 1 + colCount * 3;
      const maxCellsTotal = Math.max(colCount * 4, bodyW - overhead);
      let sumW = widths.reduce((a, v) => a + v, 0);
      while (sumW > maxCellsTotal) {
        let maxI = 0;
        for (let ci = 1; ci < colCount; ci++) if (widths[ci] > widths[maxI]) maxI = ci;
        if (widths[maxI] <= 4) break;
        widths[maxI]--;
        sumW--;
      }
      const topBorder = '┌' + widths.map((w) => '─'.repeat(w + 2)).join('┬') + '┐';
      const midBorder = '├' + widths.map((w) => '─'.repeat(w + 2)).join('┼') + '┤';
      const botBorder = '└' + widths.map((w) => '─'.repeat(w + 2)).join('┴') + '┘';
      const tableW = Math.min(bodyW, textWidth(topBorder));
      const tableBg = PALETTE.codeBg;
      const tableBorderColor = PALETTE.dim;

      const runsWidth = (runs) => runs.reduce((acc, r) => acc + textWidth(r?.text || ''), 0);
      const wrapTableCells = (cells, baseStyle) =>
        cells.map((rawCell, ci) => {
          const tmpLinks = [];
          const runs = parseInlineMarkdown(rawCell, baseStyle, tmpLinks);
          tmpLinks.forEach(collectLink);
          return wrapRichRuns(runs, widths[ci]);
        });
      const emitWrappedRow = (wrappedCols, baseStyle, rowPrefix) => {
        const rowH = Math.max(1, ...wrappedCols.map((lines) => lines.length));
        for (let li = 0; li < rowH; li++) {
          const lineRuns = [{ text: '│', color: tableBorderColor, bg: tableBg }];
          wrappedCols.forEach((lines, ci) => {
            const cellRuns = lines[li] || [];
            const usedW = runsWidth(cellRuns);
            const padR = Math.max(0, widths[ci] - usedW);
            lineRuns.push({ text: ' ', color: baseStyle.color, bg: tableBg });
            if (cellRuns.length) lineRuns.push(...highlightRunsForSearch(cellRuns, searchHighlight, y));
            lineRuns.push({ text: ' '.repeat(padR + 1), color: baseStyle.color, bg: tableBg });
            lineRuns.push({ text: '│', color: tableBorderColor, bg: tableBg });
          });
          pushRail(`${rowPrefix}-r-${li}`);
          items.push({ id: `${rowPrefix}-${li}`, type: 'rich', x: bodyX, y, width: tableW, bg: tableBg, runs: lineRuns });
          emitInlineLinkHits(y, bodyX, lineRuns, tableW);
          y++;
        }
      };

      const hdrStyle = { color: PALETTE.positive, bold: true, bg: tableBg };
      const cellStyle = { color: baseTextColor, bg: tableBg };
      const wrappedHeader = wrapTableCells(rawHeaders, hdrStyle);
      const wrappedRows = rawRows.map((row) => wrapTableCells(row, cellStyle));
      const hasMultiLineRows = wrappedRows.some((wr) => wr.some((lines) => lines.length > 1));

      pushRail(`${idPrefix}-tb-rt-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-t-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: topBorder, color: tableBorderColor, bg: tableBg });
      y++;
      emitWrappedRow(wrappedHeader, hdrStyle, `${idPrefix}-tb-h-${bIdx}`);
      pushRail(`${idPrefix}-tb-rm-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-m-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: midBorder, color: tableBorderColor, bg: tableBg });
      y++;
      wrappedRows.forEach((wr, ri) => {
        emitWrappedRow(wr, cellStyle, `${idPrefix}-tb-row-${bIdx}-${ri}`);
        if (hasMultiLineRows && ri < wrappedRows.length - 1) {
          pushRail(`${idPrefix}-tb-sr-${bIdx}-${ri}`);
          items.push({ id: `${idPrefix}-tb-s-${bIdx}-${ri}`, type: 'text', x: bodyX, y, width: tableW, text: midBorder, color: tableBorderColor, bg: tableBg });
          y++;
        }
      });
      pushRail(`${idPrefix}-tb-rb-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-b-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: botBorder, color: tableBorderColor, bg: tableBg });
      y++;
    } else {
      const lineText = b.text ?? b.content ?? '';
      if (!lineText.trim()) {
        pushRail(`${idPrefix}-bl-${bIdx}`);
        y++;
        continue;
      }
      const tmpLinks = [];
      const runs = parseInlineMarkdown(lineText, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        const finalRuns = highlightRunsForSearch(rLine, searchHighlight, y);
        pushRail(`${idPrefix}-t-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-b-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    }
  }
  return { items, endY: y };
}
