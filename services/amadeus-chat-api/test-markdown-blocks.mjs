import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FrameMono } from "./public/framemono/index.js";
import { buildMessageSelectionRegion } from "./public/framemono/selection.js";
import {
  getMarkdownBlockRenderer,
  getMarkdownBlockRenderersVersion,
  hasMarkdownBlockRenderer,
  parseMessageBlocks,
  registerMarkdownBlockRenderer,
  renderMarkdownBlocksToItems,
  unregisterMarkdownBlockRenderer,
} from "./public/modules/markdown.js?v=3.0.12";
import { parsePluginManifest } from "./public/modules/plugin-manifest.js";
import { createPluginRuntime } from "./public/modules/plugin-runtime.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SNIPPETS_PLUGIN_PATH = path.resolve(__dirname, "../../plugins/web-snippets/plugin.js");

test("parseMessageBlocks captures fence info strings and supports allowUnclosedFence only when requested", () => {
  const closed = parseMessageBlocks("текст\n```widget Гармонический осциллятор height=280\n<div>ok</div>\n```");
  assert.equal(closed.length, 2);
  assert.equal(closed[1].kind, "code");
  assert.equal(closed[1].lang, "widget");
  assert.equal(closed[1].info, "Гармонический осциллятор height=280");
  assert.equal(closed[1].content, "<div>ok</div>");
  assert.equal(closed[1].unclosed, undefined);

  // Finished message keeps unclosed fence as plain lines (backward compatible).
  const unclosedDefault = parseMessageBlocks("до\n```widget Тест\n<div>partial");
  assert.ok(unclosedDefault.every((b) => b.kind !== "code"));

  // Streaming mode parses unclosed fence as an unclosed code block so renderers can show a placeholder.
  const unclosedStreaming = parseMessageBlocks("до\n```widget Тест\n<div>partial", { allowUnclosedFence: true });
  assert.equal(unclosedStreaming.length, 2);
  assert.equal(unclosedStreaming[1].kind, "code");
  assert.equal(unclosedStreaming[1].lang, "widget");
  assert.equal(unclosedStreaming[1].info, "Тест");
  assert.equal(unclosedStreaming[1].unclosed, true);
});

test("registerMarkdownBlockRenderer dispatches custom fenced blocks, increments version, and falls back safely", () => {
  const v0 = getMarkdownBlockRenderersVersion();
  const off = registerMarkdownBlockRenderer({
    id: "test:custom-widget",
    langs: ["TestWidget"],
    render(ctx) {
      if (ctx.content.includes("THROW")) throw new Error("boom");
      if (ctx.content.includes("FALLBACK")) return null;
      return {
        items: [
          {
            id: `${ctx.idPrefix}-tw-${ctx.blockIndex}`,
            type: "iframe",
            x: ctx.bodyX,
            y: ctx.y,
            width: ctx.bodyW - 1,
            height: 8,
            srcdoc: `<p>${ctx.content}</p>`,
            sandbox: "allow-scripts",
          },
        ],
        endY: ctx.y + 8,
      };
    },
  });

  try {
    assert.equal(getMarkdownBlockRenderersVersion(), v0 + 1);
    assert.equal(hasMarkdownBlockRenderer("testwidget"), true);
    assert.ok(getMarkdownBlockRenderer("TESTWIDGET"));

    const blocks = parseMessageBlocks("```testwidget\nhello\n```");
    const rendered = renderMarkdownBlocksToItems(blocks, { idPrefix: "m0", startY: 2, bodyX: 3, bodyW: 50 });
    const iframe = rendered.items.find((it) => it.type === "iframe");
    assert.ok(iframe, "custom renderer should emit iframe item");
    assert.equal(iframe.srcdoc, "<p>hello</p>");
    assert.equal(iframe.sandbox, "allow-scripts");
    assert.equal(rendered.endY, 10);

    // Returning null falls back to standard code block.
    const fbBlocks = parseMessageBlocks("```testwidget\nFALLBACK\n```");
    const fbRendered = renderMarkdownBlocksToItems(fbBlocks, { idPrefix: "m1", startY: 0, bodyX: 3, bodyW: 50 });
    assert.ok(fbRendered.items.some((it) => it.id === "m1-ch-0"));
    assert.equal(fbRendered.items.some((it) => it.type === "iframe"), false);

    // Throwing falls back cleanly without crashing renderMarkdownBlocksToItems.
    const origErr = console.error;
    console.error = () => {};
    try {
      const errBlocks = parseMessageBlocks("```testwidget\nTHROW\n```");
      const errRendered = renderMarkdownBlocksToItems(errBlocks, { idPrefix: "m2", startY: 0, bodyX: 3, bodyW: 50 });
      assert.ok(errRendered.items.some((it) => it.id === "m2-ch-0"));
    } finally {
      console.error = origErr;
    }
  } finally {
    off();
  }

  assert.equal(hasMarkdownBlockRenderer("testwidget"), false);
  assert.equal(getMarkdownBlockRenderersVersion(), v0 + 2);
  assert.equal(unregisterMarkdownBlockRenderer("nonexistent"), false);
});

