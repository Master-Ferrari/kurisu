import { openWebLink } from './web-links.js';
import { textWidth, fitText, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { actionButton } from './ui-actions.js';

async function upload(files) {
  if (!files.length || files.length > 64 || files.reduce((n, f) => n + f.size, 0) > 950000) {
    throw new Error('выберите до 64 файлов общим размером до 950 кб');
  }
  return Promise.all(files.map(async file => {
    const path = files.length === 1 && /\.html$/i.test(file.name) ? 'index.html' : file.name;
    if (/\.(html|css|m?js|json|txt|svg)$/.test(path)) return { path, content: await file.text() };
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { path, content: btoa(binary), base64: true };
  }));
}

export function createWebPane({ api, draw, copyTextToClipboard, showNotice, getOwner }) {
  let owner, pages = [], busy = false, error = '', slug = '', confirm = null, preview = null;
  const post = body => api('/app/api/web-artifacts', { method: 'POST', body: JSON.stringify(body) });
  async function run(operation = 'list', page = {}, files) {
    if (busy) return;
    const account = getOwner();
    if (owner !== account) { pages = []; preview = null; slug = ''; }
    owner = account;
    confirm = null;
    busy = true;
    error = '';
    draw();
    try {
      const result = await post({ operation, slug: page.slug, revision: page.revision, files });
      if (operation === 'preview') {
        preview = { ...page, url: result.url, until: Date.now() + 295000 };
      } else {
        if (operation === 'save') slug = '';
        pages = operation === 'list' ? result.pages : (await post({ operation: 'list' })).pages;
      }
    } catch (e) {
      error = e.message;
      showNotice(error);
    } finally {
      busy = false;
      draw();
    }
  }

  function choose(page) {
    const account = getOwner();
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = async () => {
      try {
        const files = await upload([...input.files]);
        if (account === getOwner()) await run('save', page, files);
      } catch (e) { showNotice(e.message); }
    };
    input.click();
  }

  function build(width, height, reserve, inset, sheet) {
    const body = [], w = Math.max(8, width - 4);
    let y = 0, x = 0;
    function line(value, color = PALETTE.muted) {
      if (x) { y++; x = 0; }
      for (const text of wrapWords(value, w)) {
        body.push({ id: 'web-line-' + y, type: 'text', x: 0, y: y++, width: w, text, color });
      }
    }
    function button(label, onActivate, intent) {
      const text = '[' + label + ']';
      if (x && x + textWidth(text) > w) { x = 0; y++; }
      body.push({ id: 'web-action-' + y + '-' + x, type: 'button', text, x, y,
        ...(intent ? { intent } : {}), onActivate: () => !busy && onActivate() });
      x += textWidth(text) + 1;
    }
    function link(url) {
      button('открыть', () => openWebLink(url));
      button('копировать', async () => showNotice(await copyTextToClipboard(url) ? 'ссылка скопирована' : 'не удалось скопировать'));
    }
    if (busy) line('загрузка…', PALETTE.amber);
    if (error) line(error, PALETTE.negative);
    if (owner === getOwner()) {
      line('новый черновик', PALETTE.foreground);
      body.push({ id: 'web-slug', type: 'input', x: 0, y: y++, width: w, value: slug,
        label: 'адрес страницы', placeholder: 'адрес без / · a-z, 0-9 и дефис', maxLength: 48,
        onInput: v => { slug = v; } });
      button('выбрать файлы', () => slug ? choose({ slug }) : showNotice('введите адрес страницы'), 'success');
      line('один html или index.html и ресурсы из одной папки. до 950 кб с учётом кодирования.');
      if (!pages.length && !busy) line('можно попросить агента создать веб-артефакт и обновить список.');
      for (const p of pages) {
        y++;
        line('/' + p.slug, PALETTE.foreground);
        line(!p.published ? 'черновик' : p.changed ? 'опубликовано · есть изменения' : 'опубликовано');
        const ask = (operation, message) => { confirm = { page: p, operation, message }; draw(); };
        if (confirm?.page === p) {
          line(confirm.message);
          button('подтвердить', () => {
            if (confirm.operation === 'replace') { confirm = null; draw(); choose(p); }
            else run(confirm.operation, p);
          }, confirm.operation === 'delete' ? 'danger' : 'success');
          button('отмена', () => { confirm = null; draw(); });
        } else {
          if (p.published) { link(p.url); button('снять', () => ask('unpublish', 'снять страницу с публикации?')); }
          if (p.changed) {
            button('предпросмотр', () => run('preview', p));
            button('опубликовать', () => ask('publish', 'страница и все файлы станут доступны всем по адресу ' + p.url + '. продолжить?'), 'success');
          }
          button('заменить', () => ask('replace', 'заменить весь черновик новыми файлами?'));
          button('удалить', () => ask('delete', 'удалить страницу вместе с черновиком без восстановления?'), 'danger');
          if (preview && preview.revision === p.revision && preview.until > Date.now()) {
            line('предпросмотр · ссылка действует 5 минут, не передавайте её другим');
            link(preview.url);
          }
        }
        y++; x = 0;
      }
    }
    const h = Math.max(1, (sheet?.dividerY ?? height - 1) - 3);
    const titleX = 2 + inset;
    const headerEnd = Math.max(titleX + 4, width - 2 - reserve);
    const refBtn = actionButton('refresh', {
      id: 'web-refresh',
      x: 0,
      y: 1,
      room: Math.max(3, headerEnd - titleX - Math.max(10, textWidth('веб-артефакты') + 2)),
      onActivate: () => run(),
    });
    refBtn.x = Math.max(titleX + 2, headerEnd - textWidth(refBtn.text));
    refBtn.buttonSurface = 'header';
    const titleWidth = Math.max(1, refBtn.x - titleX - 1);
    return [
      { id: 'web-box', type: 'box', x: 0, y: 0, width, height, color: PALETTE.line,
        dividers: sheet ? [2, sheet.dividerY] : [2] },
      { id: 'web-title', type: 'text', x: titleX, y: 1, width: titleWidth,
        text: fitText('веб-артефакты', titleWidth, true), color: PALETTE.foreground },
      refBtn,
      { id: 'web-list', type: 'scroll', x: 2, y: 3, width: w + 2, height: h,
        contentRows: Math.max(h, y + 1), items: body, label: 'веб-артефакты' },
      ...(sheet?.items || []),
    ];
  }
  return { build, refresh: () => run() };
}
