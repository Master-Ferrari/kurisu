import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';

// Splits a shell-style argument string into tokens while honoring single/double quotes and escapes.
export function parseArgsString(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return [];
  const out = [];
  let cur = '';
  let quote = '';
  let inToken = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) out.push(cur);
  return out;
}

export function formatArgsString(args = []) {
  if (!Array.isArray(args) || !args.length) return '';
  return args
    .map((a) => {
      const s = String(a ?? '');
      if (s === '' || /[\s"']/.test(s)) {
        return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return s;
    })
    .join(' ');
}

export function parseKeyValueLines(raw = '', sep = '=') {
  const out = {};
  const lines = String(raw || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function formatKeyValueLines(obj, sep = '=') {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj)
    .filter(([k]) => String(k || '').trim() !== '')
    .map(([k, v]) => `${k}${sep === ':' ? ': ' : '='}${v ?? ''}`)
    .join('\n');
}

function buildConfigFromForm(form) {
  const transport = form.transport === 'http' ? 'http' : 'stdio';
  const cfg = {
    name: String(form.name || '').trim().toLowerCase(),
    transport,
    enabled: form.enabled !== false,
  };
  if (transport === 'http') {
    cfg.url = String(form.url || '').trim();
    const headers = parseKeyValueLines(form.headersText || '', ':');
    if (Object.keys(headers).length) cfg.headers = headers;
  } else {
    cfg.command = String(form.command || '').trim();
    const args = parseArgsString(form.argsText || '');
    if (args.length) cfg.args = args;
    const cwd = String(form.cwd || '').trim();
    if (cwd) cfg.cwd = cwd;
    const env = parseKeyValueLines(form.envText || '', '=');
    if (Object.keys(env).length) cfg.env = env;
  }
  return cfg;
}

function makeEmptyForm() {
  return {
    previousName: '',
    name: '',
    transport: 'stdio',
    enabled: true,
    command: '',
    argsText: '',
    cwd: '',
    envText: '',
    url: '',
    headersText: '',
  };
}

function makeFormFromServer(srv) {
  return {
    previousName: srv.name || '',
    name: srv.name || '',
    transport: srv.transport === 'http' ? 'http' : 'stdio',
    enabled: srv.enabled !== false,
    command: srv.command || '',
    argsText: formatArgsString(srv.args || []),
    cwd: srv.cwd || '',
    envText: formatKeyValueLines(srv.env, '='),
    url: srv.url || '',
    headersText: formatKeyValueLines(srv.headers, ':'),
  };
}

function formatTestSummary(res) {
  if (!res) return null;
  if (res.ok) {
    const info = [res.serverName, res.serverVersion].filter(Boolean).join(' ');
    const count = Number(res.toolCount ?? res.tools?.length ?? 0);
    const preview = Array.isArray(res.tools) && res.tools.length
      ? ': ' + res.tools.slice(0, 6).join(', ') + (res.tools.length > 6 ? ` (+${res.tools.length - 6})` : '')
      : '';
    return {
      ok: true,
      text: `✓ ок${info ? ` (${info})` : ''} · ${count} инстр.${preview}`,
    };
  }
  const tail = res.stderr ? ` · ${String(res.stderr).replace(/\s+/g, ' ').slice(0, 120)}` : '';
  return {
    ok: false,
    text: `✗ ${res.error || 'ошибка проверки'}${tail}`,
  };
}

export function buildMcpModal(ctx, m, modalCloseBtn) {
  if (!m || m.kind !== 'mcp-manager') return null;
  const { state, frame, draw, showNotice, getNative, refreshLocalMcps } = ctx;
  const native = getNative?.();

  const w = Math.max(44, Math.min(state.cols - 4, 78));
  const h = Math.max(16, Math.min(state.rows - 2, 28));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));
  const innerW = w - 6;

  const closeModal = () => {
    if (m.busy) return;
    state.modal = null;
    draw();
  };

  if (!native || !native.listMcpServers) {
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: Math.min(w, 56),
      height: 9,
      label: 'мсп',
      onDismiss: closeModal,
      items: [
        { id: 'mcp-box', type: 'box', x: 0, y: 0, width: Math.min(w, 56), height: 9, title: 'локальные мсп', color: PALETTE.positive },
        modalCloseBtn('mcp-close', Math.min(w, 56)),
        { id: 'mcp-na', type: 'text', x: 3, y: 3, width: Math.min(w, 56) - 6, wrap: true, text: 'локальные мсп настраиваются только в десктоп-версии amadeus для пк.', color: PALETTE.muted },
        { id: 'mcp-ok', type: 'button', x: 3, y: 6, text: '[закрыть]', color: PALETTE.positive, onActivate: closeModal },
      ],
    };
  }

  const servers = Array.isArray(state.localMcps) ? state.localMcps : [];
  const view = m.view || 'list';
  const testResults = m.testResults || (m.testResults = {});
  const devLabel = state.pcMount?.deviceLabel || 'этот пк';

  const applyServerList = (list) => {
    state.localMcps = Array.isArray(list) ? list : [];
    draw();
  };

  const runTest = async (cfg, resultKey) => {
    if (m.busy) return;
    m.busy = true;
    m.error = '';
    testResults[resultKey] = { testing: true, text: 'проверка подключения…' };
    draw();
    try {
      const res = await native.testMcpServer(cfg);
      testResults[resultKey] = formatTestSummary(res);
    } catch (err) {
      testResults[resultKey] = { ok: false, text: '✗ ' + (err?.message || String(err)) };
    } finally {
      m.busy = false;
      draw();
    }
  };

  // ==================== VIEW 2: FORM (ADD / EDIT) ====================
  if (view === 'form') {
    const form = m.form || (m.form = makeEmptyForm());
    const isEdit = Boolean(form.previousName);
    const isHttp = form.transport === 'http';
    const scrollH = Math.max(6, h - 6);
    const contentW = Math.max(20, w - 6);

    const submitForm = async () => {
      if (m.busy) return;
      const cfg = buildConfigFromForm(form);
      m.busy = true;
      m.error = '';
      draw();
      try {
        const list = await native.saveMcpServer(cfg, form.previousName || '');
        applyServerList(list);
        m.view = 'list';
        m.form = null;
        m.error = '';
        showNotice(`мсп "${cfg.name}" сохранён`);
      } catch (err) {
        m.error = typeof err === 'string' ? err : err?.message || 'ошибка сохранения';
      } finally {
        m.busy = false;
        draw();
      }
    };

    const formItems = [];
    let cy = 0;

    formItems.push(
      { id: 'mcpf-name-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'имя (латиница, цифры, - и _):', color: PALETTE.dim },
      {
        id: 'mcpf-name',
        type: 'input',
        x: 1,
        y: cy + 1,
        width: contentW - 2,
        value: form.name || '',
        placeholder: 'blender, github, unity…',
        label: 'имя мсп-сервера',
        maxLength: 32,
        onInput: (v) => { form.name = v; if (m.error) { m.error = ''; draw(); } },
        onSubmit: submitForm,
      }
    );
    cy += 3;

    const stdioTxt = !isHttp ? '[● stdio (команда)]' : '[○ stdio (команда)]';
    const httpTxt = isHttp ? '[● http / sse (url)]' : '[○ http / sse (url)]';
    const enTxt = form.enabled !== false ? '[● включён]' : '[○ выключен]';
    formItems.push(
      { id: 'mcpf-tr-lbl', type: 'text', x: 1, y: cy, width: 14, text: 'тип:', color: PALETTE.dim },
      {
        id: 'mcpf-tr-stdio',
        type: 'button',
        x: 6,
        y: cy,
        text: stdioTxt,
        color: !isHttp ? PALETTE.positive : PALETTE.muted,
        onActivate: () => { form.transport = 'stdio'; m.error = ''; draw(); },
      },
      {
        id: 'mcpf-tr-http',
        type: 'button',
        x: 7 + textWidth(stdioTxt),
        y: cy,
        text: httpTxt,
        color: isHttp ? PALETTE.positive : PALETTE.muted,
        onActivate: () => { form.transport = 'http'; m.error = ''; draw(); },
      }
    );
    cy += 2;

    formItems.push(
      { id: 'mcpf-en-lbl', type: 'text', x: 1, y: cy, width: 10, text: 'статус:', color: PALETTE.dim },
      {
        id: 'mcpf-en-btn',
        type: 'button',
        x: 9,
        y: cy,
        text: enTxt,
        color: form.enabled !== false ? PALETTE.positive : PALETTE.muted,
        onActivate: () => { form.enabled = form.enabled === false; draw(); },
      }
    );
    cy += 2;

    if (!isHttp) {
      formItems.push(
        { id: 'mcpf-cmd-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'команда запуска:', color: PALETTE.dim },
        {
          id: 'mcpf-cmd',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.command || '',
          placeholder: 'npx / uvx / python / путь к бинарнику',
          label: 'команда запуска мсп',
          maxLength: 260,
          onInput: (v) => { form.command = v; if (m.error) { m.error = ''; draw(); } },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-args-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'аргументы (через пробел, можно в "кавычках"):', color: PALETTE.dim },
        {
          id: 'mcpf-args',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.argsText || '',
          placeholder: '-y @modelcontextprotocol/server-filesystem C:\\Projects',
          label: 'аргументы команды',
          maxLength: 600,
          onInput: (v) => { form.argsText = v; },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-cwd-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'рабочая папка (опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-cwd',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.cwd || '',
          placeholder: 'пусто = папка проекта или домашняя',
          label: 'рабочая папка мсп',
          maxLength: 300,
          onInput: (v) => { form.cwd = v; },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-env-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'переменные среды (KEY=VALUE по строкам, опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-env',
          type: 'textarea',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          height: 3,
          noUnderline: true,
          value: form.envText || '',
          placeholder: 'API_KEY=...\nPORT=9876',
          label: 'переменные окружения',
          onInput: (v) => { form.envText = v; },
        }
      );
      cy += 5;
    } else {
      formItems.push(
        { id: 'mcpf-url-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'url локального мсп-сервера:', color: PALETTE.dim },
        {
          id: 'mcpf-url',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.url || '',
          placeholder: 'http://127.0.0.1:8080/mcp',
          label: 'url мсп-сервера',
          maxLength: 400,
          onInput: (v) => { form.url = v; if (m.error) { m.error = ''; draw(); } },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-hdr-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'http-заголовки (Key: Value по строкам, опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-hdr',
          type: 'textarea',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          height: 3,
          noUnderline: true,
          value: form.headersText || '',
          placeholder: 'Authorization: Bearer ...',
          label: 'http-заголовки',
          onInput: (v) => { form.headersText = v; },
        }
      );
      cy += 5;
    }

    const formTest = testResults.__form__;
    if (formTest) {
      const lines = wrapWords(formTest.text, Math.max(12, contentW - 2));
      for (let i = 0; i < Math.min(3, lines.length); i++) {
        formItems.push({
          id: `mcpf-tr-${i}`,
          type: 'text',
          x: 1,
          y: cy + i,
          width: contentW - 2,
          text: lines[i],
          color: formTest.testing ? PALETTE.muted : formTest.ok ? PALETTE.green : PALETTE.amber,
        });
      }
      cy += Math.min(3, lines.length) + 1;
    }

    if (m.error) {
      const errLines = wrapWords(m.error, Math.max(12, contentW - 2));
      for (let i = 0; i < Math.min(2, errLines.length); i++) {
        formItems.push({
          id: `mcpf-err-${i}`,
          type: 'text',
          x: 1,
          y: cy + i,
          width: contentW - 2,
          text: errLines[i],
          color: PALETTE.amber,
        });
      }
      cy += Math.min(2, errLines.length) + 1;
    }

    const saveTxt = m.busy ? '[сохранение…]' : '[сохранить]';
    const testTxt = '[проверить]';
    const backTxt = '[назад]';
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: isEdit ? `мсп ${form.previousName}` : 'новый мсп',
      onDismiss: closeModal,
      items: [
        {
          id: 'mcpf-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText(isEdit ? `мсп · ${form.previousName}` : 'новый мсп', Math.max(10, w - 10), true),
          color: PALETTE.positive,
          dividers: [h - 3],
        },
        modalCloseBtn('mcpf-close', w),
        {
          id: 'mcpf-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: w - 2,
          height: scrollH,
          label: 'форма мсп',
          contentRows: Math.max(scrollH, cy + 1),
          items: formItems,
        },
        {
          id: 'mcpf-save',
          type: 'button',
          x: 3,
          y: h - 2,
          text: saveTxt,
          disabled: Boolean(m.busy),
          color: PALETTE.positive,
          onActivate: submitForm,
        },
        {
          id: 'mcpf-test',
          type: 'button',
          x: 4 + textWidth(saveTxt),
          y: h - 2,
          text: testTxt,
          disabled: Boolean(m.busy),
          color: PALETTE.muted,
          onActivate: () => runTest(buildConfigFromForm(form), '__form__'),
        },
        {
          id: 'mcpf-back',
          type: 'button',
          x: 5 + textWidth(saveTxt) + textWidth(testTxt),
          y: h - 2,
          text: backTxt,
          disabled: Boolean(m.busy),
          color: PALETTE.muted,
          onActivate: () => {
            m.view = 'list';
            m.form = null;
            m.error = '';
            delete testResults.__form__;
            draw();
          },
        },
      ],
    };
  }

  // ==================== VIEW 3: JSON IMPORT ====================
  if (view === 'import') {
    const taH = Math.max(6, h - 9);
    const submitImport = async () => {
      if (m.busy) return;
      m.busy = true;
      m.error = '';
      draw();
      try {
        const list = await native.importMcpJson(m.jsonText || '');
        applyServerList(list);
        m.view = 'list';
        m.jsonText = '';
        m.error = '';
        showNotice('мсп из json импортированы');
      } catch (err) {
        m.error = typeof err === 'string' ? err : err?.message || 'ошибка разбора json';
      } finally {
        m.busy = false;
        draw();
      }
    };

    const impTxt = m.busy ? '[импорт…]' : '[импортировать]';
    const loadCurTxt = '[текущий конфиг]';
    const backTxt = '[назад]';

    const items = [
      {
        id: 'mcpi-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('вставить json конфиг мсп', Math.max(10, w - 10), true),
        color: PALETTE.positive,
        dividers: [h - 3],
      },
      modalCloseBtn('mcpi-close', w),
      {
        id: 'mcpi-hint',
        type: 'text',
        x: 3,
        y: 2,
        width: innerW,
        text: fitText('формат claude/cursor: {"mcpServers": {"name": {"command": "...", "args": [...]}}}', innerW, true),
        color: PALETTE.muted,
      },
      {
        id: 'mcpi-ta',
        type: 'textarea',
        x: 3,
        y: 4,
        width: innerW,
        height: taH,
        noUnderline: true,
        value: m.jsonText || '',
        placeholder: '{\n  "mcpServers": {\n    "blender": { "command": "uvx", "args": ["blender-mcp"] }\n  }\n}',
        label: 'json конфиг мсп',
        onInput: (v) => { m.jsonText = v; if (m.error) { m.error = ''; draw(); } },
      },
    ];
    if (m.error) {
      items.push({
        id: 'mcpi-err',
        type: 'text',
        x: 3,
        y: h - 4,
        width: innerW,
        text: fitText(m.error, innerW, true),
        color: PALETTE.amber,
      });
    }
    items.push(
      {
        id: 'mcpi-go',
        type: 'button',
        x: 3,
        y: h - 2,
        text: impTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.positive,
        onActivate: submitImport,
      },
      {
        id: 'mcpi-cur',
        type: 'button',
        x: 4 + textWidth(impTxt),
        y: h - 2,
        text: loadCurTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.muted,
        onActivate: async () => {
          try {
            m.jsonText = await native.exportMcpJson();
            m.error = '';
            draw();
            setTimeout(() => frame.focus('mcpi-ta'), 0);
          } catch (err) {
            m.error = err?.message || String(err);
            draw();
          }
        },
      },
      {
        id: 'mcpi-back',
        type: 'button',
        x: 5 + textWidth(impTxt) + textWidth(loadCurTxt),
        y: h - 2,
        text: backTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.muted,
        onActivate: () => {
          m.view = 'list';
          m.error = '';
          draw();
        },
      }
    );

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'импорт json мсп',
      onDismiss: closeModal,
      items,
    };
  }

  // ==================== VIEW 1: LIST ====================
  const addTxt = '[+ добавить]';
  const pasteTxt = '[вставить json]';
  const fileTxt = '[mcp.json]';
  const hasListErr = Boolean(m.error);
  const scrollH = Math.max(4, h - 7 - (hasListErr ? 1 : 0));
  const contentW = Math.max(20, w - 6);
  const listItems = [];
  let cy = 0;

  if (!servers.length) {
    const emptyLines = [
      'пока не подключено ни одного мсп-сервера.',
      '',
      'мсп работают локально на этом пк и автоматически',
      'передаются курису в диалоги, запущенные с этого клиента.',
      '',
      'нажми [+ добавить] для формы или [вставить json], чтобы',
      'вставить готовый конфиг из инструкции нужной программы.',
    ];
    for (let i = 0; i < emptyLines.length; i++) {
      if (!emptyLines[i]) continue;
      listItems.push({
        id: `mcp-empty-${i}`,
        type: 'text',
        x: 1,
        y: cy + i,
        width: contentW - 2,
        text: fitText(emptyLines[i], contentW - 2, true),
        color: i === 0 ? PALETTE.foreground : PALETTE.muted,
      });
    }
    cy = emptyLines.length + 1;
  } else {
    for (const srv of servers) {
      const on = srv.enabled !== false;
      const dot = on ? '●' : '○';
      const kindTag = srv.transport === 'http' ? 'http' : 'stdio';
      const detail = srv.transport === 'http'
        ? (srv.url || '')
        : [srv.command, ...(srv.args || [])].filter(Boolean).join(' ');

      listItems.push(
        {
          id: `mcp-dot-${srv.name}`,
          type: 'text',
          x: 1,
          y: cy,
          width: 2,
          text: dot,
          color: on ? PALETTE.green : PALETTE.dim,
        },
        {
          id: `mcp-name-${srv.name}`,
          type: 'text',
          x: 3,
          y: cy,
          width: Math.min(34, textWidth(srv.name) + 1),
          text: srv.name,
          color: on ? PALETTE.foreground : PALETTE.muted,
        },
        {
          id: `mcp-kind-${srv.name}`,
          type: 'text',
          x: 4 + Math.min(34, textWidth(srv.name) + 1),
          y: cy,
          width: textWidth(kindTag) + 2,
          text: `(${kindTag})`,
          color: PALETTE.dim,
        }
      );

      if (detail) {
        listItems.push({
          id: `mcp-det-${srv.name}`,
          type: 'text',
          x: 3,
          y: cy + 1,
          width: contentW - 4,
          text: fitText(detail, contentW - 4, true),
          color: PALETTE.muted,
        });
        cy += 2;
      } else {
        cy += 1;
      }

      const togTxt = on ? '[выкл]' : '[вкл]';
      const tstTxt = '[тест]';
      const edtTxt = '[ред.]';
      const delTxt = '[удалить]';
      let bx = 3;

      listItems.push({
        id: `mcp-tog-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: togTxt,
        disabled: Boolean(m.busy),
        color: on ? PALETTE.muted : PALETTE.positive,
        onActivate: async () => {
          if (m.busy) return;
          m.busy = true;
          m.error = '';
          draw();
          try {
            const list = await native.toggleMcpServer(srv.name, !on);
            applyServerList(list);
          } catch (err) {
            m.error = err?.message || String(err);
          } finally {
            m.busy = false;
            draw();
          }
        },
      });
      bx += textWidth(togTxt) + 1;

      listItems.push({
        id: `mcp-tst-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: tstTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.muted,
        onActivate: () => runTest(srv, srv.name),
      });
      bx += textWidth(tstTxt) + 1;

      listItems.push({
        id: `mcp-edt-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: edtTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.muted,
        onActivate: () => {
          m.view = 'form';
          m.form = makeFormFromServer(srv);
          m.error = '';
          delete testResults.__form__;
          draw();
          setTimeout(() => frame.focus('mcpf-name'), 0);
        },
      });
      bx += textWidth(edtTxt) + 1;

      listItems.push({
        id: `mcp-del-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: delTxt,
        disabled: Boolean(m.busy),
        color: PALETTE.muted,
        intent: 'danger',
        onActivate: async () => {
          if (m.busy) return;
          m.busy = true;
          m.error = '';
          draw();
          try {
            const list = await native.deleteMcpServer(srv.name);
            delete testResults[srv.name];
            applyServerList(list);
            showNotice(`мсп "${srv.name}" удалён`);
          } catch (err) {
            m.error = err?.message || String(err);
          } finally {
            m.busy = false;
            draw();
          }
        },
      });
      cy += 1;

      const tr = testResults[srv.name];
      if (tr) {
        const lines = wrapWords(tr.text, Math.max(12, contentW - 4));
        for (let i = 0; i < Math.min(2, lines.length); i++) {
          listItems.push({
            id: `mcp-res-${srv.name}-${i}`,
            type: 'text',
            x: 3,
            y: cy + i,
            width: contentW - 4,
            text: lines[i],
            color: tr.testing ? PALETTE.muted : tr.ok ? PALETTE.green : PALETTE.amber,
          });
        }
        cy += Math.min(2, lines.length);
      }

      cy += 1; // spacer between cards
    }
  }

  const enabledCount = servers.filter((s) => s.enabled !== false).length;
  const pcOnline = Boolean(state.pcMount?.deviceId);
  const subTxt = enabledCount > 0 && !pcOnline
    ? 'туннель пк подключается (подтверди пк, если просит код)…'
    : `только для этого пк (${devLabel}) · активно: ${enabledCount}/${servers.length}`;

  const modalItems = [
    {
      id: 'mcp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText(`локальные мсп · ${devLabel}`, Math.max(10, w - 10), true),
      color: PALETTE.positive,
      dividers: [3, h - 3],
    },
    modalCloseBtn('mcp-close', w),
    {
      id: 'mcp-sub',
      type: 'text',
      x: 3,
      y: 2,
      width: innerW,
      text: fitText(subTxt, innerW, true),
      color: enabledCount > 0 && !pcOnline ? PALETTE.amber : PALETTE.muted,
    },
    {
      id: 'mcp-scroll',
      type: 'scroll',
      x: 2,
      y: 4,
      width: w - 2,
      height: scrollH,
      label: 'список мсп',
      contentRows: Math.max(scrollH, cy + 1),
      items: listItems,
    },
    {
      id: 'mcp-add',
      type: 'button',
      x: 3,
      y: h - 2,
      text: addTxt,
      disabled: Boolean(m.busy),
      color: PALETTE.positive,
      onActivate: () => {
        m.view = 'form';
        m.form = makeEmptyForm();
        m.error = '';
        delete testResults.__form__;
        draw();
        setTimeout(() => frame.focus('mcpf-name'), 0);
      },
    },
    {
      id: 'mcp-paste',
      type: 'button',
      x: 4 + textWidth(addTxt),
      y: h - 2,
      text: pasteTxt,
      disabled: Boolean(m.busy),
      color: PALETTE.muted,
      onActivate: () => {
        m.view = 'import';
        m.jsonText = '';
        m.error = '';
        draw();
        setTimeout(() => frame.focus('mcpi-ta'), 0);
      },
    },
    {
      id: 'mcp-file',
      type: 'button',
      x: 5 + textWidth(addTxt) + textWidth(pasteTxt),
      y: h - 2,
      text: fileTxt,
      disabled: Boolean(m.busy),
      color: PALETTE.muted,
      label: 'открыть файл mcp.json на пк',
      onActivate: async () => {
        try {
          await native.openMcpConfigFile?.();
          showNotice('открыт mcp.json');
          if (typeof refreshLocalMcps === 'function') {
            setTimeout(() => refreshLocalMcps(), 1500);
          }
        } catch (err) {
          m.error = err?.message || String(err);
          draw();
        }
      },
    },
  ];

  if (m.error) {
    modalItems.push({
      id: 'mcp-err',
      type: 'text',
      x: 3,
      y: h - 4,
      width: innerW,
      text: fitText(m.error, innerW, true),
      color: PALETTE.amber,
    });
  }

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'локальные мсп',
    onDismiss: closeModal,
    items: modalItems,
  };
}