test("buildMessageSelectionRegion excludes iframe, frameChrome, and innerRail items", () => {
  const items = [
    { id: "m0-hdr", type: "text", x: 3, y: 1, width: 30, text: "обычный текст" },
    { id: "m0-wsnp-0-hd", type: "text", frameChrome: true, x: 3, y: 2, width: 30, text: "╭─ виджет ───" },
    { id: "m0-wsnp-0-il-0", type: "text", innerRail: true, x: 3, y: 3, width: 2, text: "│ " },
    { id: "m0-wsnp-0-if", type: "iframe", x: 5, y: 3, width: 28, height: 6, srcdoc: "<div>hi</div>" },
    { id: "m0-wsnp-0-bt", type: "text", frameChrome: true, x: 3, y: 9, width: 30, text: "╰────────────" },
    { id: "m0-after", type: "text", x: 3, y: 10, width: 30, text: "после виджета" },
  ];
  const region = buildMessageSelectionRegion({
    id: "sel-0",
    items,
    firstBodyItem: 0,
    headerY: 0,
    bodyStartY: 1,
    footerY: 11,
    footerEndY: 12,
  });
  assert.deepEqual(
    region.rows.map((r) => r.y),
    [1, 10]
  );
  assert.deepEqual(region.frameRows, [2, 9]);
});

