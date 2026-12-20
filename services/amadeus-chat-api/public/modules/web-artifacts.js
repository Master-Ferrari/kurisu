import { hasCustomWebLinkOpener, openWebLink, openWebLinkExternal } from './web-links.js';
import { textWidth, fitText, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { actionButton } from './ui-actions.js';

const MAX_HTML_BYTES = 4 * 1024 * 1024;

const VIEW_LABELS = [
  ['public', 'все'],
  ['amadeus', 'amadeus'],
  ['approved', 'одобренные'],
  ['owner', 'только я'],
];

const WRITE_LABELS = [
  ['rpc', 'только rpc'],
  ['owner', 'только я'],
  ['approved', 'одобренные'],
  ['amadeus', 'amadeus'],
  ['public', 'все'],
];

function labelFor(pairs, value) {
  const found = pairs.find(([k]) => k === value);
  return found ? found[1] : String(value || '');
}

function formatBytes(n) {
  const bytes = Math.max(0, Number(n || 0));
  if (bytes < 1024) return `${bytes} б`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} кб`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} мб`;
}

async function readSingleHtmlFile(file) {
  if (!file) throw new Error('выберите html-файл');
  if (file.size > MAX_HTML_BYTES) throw new Error('размер html превышает 4 мб');
  const html = await file.text();
  if (!html.trim()) throw new Error('html-файл пустой');
  return html;
}