test("FrameMono reconcile sets sandbox before srcdoc, avoids redundant reloads, and supports reloadKey", () => {
  const ops = [];
  const makeFakeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    let _srcdoc = "";
    return {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      title: "",
      referrerPolicy: "",
      inert: false,
      setAttribute(k, v) {
        attrs.set(k, String(v));
        ops.push(`attr:${k}=${v}`);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
        ops.push(`rm:${k}`);
      },
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      remove() {},
      get srcdoc() {
        return _srcdoc;
      },
      set srcdoc(v) {
        _srcdoc = String(v);
        ops.push(`srcdoc:${_srcdoc}`);
      },
    };
  };

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeFakeEl(tag),
  };
  try {
    const fm = Object.create(FrameMono.prototype);
    fm.nodes = new Map();
    fm.layer = { append() {} };
    fm.cellWidth = 8;
    fm.cellHeight = 18;
    fm.columns = 80;
    fm.rows = 40;
    fm.palette = { background: "#130e20" };
    fm.actionOffset = () => 0;
    fm.actionWidth = () => 1;

    const item = {
      id: "if-1",
      type: "iframe",
      x: 5,
      y: 3,
      width: 40,
      height: 12,
      srcdoc: "<!doctype html><p>v1</p>",
      sandbox: "allow-scripts",
      referrerPolicy: "no-referrer",
      reloadKey: 0,
      label: "виджет",
    };

    fm.reconcile(item);
    const sandboxIdx = ops.indexOf("attr:sandbox=allow-scripts");
    const srcdocIdx = ops.indexOf("srcdoc:<!doctype html><p>v1</p>");
    assert.ok(sandboxIdx >= 0 && srcdocIdx > sandboxIdx, "sandbox must be set before srcdoc");

    // Re-rendering with identical srcdoc and reloadKey must NOT reassign srcdoc (preserves iframe state).
    const countAfterFirst = ops.filter((o) => o.startsWith("srcdoc:")).length;
    fm.reconcile({ ...item });
    assert.equal(ops.filter((o) => o.startsWith("srcdoc:")).length, countAfterFirst);

    // Bumping reloadKey forces a fresh srcdoc assignment.
    fm.reconcile({ ...item, reloadKey: 1 });
    assert.equal(ops.filter((o) => o.startsWith("srcdoc:")).length, countAfterFirst + 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("web-snippets plugin manifest, document hardening, and runtime lifecycle work end-to-end", async (t) => {
  const code = fs.readFileSync(WEB_SNIPPETS_PLUGIN_PATH, "utf8");
  const manifest = parsePluginManifest(code, { id: "web-snippets" });
  assert.deepEqual(manifest.errors, [], `manifest errors: ${manifest.errors.join("; ")}`);
  assert.equal(manifest.isolated, false);
  assert.ok(manifest.permissions.includes("ui"));
  assert.ok(manifest.permissions.includes("mcp"));
  assert.ok(manifest.icon.startsWith("data:image/webp;base64,"), "plugin must include WebP icon");

  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const pluginMod = await import(`${WEB_SNIPPETS_PLUGIN_PATH}?test=${Date.now()}`);
  assert.deepEqual(pluginMod.parseSnippetInfo("Синусоида height=320"), {
    title: "Синусоида",
    explicitHeightPx: 320,
  });
  assert.deepEqual(pluginMod.parseSnippetInfo("h=9999 слишком высокий"), {
    title: "слишком высокий",
    explicitHeightPx: 720,
  });

  const metricsDefault = pluginMod.computeFrameMetrics({ cellWidth: 9, cellHeight: 18, fontSize: 14, boxGap: 0 });
  assert.equal(metricsDefault.borderWidth, 1);
  assert.equal(metricsDefault.radius, 4.5);
  const metricsLarge = pluginMod.computeFrameMetrics({ cellWidth: 14, cellHeight: 26, fontSize: 22, boxGap: 2 });
  assert.equal(metricsLarge.borderWidth, 2);
  assert.ok(metricsLarge.radius > 4 && metricsLarge.radius < 7);

  const doc = pluginMod.buildSnippetDocument(
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><base href="https://evil.example"><link rel="stylesheet" href="https://evil.example/a.css"><style>.x{color:var(--accent)}</style></head><body><iframe src="https://evil.example"></iframe><canvas id="c"></canvas></body></html>',
    {
      token: "tok123",
      palette: { background: "#130e20", foreground: "#e8e0f5", light: "#7ee6ff" },
      frame: { cellWidth: 9, cellHeight: 18, fontSize: 14, boxGap: 0 },
      initialState: { note: "</script><script>alert(1)</script>" },
    }
  );
  assert.ok(doc.includes('http-equiv="Content-Security-Policy"'), "must inject strict CSP");
  assert.ok(doc.includes("default-src 'none'"), "CSP must block network");
  assert.ok(doc.includes("media-src data: blob:"), "CSP must allow offline local data:/blob: audio/video");
  const bootstrapMatch = doc.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(bootstrapMatch, "must include bootstrap script");
  assert.doesNotThrow(() => new Function(bootstrapMatch[1]), "bootstrap script inside srcdoc must be valid JS");
  assert.ok(bootstrapMatch[1].includes("sanitizeAndroidFileInput"), "must include legacy Android WebView file input accept fix");

  // Exercise the Android WebView < 2.3.1 file-input accept sanitizer against old vs fixed AmadeusAndroid UAs.
  const runBootstrap = (ua) => {
    const FakeInput = function () {};
    FakeInput.prototype.click = function () {
      this._clicked = true;
    };
    const listeners = {};
    const fakeWin = {
      parent: null,
      addEventListener() {},
    };
    const fakeDoc = {
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      getElementById() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    const fn = new Function("window", "document", "navigator", "HTMLInputElement", "requestAnimationFrame", bootstrapMatch[1]);
    fn(fakeWin, fakeDoc, { userAgent: ua }, FakeInput, () => {});
    const mkInput = (accept) => {
      const attrs = new Map(accept ? [["accept", accept]] : []);
      const el = Object.create(FakeInput.prototype);
      el.tagName = "INPUT";
      el.type = "file";
      el.getAttribute = (k) => (attrs.has(k) ? attrs.get(k) : null);
      el.removeAttribute = (k) => attrs.delete(k);
      return el;
    };
    return { mkInput };
  };
  {
    const { mkInput } = runBootstrap("Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 AmadeusAndroid/2.2.0");
    const customExt = mkInput(".fimme");
    customExt.click();
    assert.equal(customExt.getAttribute("accept"), null, "old AmadeusAndroid must strip non-MIME accept=.fimme");
    assert.equal(customExt._clicked, true);
    const validMime = mkInput("image/*,video/mp4");
    validMime.click();
    assert.equal(validMime.getAttribute("accept"), "image/*,video/mp4", "valid MIME types stay intact");
  }
  {
    const { mkInput } = runBootstrap("Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 AmadeusAndroid/2.3.1");
    const customExt = mkInput(".fimme");
    customExt.click();
    assert.equal(customExt.getAttribute("accept"), ".fimme", "AmadeusAndroid 2.3.1+ relies on native MainActivity fix");
  }
  assert.equal(doc.includes("evil.example"), false, "must strip meta/base/link/iframe tags");
  assert.equal(doc.includes("</script><script>alert(1)"), false, "must escape </script> in initialState JSON");
  assert.ok(doc.includes("--accent: #7ee6ff;"), "must inject Amadeus theme palette variables");
  assert.ok(doc.includes("--border-width: 1px;"), "must inject exact FrameMono border width");
  assert.ok(doc.includes("--radius: 4.5px;"), "must inject exact FrameMono corner radius");
  assert.ok(doc.includes("--border: var(--border-width) solid var(--line);"), "must inject shorthand --border");
  assert.ok(doc.includes('<canvas id="c"></canvas>'), "must preserve widget body markup");

  // Exercise plugin registration via createPluginRuntime + messages.js cache invalidation.
  const { buildMessageItems } = await import("./public/modules/messages.js");
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  let drawCount = 0;
  let mcpRegistered = null;
  const runtime = createPluginRuntime({
    getOwner: () => "12345",
    getClientId: () => "test-client",
    getClientEnv: () => ({ platform: "web", desktopVersion: "" }),
    api: async () => ({ ok: true }),
    draw: () => {
      drawCount++;
    },
    showNotice: () => {},
    getHostContext: () => ({
      state: { cols: 100, rows: 36, modal: null },
      frame: { cellHeight: 18 },
      PALETTE: {
        background: "#130e20",
        foreground: "#e8e0f5",
        muted: "#a598bd",
        dim: "#6c5f85",
        line: "#3a2e54",
        light: "#7ee6ff",
        green: "#6ee7a8",
        amber: "#f5c06f",
        negative: "#ff6b98",
        codeInk: "#d7f3ff",
        userAccent: "#f5c06f",
      },
      draw: () => {
        drawCount++;
      },
      showNotice: () => {},
      mcp: {
        register: async (spec) => {
          mcpRegistered = spec;
          return async () => {};
        },
      },
    }),
  });

  t.after(() => {
    runtime.stopAll();
    globalThis.localStorage = prevStorage;
  });

  const msg = {
    role: "assistant",
    entryId: "e-widget-1",
    timestamp: Date.now(),
    text: "Посмотри график:\n\n```widget Осциллятор height=220\n<div id=\"app\">ok</div>\n```",
  };
  const msgCtx = {
    state: {
      activeKey: "v3:codex:test",
      messages: [msg],
      queuedTurns: [],
      me: { owner: "12345", username: "okabe" },
      messageBodyExpansion: new Map(),
      chatSearch: { query: "" },
    },
    activeSession: () => ({ key: "v3:codex:test", source: "codex" }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    getNative: () => null,
    draw: () => {},
    showNotice: () => {},
    copyCode: () => {},
  };

  // Before plugin: renders as standard code block (cached in wholeMessageCache).
  const before = buildMessageItems(msgCtx, 80, 30);
  assert.equal(before.items.some((it) => it.type === "iframe"), false);
  assert.ok(before.items.some((it) => String(it.id).startsWith("m0-ch-")));

  // Mount the real web-snippets plugin through createPluginRuntime.applyBundleLocally.
  const applied = await runtime.applyBundleLocally(
    {
      id: "web-snippets",
      name: "веб-сниппеты",
      description: "интерактивные виджеты в чате",
      code,
      sha256: "test-web-snippets",
    },
    { enabled: true, notify: false, interactive: false }
  );
  assert.equal(applied, true, "web-snippets plugin should mount cleanly via createPluginRuntime");

  assert.equal(hasMarkdownBlockRenderer("widget"), true);
  assert.equal(hasMarkdownBlockRenderer("snippet"), true);
  assert.equal(hasMarkdownBlockRenderer("amadeus-snippet"), true);
  assert.equal(hasMarkdownBlockRenderer("html-snippet"), true);

  // After plugin: wholeMessageCache must invalidate and emit a sandboxed iframe!
  const after = buildMessageItems(msgCtx, 80, 30);
  const iframeItem = after.items.find((it) => it.type === "iframe");
  assert.ok(iframeItem, "expected sandboxed iframe item for ```widget block");
  assert.equal(iframeItem.sandbox, "allow-scripts");
  assert.equal(iframeItem.referrerPolicy, "no-referrer");
  assert.ok(iframeItem.srcdoc.includes('<div id="app">ok</div>'));
  assert.ok(iframeItem.srcdoc.includes("default-src 'none'"));
  const wsnpHead = after.items.find((it) => String(it.id).endsWith("-hd"));
  const wsnpTail = after.items.find((it) => String(it.id).endsWith("-tl"));
  const wsnpBot = after.items.find((it) => String(it.id).endsWith("-bt"));
  assert.equal(wsnpHead?.text, "╭─ виджет · осциллятор ────");
  assert.ok(wsnpTail && wsnpTail.text.length >= 1 && wsnpTail.text.length <= 3 && /^─+$/.test(wsnpTail.text));
  assert.equal(wsnpTail?.frameChrome, true);
  assert.equal(wsnpBot?.text, "╰─────────────────");
  const afterWide = buildMessageItems(msgCtx, 110, 30);
  const wsnpTailWide = afterWide.items.find((it) => String(it.id).endsWith("-tl"));
  assert.equal(wsnpTailWide?.text, "───");
  assert.equal(wsnpTailWide?.frameChrome, true);
  assert.equal(wsnpBot?.width, 18);

  // Expanding opens a FrameMono modal overlay via onDraw and hides the inline iframe.
  const expandBtn = after.items.find((it) => String(it.id).endsWith("-exp"));
  assert.ok(expandBtn, "expected expand button on widget header");
  expandBtn.onActivate();
  const frameItems = [];
  runtime.runDrawHooks(frameItems, { screen: "main", cols: 100, rows: 36 });
  const modal = frameItems.find((it) => it.id === "wsnp-modal" && it.type === "overlay");
  assert.ok(modal, "expected fullscreen overlay modal when expanded");
  assert.ok(modal.items.some((it) => it.id === "wsnp-m-frame" && it.type === "iframe" && it.sandbox === "allow-scripts"));
  const whileExpanded = buildMessageItems(msgCtx, 80, 30);
  assert.equal(whileExpanded.items.find((it) => it.type === "iframe")?.hidden, true);
  modal.onDismiss();

  // Streaming unclosed fence shows placeholder instead of iframe.
  const streamBuilt = buildMessageItems(
    {
      ...msgCtx,
      state: {
        ...msgCtx.state,
        messages: [],
        streamingRunId: "r1",
        streamingText: "Делаю виджет:\n\n```widget Тест\n<div>пока не закрыт",
        activeTools: [],
        streamingSteps: [],
        animFrame: 0,
      },
    },
    80,
    30
  );
  assert.equal(streamBuilt.items.some((it) => it.type === "iframe"), false);
  assert.ok(
    streamBuilt.items.some((it) => it.type === "rich" && it.runs?.some((r) => String(r.text).includes("сборка интерактивного сниппета")))
  );

  // Toggle to code view and back.
  const toggleBtn = after.items.find((it) => String(it.id).endsWith("-tog"));
  assert.ok(toggleBtn);
  toggleBtn.onActivate();
  const codeView = buildMessageItems(msgCtx, 80, 30);
  assert.equal(codeView.items.some((it) => it.type === "iframe"), false);
  assert.ok(codeView.items.some((it) => String(it.id).includes("-cc-")));
  const backBtn = codeView.items.find((it) => String(it.id).endsWith("-tog"));
  backBtn.onActivate();
  const widgetAgain = buildMessageItems(msgCtx, 80, 30);
  assert.ok(widgetAgain.items.some((it) => it.type === "iframe"));

  // Cleanup via runtime.stopAll() unregisters markdown block renderer and restores code rendering.
  runtime.stopAll();
  assert.equal(hasMarkdownBlockRenderer("widget"), false);
  const afterUnload = buildMessageItems(msgCtx, 80, 30);
  assert.equal(afterUnload.items.some((it) => it.type === "iframe"), false);
  assert.ok(afterUnload.items.some((it) => String(it.id).startsWith("m0-ch-")));
});

test("non-message dialog bubbles use compact 18-char top and bottom frames while preserving full body width", async (t) => {
  const { SHORT_BUBBLE_FRAME_W } = await import("./public/modules/markdown.js?v=3.0.12");
  assert.equal(SHORT_BUBBLE_FRAME_W, 18);

  const md = [
    "```js",
    "const veryLongLine = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';",
    "```",
    "",
    "```mermaid",
    "graph TD; A-->B;",
    "```",
    "",
    "$$a^2 + b^2 = c^2$$",
    "",
    "````carousel",
    "Слайд 1",
    "<!-- slide -->",
    "Слайд 2",
    "````",
    "",
    "> [!NOTE]",
    "> Заметка с достаточно длинным текстом внутри",
  ].join("\n");

  const blocks = parseMessageBlocks(md);
  const rendered = renderMarkdownBlocksToItems(blocks, { idPrefix: "s0", startY: 0, bodyX: 3, bodyW: 90 });
  const byId = (re) => rendered.items.find((it) => re.test(String(it.id)));

  // Code block: compact top bar (+3 extra dashes before copy button, 3-char tail after) + 18-char bottom bar, while body stays full width
  const codeHead = byId(/^s0-ch-/);
  const codeCopy = byId(/^s0-cp-/);
  const codeTail = byId(/^s0-ct-/);
  const codeBot = byId(/^s0-cb-/);
  assert.equal(codeHead.text, "╭─ js ────");
  assert.equal(codeCopy.x, codeHead.x + codeHead.width);
  assert.equal(codeTail.text, "───");
  assert.equal(codeTail.x, codeCopy.x + codeCopy.text.length);
  assert.equal(codeTail.frameChrome, true);
  assert.equal(codeBot.text, "╰─────────────────");
  assert.equal(codeBot.text.length, 18);
  assert.equal(codeBot.width, 18);

  // Mermaid block
  const mmdHead = byId(/^s0-mh-/);
  const mmdTail = byId(/^s0-mt-/);
  const mmdBot = byId(/^s0-mb-/);
  assert.equal(mmdHead.text, "╭─ mermaid ────");
  assert.equal(mmdTail.text, "───");
  assert.equal(mmdTail.frameChrome, true);
  assert.equal(mmdBot.text, "╰─────────────────");
  assert.equal(mmdBot.width, 18);

  // LaTeX block
  const mathHead = byId(/^s0-txh-/);
  const mathTail = byId(/^s0-txt-/);
  const mathBot = byId(/^s0-txb-/);
  assert.equal(mathHead.text, "╭─ latex ────");
  assert.equal(mathTail.text, "───");
  assert.equal(mathTail.frameChrome, true);
  assert.equal(mathBot.text, "╰─────────────────");
  assert.equal(mathBot.width, 18);

  // Carousel block
  const carHead = byId(/^s0-carh-/);
  const carTail = byId(/^s0-cart-/);
  const carBot = byId(/^s0-carb-/);
  assert.ok(carHead.text.endsWith("────") && !carHead.text.endsWith("─────"), `unexpected carousel header fill: ${carHead.text}`);
  assert.equal(carTail.text, "───");
  assert.equal(carTail.frameChrome, true);
  assert.equal(carBot.text, "╰─────────────────");
  assert.equal(carBot.width, 18);

  // Alert block: exact 18-char top and bottom
  const alHead = byId(/^s0-al-h-/);
  const alRule = byId(/^s0-al-hr-/);
  const alBot = byId(/^s0-al-b-/);
  assert.equal(alHead.width + alRule.width, 18);
  assert.equal(alBot.runs[0].text, "╰─────────────────");
  assert.equal(alBot.width, 18);

  // Wait pseudo-message and interaction answer pseudo-message in messages.js
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { buildMessageItems } = await import("./public/modules/messages.js");
  const built = buildMessageItems(
    {
      state: {
        activeKey: "v3:codex:wait-frame-test",
        messages: [
          {
            role: "user",
            kind: "question_answer",
            entryId: "qa-1",
            timestamp: Date.now(),
            text: "ответ пользователя",
          },
        ],
        queuedTurns: [],
        pendingWaits: [
          {
            id: "w-1",
            kind: "chat",
            targets: [
              {
                title: "очень длинное название дочернего диалога субагента для проверки ширины",
                ref: "amadeus://chat/v3:codex:child",
                done: false,
                liveStatus: "читает файлы и проверяет тесты",
              },
            ],
          },
        ],
        me: { owner: "1", username: "okabe" },
        messageBodyExpansion: new Map(),
        chatSearch: { query: "" },
        animFrame: 0,
      },
      activeSession: () => ({ key: "v3:codex:wait-frame-test", source: "codex" }),
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      getNative: () => null,
      draw: () => {},
      showNotice: () => {},
      copyCode: () => {},
    },
    100,
    30
  );

  const qaTop = built.items.find((it) => it.id === "mh-0");
  assert.ok(qaTop.text.startsWith("╭─") && qaTop.text.endsWith("─╮") && qaTop.text.includes(" вопрос "));
  assert.equal(qaTop.width, 22);
  assert.equal(qaTop.x, Math.floor((100 - 22) / 2));

  const waitTop = built.items.find((it) => it.id === "wait-1-top");
  const waitBot = built.items.find((it) => it.id === "wait-1-bot");
  assert.ok(waitTop.text.startsWith("╭─") && waitTop.text.endsWith("─╮") && waitTop.text.includes(" ожидание "));
  assert.equal(waitBot.text, "╰" + "─".repeat(waitBot.width - 2) + "╯");
  assert.equal(waitTop.width, waitBot.width);
  assert.ok(waitTop.width <= 51, `wait card must stay narrower than regular bubble (got ${waitTop.width})`);
  assert.equal(waitTop.x, Math.floor((100 - waitTop.width) / 2));
  assert.equal(waitBot.x, waitTop.x);
});