export function createWebPane({ api, draw, copyTextToClipboard, showNotice, getOwner }) {
  let owner = null;
  let ownerSlug = '';
  let pages = [];
  let busy = false;
  let error = '';

  let uploadOpen = false;
  let newSlug = '';
  let newTitle = '';

  let editAddressId = '';
  let editSlugDraft = '';
  let editTitleDraft = '';

  let editAccessId = '';
  let approvedInput = '';

  let confirmDeleteId = '';

  const post = (body) =>
    api('/app/api/web-artifacts', { method: 'POST', body: JSON.stringify(body) });

  function resetAccountState(account) {
    owner = account;
    ownerSlug = '';
    pages = [];
    uploadOpen = false;
    newSlug = '';
    newTitle = '';
    editAddressId = '';
    editAccessId = '';
    approvedInput = '';
    confirmDeleteId = '';
  }

  async function run(body = { operation: 'list' }, { onSuccess, notice } = {}) {
    if (busy) return;
    const account = getOwner();
    if (owner !== account) resetAccountState(account);
    busy = true;
    error = '';
    draw();
    try {
      const result = await post(body);
      if (body.operation === 'list') {
        ownerSlug = result.ownerSlug || ownerSlug;
        pages = Array.isArray(result.pages) ? result.pages : [];
      } else {
        const listed = await post({ operation: 'list' });
        ownerSlug = listed.ownerSlug || ownerSlug;
        pages = Array.isArray(listed.pages) ? listed.pages : [];
      }
      if (onSuccess) onSuccess(result);
      if (notice) showNotice?.(notice);
    } catch (e) {
      error = e?.message || 'ошибка запроса';
      showNotice?.(error);
    } finally {
      busy = false;
      draw();
    }
  }

  function chooseHtml(onLoaded) {
    const account = getOwner();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.html,.htm,text/html';
    input.onchange = async () => {
      try {
        const html = await readSingleHtmlFile(input.files?.[0]);
        if (account === getOwner()) await onLoaded(html);
      } catch (e) {
        showNotice?.(e?.message || 'не удалось прочитать html');
      }
    };
    input.click();
  }

  function build(width, height, reserve = 0, inset = 0, sheet = null) {
    const body = [];
    const w = Math.max(12, width - 4);
    let y = 0;

    function pushTopLine(value, color = PALETTE.muted) {
      for (const text of wrapWords(value, w)) {
        body.push({ id: `web-top-${y}`, type: 'text', x: 0, y: y++, width: w, text, color });
      }
    }

    if (busy && !pages.length) pushTopLine('загрузка…', PALETTE.muted);
    if (error) pushTopLine(error, PALETTE.negative);

    if (owner === getOwner()) {
      // Top toolbar: upload toggle + counts
      const publishedCount = pages.filter((p) => p.published).length;
      const unpublishedCount = pages.length - publishedCount;
      const uploadLabel = uploadOpen ? '[скрыть загрузку]' : '[+ загрузить html]';
      body.push({
        id: 'web-toggle-upload',
        type: 'button',
        x: 0,
        y,
        text: uploadLabel,
        onActivate: () => {
          if (busy) return;
          uploadOpen = !uploadOpen;
          draw();
        },
      });
      const statText = `опубликовано: ${publishedCount}` + (unpublishedCount ? ` · снято: ${unpublishedCount}` : '');
      const statX = textWidth(uploadLabel) + 2;
      if (statX + textWidth(statText) <= w) {
        body.push({
          id: 'web-stats',
          type: 'text',
          x: statX,
          y,
          width: w - statX,
          text: statText,
          color: PALETTE.dim,
        });
        y += 2;
      } else {
        y++;
        pushTopLine(statText, PALETTE.dim);
        y++;
      }

      if (uploadOpen) {
        const boxTop = y;
        const innerX = 2;
        const innerW = Math.max(8, w - 4);
        let cy = boxTop + 1;
        const box = { id: 'web-upload-box', type: 'box', x: 0, y: boxTop, width: w, height: 1, color: PALETTE.line };
        body.push(box);
        body.push({
          id: 'web-up-hdr',
          type: 'text',
          x: innerX,
          y: cy++,
          width: innerW,
          text: fitText(`новая страница · /${ownerSlug || 'username'}/`, innerW, true),
          color: PALETTE.foreground,
        });
        body.push({
          id: 'web-new-slug',
          type: 'input',
          x: innerX,
          y: cy++,
          width: innerW,
          value: newSlug,
          label: 'адрес страницы',
          placeholder: 'pagename · a-z, 0-9, дефис',
          maxLength: 64,
          onInput: (v) => { newSlug = v; },
        });
        body.push({
          id: 'web-new-title',
          type: 'input',
          x: innerX,
          y: cy++,
          width: innerW,
          value: newTitle,
          label: 'название · необязательно',
          placeholder: 'название страницы',
          maxLength: 120,
          onInput: (v) => { newTitle = v; },
        });
        body.push({
          id: 'web-pick-html',
          type: 'button',
          x: innerX,
          y: cy++,
          text: '[выбрать html и опубликовать]',
          onActivate: () => {
            if (busy) return;
            const slugVal = newSlug.trim();
            if (!slugVal) {
              showNotice?.('введите адрес страницы');
              return;
            }
            chooseHtml((html) =>
              run(
                {
                  operation: 'publish',
                  slug: slugVal,
                  title: newTitle.trim() || slugVal,
                  html,
                  published: true,
                },
                {
                  onSuccess: () => {
                    newSlug = '';
                    newTitle = '';
                    uploadOpen = false;
                  },
                  notice: 'страница опубликована',
                }
              )
            );
          },
        });
        box.height = cy - boxTop + 1;
        y = boxTop + box.height + 1;
      }

      if (!pages.length && !busy) {
        pushTopLine('страниц пока нет.', PALETTE.muted);
        pushTopLine('подключи mcp pages в диалоге или загрузи однофайловый html кнопкой выше.', PALETTE.dim);
      }

      // Render every page in its own FrameMono box frame (like plugins pane)
      for (const p of pages) {
        const cardTop = y;
        const innerX = 2;
        const innerW = Math.max(8, w - 4);
        const dividers = [];
        const cardBox = {
          id: `web-card-${p.id}`,
          type: 'box',
          x: 0,
          y: cardTop,
          width: w,
          height: 1,
          color: PALETTE.line,
          dividers,
        };
        body.push(cardBox);
        let cy = cardTop + 1;
        let cx = innerX;

        const flushRow = () => {
          if (cx > innerX) {
            cy++;
            cx = innerX;
          }
        };

        const cardLine = (text, color = PALETTE.muted, extra = null) => {
          flushRow();
          for (const part of wrapWords(text, innerW)) {
            body.push({
              id: `web-c-${p.id}-l-${cy}`,
              type: 'text',
              x: innerX,
              y: cy++,
              width: innerW,
              text: fitText(part, innerW, true),
              color,
              ...(extra || {}),
            });
          }
        };

        const cardBtn = (key, label, onActivate) => {
          const text = `[${label}]`;
          const bw = textWidth(text);
          if (cx > innerX && cx + bw > innerX + innerW) {
            cy++;
            cx = innerX;
          }
          body.push({
            id: `web-c-${p.id}-b-${key}`,
            type: 'button',
            x: cx,
            y: cy,
            text,
            onActivate: () => !busy && onActivate(),
          });
          cx += bw + 1;
        };

        const cardToggle = (key, label, active, onActivate) => {
          const text = active ? `• ${label}` : `[${label}]`;
          const bw = textWidth(text);
          if (cx > innerX && cx + bw > innerX + innerW) {
            cy++;
            cx = innerX;
          }
          if (active) {
            body.push({
              id: `web-c-${p.id}-t-${key}`,
              type: 'text',
              x: cx,
              y: cy,
              width: bw,
              text,
              color: PALETTE.foreground,
              bold: true,
            });
          } else {
            body.push({
              id: `web-c-${p.id}-t-${key}`,
              type: 'button',
              x: cx,
              y: cy,
              text,
              onActivate: () => !busy && onActivate(),
            });
          }
          cx += bw + 1;
        };

        // Header line: title + status badge
        const statusLabel = p.published ? 'опубликовано' : 'снято';
        const statusW = textWidth(statusLabel);
        const titleMaxW = Math.max(4, innerW - statusW - 2);
        body.push({
          id: `web-c-${p.id}-title`,
          type: 'text',
          x: innerX,
          y: cy,
          width: titleMaxW,
          text: fitText(p.title || p.slug, titleMaxW, true),
          color: PALETTE.foreground,
          bold: true,
        });
        body.push({
          id: `web-c-${p.id}-status`,
          type: 'text',
          x: innerX + innerW - statusW,
          y: cy,
          width: statusW,
          text: statusLabel,
          color: p.published ? PALETTE.positive : PALETTE.dim,
        });
        cy++;

        // Path + immutable ID
        cardLine(`${p.path} · id: ${p.id}`, PALETTE.muted);

        // Access + SQLite summary
        const viewText =
          p.viewAccess === 'approved'
            ? `одобренные: ${(p.approvedUsers || []).length}`
            : labelFor(VIEW_LABELS, p.viewAccess);
        const sqlText = p.sqlEnabled
          ? p.sqlWriteAccess === 'rpc'
            ? `sqlite: только rpc · ${formatBytes(p.dbBytes)}`
            : `sqlite: запись ${labelFor(WRITE_LABELS, p.sqlWriteAccess)} · ${formatBytes(p.dbBytes)}`
          : 'sqlite: выкл';
        const rpcText = p.hasServerRpc ? ` · rpc: ${(p.rpcFunctions || []).length}` : '';
        const syncText = p.hasSharedSync ? ` · sync: ${(p.sharedFunctions || []).length}` : '';
        cardLine(`доступ: ${viewText} · ${sqlText}${rpcText}${syncText} · html ${formatBytes(p.htmlBytes)}`, PALETTE.dim);

        // Divider before actions
        dividers.push(cy - cardTop);
        cy++;

        // Primary actions
        if (p.published) {
          const openText = '[открыть]';
          const openW = textWidth(openText);
          const showExt = hasCustomWebLinkOpener();
          const extText = '[↗]';
          const extW = showExt ? textWidth(extText) : 0;
          if (cx > innerX && cx + openW + extW > innerX + innerW) {
            cy++;
            cx = innerX;
          }
          body.push({
            id: `web-c-${p.id}-b-open`,
            type: 'button',
            x: cx,
            y: cy,
            text: openText,
            onActivate: () => !busy && openWebLink(p.url),
          });
          cx += openW;
          if (showExt) {
            body.push({
              id: `web-c-${p.id}-b-open-ext`,
              type: 'button',
              x: cx,
              y: cy,
              text: extText,
              label: 'открыть в системном браузере',
              onActivate: () => !busy && openWebLinkExternal(p.url),
            });
            cx += extW;
          }
          cx += 1;
          cardBtn('copy', 'копировать', async () => {
            showNotice?.(
              (await copyTextToClipboard(p.url)) ? 'ссылка скопирована' : 'не удалось скопировать'
            );
          });
        }
        cardBtn('copy-id', 'id', async () => {
          showNotice?.(
            (await copyTextToClipboard(p.id)) ? `id ${p.id} скопирован` : 'не удалось скопировать'
          );
        });
        cardBtn('addr', editAddressId === p.id ? 'скрыть адрес' : 'адрес', () => {
          if (editAddressId === p.id) {
            editAddressId = '';
          } else {
            editAddressId = p.id;
            editSlugDraft = p.slug;
            editTitleDraft = p.title || p.slug;
            editAccessId = '';
            confirmDeleteId = '';
          }
          draw();
        });
        cardBtn('access', editAccessId === p.id ? 'скрыть доступ' : 'доступ', () => {
          if (editAccessId === p.id) {
            editAccessId = '';
          } else {
            editAccessId = p.id;
            approvedInput = '';
            editAddressId = '';
            confirmDeleteId = '';
          }
          draw();
        });
        if (p.published) {
          cardBtn('unpub', 'снять', () =>
            run({ operation: 'unpublish', id: p.id }, { notice: 'страница снята с публикации' })
          );
        } else {
          cardBtn('pub', 'опубликовать', () =>
            run({ operation: 'update', id: p.id, published: true }, { notice: 'страница опубликована' })
          );
        }
        cardBtn('del', 'удалить', () => {
          confirmDeleteId = confirmDeleteId === p.id ? '' : p.id;
          editAddressId = '';
          editAccessId = '';
          draw();
        });
        flushRow();

        // Sub-panel: change address / title
        if (editAddressId === p.id) {
          dividers.push(cy - cardTop);
          cy++;
          cardLine(`изменить адрес /${p.ownerSlug || ownerSlug || 'username'}/`, PALETTE.foreground);
          body.push({
            id: `web-edit-slug-${p.id}`,
            type: 'input',
            x: innerX,
            y: cy++,
            width: innerW,
            value: editSlugDraft,
            label: 'адрес',
            placeholder: 'pagename',
            maxLength: 64,
            onInput: (v) => { editSlugDraft = v; },
          });
          body.push({
            id: `web-edit-title-${p.id}`,
            type: 'input',
            x: innerX,
            y: cy++,
            width: innerW,
            value: editTitleDraft,
            label: 'название',
            placeholder: 'название страницы',
            maxLength: 120,
            onInput: (v) => { editTitleDraft = v; },
          });
          cardBtn('save-addr', 'сохранить', () =>
            run(
              {
                operation: 'update',
                id: p.id,
                slug: editSlugDraft.trim(),
                title: editTitleDraft.trim() || editSlugDraft.trim(),
              },
              {
                onSuccess: () => { editAddressId = ''; },
                notice: 'адрес обновлён',
              }
            )
          );
          cardBtn('cancel-addr', 'отмена', () => {
            editAddressId = '';
            draw();
          });
          flushRow();
        }

        // Sub-panel: access & approved users & sqlite
        if (editAccessId === p.id) {
          dividers.push(cy - cardTop);
          cy++;
          cardLine('кто видит страницу:', PALETTE.foreground);
          for (const [val, lbl] of VIEW_LABELS) {
            cardToggle(`v-${val}`, lbl, p.viewAccess === val, () =>
              run({ operation: 'update', id: p.id, viewAccess: val })
            );
          }
          flushRow();

          cardLine('личный sqlite:', PALETTE.foreground);
          cardToggle('sql-on', 'вкл', Boolean(p.sqlEnabled), () =>
            run({ operation: 'update', id: p.id, sqlEnabled: true })
          );
          cardToggle('sql-off', 'выкл', !p.sqlEnabled, () =>
            run({ operation: 'update', id: p.id, sqlEnabled: false })
          );
          flushRow();

          if (p.sqlEnabled) {
            cardLine('кто может писать в sqlite:', PALETTE.foreground);
            for (const [val, lbl] of WRITE_LABELS) {
              cardToggle(`w-${val}`, lbl, p.sqlWriteAccess === val, () =>
                run({ operation: 'update', id: p.id, sqlWriteAccess: val })
              );
            }
            flushRow();
          }

          cardLine('одобренные пользователи Amadeus:', PALETTE.foreground);
          const approved = Array.isArray(p.approvedUsers) ? p.approvedUsers : [];
          if (!approved.length) {
            cardLine('список пуст · владелец всегда имеет доступ', PALETTE.dim);
          } else {
            for (const u of approved) {
              const display = u.username ? `${u.username} · ${u.id}` : u.id;
              const remText = '[убрать]';
              const remW = textWidth(remText);
              const nameW = Math.max(4, innerW - remW - 2);
              body.push({
                id: `web-ap-u-${p.id}-${u.id}`,
                type: 'text',
                x: innerX,
                y: cy,
                width: nameW,
                text: fitText(display, nameW, true),
                color: PALETTE.muted,
              });
              body.push({
                id: `web-ap-rm-${p.id}-${u.id}`,
                type: 'button',
                x: innerX + innerW - remW,
                y: cy,
                text: remText,
                onActivate: () =>
                  !busy &&
                  run({ operation: 'remove_approved', id: p.id, userId: u.id }, { notice: 'пользователь удалён' }),
              });
              cy++;
            }
          }
          body.push({
            id: `web-ap-in-${p.id}`,
            type: 'input',
            x: innerX,
            y: cy++,
            width: innerW,
            value: approvedInput,
            label: 'добавить пользователя',
            placeholder: '@username или telegram id',
            maxLength: 64,
            onInput: (v) => { approvedInput = v; },
          });
          cardBtn('ap-add', 'добавить', () => {
            const target = approvedInput.trim();
            if (!target) {
              showNotice?.('введите @username или telegram id');
              return;
            }
            run(
              { operation: 'add_approved', id: p.id, target },
              {
                onSuccess: () => { approvedInput = ''; },
                notice: 'пользователь добавлен',
              }
            );
          });
          cardBtn('ap-done', 'готово', () => {
            editAccessId = '';
            draw();
          });
          flushRow();
        }

        // Sub-panel: delete confirmation
        if (confirmDeleteId === p.id) {
          dividers.push(cy - cardTop);
          cy++;
          cardLine('удалить страницу и её sqlite без восстановления?', PALETTE.muted);
          cardBtn('ok-del', 'подтвердить', () =>
            run(
              { operation: 'delete', id: p.id },
              {
                onSuccess: () => { confirmDeleteId = ''; },
                notice: 'страница удалена',
              }
            )
          );
          cardBtn('no-del', 'отмена', () => {
            confirmDeleteId = '';
            draw();
          });
          flushRow();
        }

        cardBox.height = cy - cardTop + 1;
        y = cardTop + cardBox.height + 1;
      }
    }

    const h = Math.max(1, (sheet?.dividerY ?? height - 1) - 3);
    const titleX = 2 + inset;
    const headerEnd = Math.max(titleX + 4, width - 2 - reserve);
    const fullTitle = ownerSlug ? `веб-страницы · /${ownerSlug}/` : 'веб-страницы';
    const refBtn = actionButton('refresh', {
      id: 'web-refresh',
      x: 0,
      y: 1,
      room: Math.max(3, headerEnd - titleX - Math.max(10, textWidth('веб-страницы') + 2)),
      onActivate: () => run({ operation: 'list' }),
    });
    refBtn.x = Math.max(titleX + 2, headerEnd - textWidth(refBtn.text));
    refBtn.buttonSurface = 'header';
    const titleWidth = Math.max(1, refBtn.x - titleX - 1);

    return [
      {
        id: 'web-box',
        type: 'box',
        x: 0,
        y: 0,
        width,
        height,
        color: PALETTE.line,
        dividers: sheet ? [2, sheet.dividerY] : [2],
      },
      {
        id: 'web-title',
        type: 'text',
        x: titleX,
        y: 1,
        width: titleWidth,
        text: fitText(fullTitle, titleWidth, true),
        color: PALETTE.foreground,
      },
      refBtn,
      {
        id: 'web-list',
        type: 'scroll',
        x: 2,
        y: 3,
        width: w + 2,
        height: h,
        contentRows: Math.max(h, y + 1),
        items: body,
        label: 'веб-страницы',
      },
      ...(sheet?.items || []),
    ];
  }

  return { build, refresh: () => run({ operation: 'list' }) };
}
