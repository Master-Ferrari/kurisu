import test from 'node:test';
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PUBLIC_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'public');
const hook = module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('/app/')) {
      const target = path.join(PUBLIC_DIR, specifier.slice('/app/'.length).split('?')[0]);
      return { shortCircuit: true, url: pathToFileURL(target).href };
    }
    return nextResolve(specifier, context);
  },
});

const webLinks = await import('./public/modules/web-links.js');
const md = await import('./public/modules/markdown.js?v=3.0.12');
const { buildMessageItems } = await import('./public/modules/messages.js');
const { createSnapshotsPane } = await import('./public/modules/snapshots-pane.js');
const { createWebPane } = await import('./public/modules/web-artifacts.js');
const { PALETTE, THEMES } = await import('./public/modules/constants.js');
const { textWidth, buildInlineCaretActionSegments, buttonText } = await import('./public/framemono/index.js');
const quotes = await import('./public/modules/message-quotes.js');

test.after(() => {
  hook.deregister();
});

function makeMsgCtx(messages, overrides = {}) {
  const state = {
    activeKey: 'v3:codex:owner:links1',
    loadingHistory: false,
    loadingSessions: false,
    messages,
    queuedTurns: [],
    streamingRunId: null,
    streamingText: '',
    streamingStatus: '',
    streamingSteps: [],
    activeTools: [],
    animFrame: 0,
    me: { owner: 'owner', username: 'testuser' },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
    ...overrides.state,
  };
  return {
    state,
    draw() {},
    showNotice() {},
    getNative: () => null,
    activeSession: () => ({
      key: state.activeKey,
      source: 'codex',
      capabilities: { fork: true, rewind: true },
      workspace: { mode: 'none' },
    }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    forwardMessageToSelfChat() {},
    copyMessageRefLink() {},
    downloadMediaFile() {},
    openMarkdownArtifactModal() {},
    openMarkdownArtifactByPath() {},
    openExplorerLink() {},
    openChatRef() {},
    speechPlayer: { key: null, start() {} },
    ...overrides,
  };
}

test('inline links always render in (parentheses) without underline and add (↗) only for web links when browser opener is active', () => {
  const openedExternal = [];
  const openedInBrowser = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    runtime: { BrowserOpenURL: (u) => openedExternal.push(u) },
  };
  try {
    // 1. Without browser plugin
    const linksOut = [];
    const runs = md.parseInlineMarkdown(
      'см. [Unscriptum](https://unscriptum.example), [(Already)](https://already.example), [foo (bar)](https://fb.example), [notes.md](/repo/notes.md) и https://bare.example.',
      {},
      linksOut
    );
    const hrefRuns = runs.filter((r) => r.href);
    assert.deepEqual(
      hrefRuns.map((r) => r.text),
      ['(Unscriptum)', '(Already)', '(foo (bar))', '(notes.md)', '(bare.example)']
    );
    for (const r of hrefRuns) {
      assert.equal(r.underline, false);
      assert.ok(r.buttonGroup);
      assert.ok(!r.externalWebLink);
    }
    assert.deepEqual(
      linksOut.map((l) => l.label),
      ['Unscriptum', 'Already', 'foo (bar)', 'notes.md', 'bare.example']
    );

    // 2. With active browser plugin opener
    const off = webLinks.registerWebLinkOpener('browser', (url) => {
      openedInBrowser.push(url);
      return true;
    });
    try {
      const blocks = md.parseMessageBlocks('проверь [Unscriptum](https://unscriptum.example) и [notes.md](/repo/notes.md).');
      const rendered = md.renderMarkdownBlocksToItems(blocks, {
        idPrefix: 'm0',
        startY: 0,
        bodyX: 3,
        bodyW: 60,
        onOpenLink: (url) => {
          if (/^https?:\/\//i.test(url)) webLinks.openWebLink(url);
        },
      });
      const mainWebBtn = rendered.items.find((it) => it.type === 'button' && it.text === '(Unscriptum)');
      const extWebBtn = rendered.items.find((it) => it.type === 'button' && it.text === '(↗)');
      const fileBtn = rendered.items.find((it) => it.type === 'button' && it.text === '(notes.md)');
      assert.ok(mainWebBtn, 'inline web link button rendered');
      assert.ok(extWebBtn, 'inline external arrow button rendered');
      assert.ok(fileBtn, 'inline file link button rendered');
      assert.equal(extWebBtn.x, mainWebBtn.x + textWidth('(Unscriptum)'), '(↗) sits directly next to (Unscriptum)');
      assert.notEqual(mainWebBtn.buttonGroup, extWebBtn.buttonGroup, 'main link and arrow have distinct hover groups');

      // Only one (↗) — file link must not receive an external web arrow
      assert.equal(rendered.items.filter((it) => it.type === 'button' && it.text === '(↗)').length, 1);

      mainWebBtn.onActivate();
      assert.deepEqual(openedInBrowser, ['https://unscriptum.example/']);
      assert.deepEqual(openedExternal, []);

      extWebBtn.onActivate();
      assert.deepEqual(openedExternal, ['https://unscriptum.example/']);

      // Wrapping keeps (Unscriptum)(↗) together instead of orphaning (↗)
      const wrapRuns = md.parseInlineMarkdown('1234567890 [Unscriptum](https://unscriptum.example)', {});
      const wrapped = md.wrapRichRuns(wrapRuns, 24);
      assert.equal(wrapped.length, 2);
      const secondLineText = wrapped[1].map((r) => r.text).join('');
      assert.equal(secondLineText, '(Unscriptum)(↗)');
    } finally {
      off();
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

test('bottom tray renders attached files as composer-style cards above duplicated links sharing a single flow row', () => {
  const openedExternal = [];
  const openedInBrowser = [];
  const downloaded = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    runtime: { BrowserOpenURL: (u) => openedExternal.push(u) },
  };
  try {
    const msg = {
      entryId: 'a1',
      num: 1,
      role: 'assistant',
      kind: 'chat',
      text: 'Ссылки: [Unscriptum](https://unscriptum.example), [Docs](https://docs.example), [notes.md](/repo/notes.md).',
      files: [{ kind: 'file', name: 'archive.zip', size: 2048, url: '/app/api/media/a', downloadUrl: '/app/api/media/a?download=1' }],
      timestamp: 1000,
    };
    const ctx = makeMsgCtx([msg], {
      downloadMediaFile: (f) => downloaded.push(f.name),
    });

    // Without browser plugin
    const plain = buildMessageItems(ctx, 100, 40);
    const divider = plain.items.find((it) => it.id === 'mst-dl-0');
    assert.ok(divider, 'crossbar rendered above bottom links/files even without steps');
    const cardBox = plain.items.find((it) => it.id === 'mfa-box-0-0');
    const cardThumb = plain.items.find((it) => it.id === 'mfa-thumb-0-0');
    const cardName = plain.items.find((it) => it.id === 'mfa-name-0-0');
    const cardMeta = plain.items.find((it) => it.id === 'mfa-meta-0-0');
    const cardAct = plain.items.find((it) => it.id === 'mfa-act-0-0');
    const lk0 = plain.items.find((it) => it.id === 'mlk-0-0');
    const lk1 = plain.items.find((it) => it.id === 'mlk-0-1');
    const lk2 = plain.items.find((it) => it.id === 'mlk-0-2');
    assert.ok(cardBox && cardThumb && cardName && cardMeta && cardAct && lk0 && lk1 && lk2);
    assert.equal(cardBox.type, 'box');
    assert.equal(cardBox.y, divider.y + 1, 'file card starts right below crossbar');
    assert.equal(cardBox.height, 5);
    assert.equal(cardName.text, 'archive.zip');
    assert.equal(cardAct.text, '[↓ скачать]');
    assert.equal(plain.items.find((it) => it.id === 'mfa-dl-0-0'), undefined, 'non-previewable file avoids duplicate top-right download button');
    cardAct.onActivate();
    assert.deepEqual(downloaded, ['archive.zip']);
    assert.equal(lk0.y, cardBox.y + cardBox.height, 'links flow row starts directly beneath attachment card');
    assert.equal(lk1.y, lk0.y, 'second link shares row without forced newline');
    assert.equal(lk2.y, lk0.y, 'file link shares row without forced newline');
    assert.equal(lk0.text, '[↗ Unscriptum]');
    assert.equal(plain.items.find((it) => it.id === 'mlk-ext-0-0'), undefined);

    // With browser plugin active (must also invalidate message cache on the SAME message object!)
    const off = webLinks.registerWebLinkOpener('browser', (url) => {
      openedInBrowser.push(url);
      return true;
    });
    try {
      const withBrowser = buildMessageItems(ctx, 100, 40);
      const bCardBox = withBrowser.items.find((it) => it.id === 'mfa-box-0-0');
      const bLk0 = withBrowser.items.find((it) => it.id === 'mlk-0-0');
      const bExt0 = withBrowser.items.find((it) => it.id === 'mlk-ext-0-0');
      const bLk1 = withBrowser.items.find((it) => it.id === 'mlk-0-1');
      const bExt1 = withBrowser.items.find((it) => it.id === 'mlk-ext-0-1');
      const bFileLink = withBrowser.items.find((it) => it.id === 'mlk-0-2');
      const bFileExt = withBrowser.items.find((it) => it.id === 'mlk-ext-0-2');
      assert.ok(bCardBox);
      assert.equal(bLk0.text, '[Unscriptum]');
      assert.equal(bExt0.text, '[↗]');
      assert.equal(bExt0.x, bLk0.x + textWidth(bLk0.text));
      assert.equal(bLk0.y, bCardBox.y + bCardBox.height);
      assert.equal(bLk1.y, bLk0.y);
      assert.equal(bExt1.y, bLk0.y);
      assert.equal(bFileLink.y, bLk0.y);
      assert.equal(bFileExt, undefined, 'file link must not get (↗)');

      bLk0.onActivate();
      assert.deepEqual(openedInBrowser, ['https://unscriptum.example/']);
      assert.deepEqual(openedExternal, []);
      bExt0.onActivate();
      assert.deepEqual(openedExternal, ['https://unscriptum.example/']);
    } finally {
      off();
    }

    // After unregistering browser plugin, cache invalidates back to standard layout
    const afterOff = buildMessageItems(ctx, 100, 40);
    assert.equal(afterOff.items.find((it) => it.id === 'mlk-ext-0-0'), undefined);
    assert.equal(afterOff.items.find((it) => it.id === 'mlk-0-0')?.text, '[↗ Unscriptum]');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('message bubbles render composer-style attachment cards for image, video, text, binary and missing files with wrapping and right alignment', () => {
  const viewed = [];
  const downloaded = [];
  const files = [
    { kind: 'image', name: 'screenshot-2026-12-25.png', mime: 'image/png', size: 245760, url: '/app/api/media/img1', downloadUrl: '/app/api/media/img1?download=1' },
    { kind: 'video', name: 'demo.mp4', mime: 'video/mp4', size: 4200000, url: '/app/api/media/vid1', downloadUrl: '/app/api/media/vid1?download=1', thumbUrl: 'data:image/jpeg;base64,AAA' },
    { kind: 'video', name: 'clip.webm', mime: 'video/webm', size: 1200000, url: '/app/api/media/vid2', downloadUrl: '/app/api/media/vid2?download=1' },
    { kind: 'file', name: 'report.md', mime: 'text/markdown', size: 1536, url: '/app/api/media/md1', downloadUrl: '/app/api/media/md1?download=1' },
    { kind: 'file', name: 'deleted-photo.png', mime: 'image/png', size: 0, missing: true },
  ];

  // 1. Right-aligned user bubble with text + 5 cards (bodyW=64 fits 2 cards per row: 26 + 1 + 26 = 53 <= 64)
  const userMsg = {
    entryId: 'u-att-1',
    num: 1,
    role: 'user',
    kind: 'chat',
    text: 'держи файлы',
    files,
    timestamp: 1000,
  };
  const ctx = makeMsgCtx([userMsg], {
    openMediaViewer: (file) => viewed.push(file),
    downloadMediaFile: (file) => downloaded.push(file.name),
  });
  const built = buildMessageItems(ctx, 80, 50);
  const byId = new Map(built.items.map((it) => [it.id, it]));

  // No legacy 10-row image preview block
  assert.equal(byId.get('mfi-0-0'), undefined);

  const box0 = byId.get('mfa-box-0-0');
  const box1 = byId.get('mfa-box-0-1');
  const box2 = byId.get('mfa-box-0-2');
  const box3 = byId.get('mfa-box-0-3');
  const box4 = byId.get('mfa-box-0-4');
  assert.ok(box0 && box1 && box2 && box3 && box4);
  assert.equal(box0.width, 26);
  assert.equal(box0.height, 5);
  // 2 cards per row on bodyW=64
  assert.equal(box1.y, box0.y);
  assert.equal(box1.x, box0.x + 27);
  assert.equal(box2.y, box0.y + 5);
  assert.equal(box3.y, box2.y);
  assert.equal(box4.y, box2.y + 5);
  // Right-aligned rows flush against right rail (rightRailX = 78 -> right edge = 77)
  assert.equal(box1.x + box1.width, 77);
  assert.equal(box4.x + box4.width, 77);

  // Image card: cover image thumb + middle-truncated name + (открыть) + top-right (↓)
  const imgThumb = byId.get('mfa-thumb-0-0');
  assert.equal(imgThumb.type, 'image');
  assert.equal(imgThumb.fit, 'cover');
  assert.equal(imgThumb.src, '/app/api/media/img1');
  assert.equal(byId.get('mfa-name-0-0').text, 'scre…2-25.png');
  assert.equal(byId.get('mfa-act-0-0').text, '[открыть]');
  const imgDl = byId.get('mfa-dl-0-0');
  assert.equal(imgDl.text, '[↓]');
  assert.equal(imgDl.y, box0.y);
  byId.get('mfa-act-0-0').onActivate();
  assert.equal(viewed.at(-1)?.kind, 'image');
  assert.equal(viewed.at(-1)?.url, '/app/api/media/img1');
  imgDl.onActivate();
  assert.equal(downloaded.at(-1), 'screenshot-2026-12-25.png');

  // Video card with thumbUrl uses image poster; video without thumbUrl falls back to <video>
  const vidPoster = byId.get('mfa-thumb-0-1');
  assert.equal(vidPoster.type, 'image');
  assert.equal(vidPoster.src, 'data:image/jpeg;base64,AAA');
  vidPoster.onActivate();
  assert.equal(viewed.at(-1)?.kind, 'video');
  assert.equal(viewed.at(-1)?.url, '/app/api/media/vid1');

  const vidLive = byId.get('mfa-thumb-0-2');
  assert.equal(vidLive.type, 'video');
  assert.equal(vidLive.src, '/app/api/media/vid2');

  // Text-previewable file card gets SVG miniature + (открыть) + top-right (↓)
  const mdThumb = byId.get('mfa-thumb-0-3');
  assert.equal(mdThumb.type, 'image');
  assert.ok(mdThumb.src.startsWith('data:image/svg+xml;charset=utf-8,'));
  assert.equal(byId.get('mfa-act-0-3').text, '[открыть]');
  assert.equal(byId.get('mfa-dl-0-3').text, '[↓]');
  byId.get('mfa-act-0-3').onActivate();
  assert.equal(viewed.at(-1)?.viewerKind, 'text');

  // Missing file card uses negative border/status, no action/download buttons
  assert.equal(box4.color, PALETTE.negative);
  assert.equal(byId.get('mfa-meta-0-4').text, 'не найден');
  assert.equal(byId.get('mfa-sub-0-4').text, 'недоступен');
  assert.equal(byId.get('mfa-act-0-4'), undefined);
  assert.equal(byId.get('mfa-dl-0-4'), undefined);
  assert.equal(byId.get('mfa-thumb-0-4').onActivate, undefined);

  // 2. File-only user bubble (empty text) skips blank body row and places card flush under header
  const fileOnlyMsg = {
    entryId: 'u-att-2',
    num: 2,
    role: 'user',
    kind: 'chat',
    text: '',
    files: [files[0]],
    timestamp: 2000,
  };
  const builtOnly = buildMessageItems(makeMsgCtx([fileOnlyMsg]), 80, 30);
  const onlyHdr = builtOnly.items.find((it) => it.id === 'mh-0');
  const onlyBox = builtOnly.items.find((it) => it.id === 'mfa-box-0-0');
  assert.equal(onlyBox.y, onlyHdr.y + 1, 'file-only bubble places attachment card directly beneath header');

  // 3. Narrow mobile viewport (innerW=24) keeps card strictly inside bubble bodyW without overflow
  const builtNarrow = buildMessageItems(makeMsgCtx([fileOnlyMsg]), 24, 30);
  const narrowBox = builtNarrow.items.find((it) => it.id === 'mfa-box-0-0');
  assert.ok(narrowBox.width <= 20 && narrowBox.width >= 12);
  assert.ok(narrowBox.x >= 1);
});

test('bottom tray is separated from steps by a blank line when steps exist', () => {
  const msg = {
    entryId: 'a2',
    num: 2,
    role: 'assistant',
    kind: 'chat',
    text: 'Готово: [Site](https://site.example) и [plan.md](/repo/plan.md).',
    steps: [
      { title: 'прочитал файлы', status: 'done' },
      { title: 'собрал результат', status: 'done' },
    ],
    timestamp: 2000,
  };
  const built = buildMessageItems(makeMsgCtx([msg]), 100, 40);
  const divider = built.items.find((it) => it.id === 'mst-dl-0');
  const step0 = built.items.find((it) => it.id === 'mst-0-0-0');
  const step1 = built.items.find((it) => it.id === 'mst-0-1-0');
  const gap = built.items.find((it) => it.id === 'mtr-gap-0');
  const lk0 = built.items.find((it) => it.id === 'mlk-0-0');
  const lk1 = built.items.find((it) => it.id === 'mlk-0-1');

  assert.ok(divider && step0 && step1 && gap && lk0 && lk1);
  assert.equal(step0.y, divider.y + 1);
  assert.equal(step1.y, step0.y + 1);
  assert.equal(gap.y, step1.y + 1, 'blank rail line follows the last step');
  assert.equal(lk0.y, gap.y + 1, 'links block starts below the blank line');
  assert.equal(lk1.y, lk0.y, 'links stay on the same line');
});

test('snapshots and web-artifacts panes show (↗) next to (открыть) when custom web opener is active', async () => {
  const openedExternal = [];
  const openedInBrowser = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    runtime: { BrowserOpenURL: (u) => openedExternal.push(u) },
  };
  try {
    const off = webLinks.registerWebLinkOpener('browser', (url) => {
      openedInBrowser.push(url);
      return true;
    });
    try {
      const snapPane = createSnapshotsPane({
        api: async () => ({
          snapshots: [{ id: 's1', title: 'чат', url: 'https://amadeus.example/snapshots/s1', messageCount: 3, createdAt: 1000 }],
        }),
        draw() {},
        showNotice() {},
        getOwner: () => 'owner',
        getSessions: () => [],
        copyTextToClipboard: async () => true,
      });
      await snapPane.refresh();
      const builtSnap = snapPane.build(80, 24);
      const scrollSnap = builtSnap.find((it) => it.type === 'scroll');
      const openBtn = scrollSnap.items.find((it) => it.id === 'sn-act-open-s1');
      const extBtn = scrollSnap.items.find((it) => it.id === 'sn-act-open-s1-ext');
      assert.ok(openBtn && extBtn);
      assert.equal(extBtn.x, openBtn.x + textWidth(openBtn.text));
      openBtn.onActivate();
      extBtn.onActivate();
      assert.deepEqual(openedInBrowser, ['https://amadeus.example/snapshots/s1']);
      assert.deepEqual(openedExternal, ['https://amadeus.example/snapshots/s1']);

      const webPane = createWebPane({
        api: async () => ({
          pages: [{ id: 'p1', slug: 'demo', title: 'демо', url: 'https://amadeus.example/pages/demo', published: true, viewAccess: 'public', htmlBytes: 120 }],
        }),
        draw() {},
        showNotice() {},
        getOwner: () => 'owner',
        copyTextToClipboard: async () => true,
      });
      await webPane.refresh();
      const builtWeb = webPane.build(80, 24);
      const scrollWeb = builtWeb.find((it) => it.type === 'scroll');
      const wOpen = scrollWeb.items.find((it) => it.id === 'web-c-p1-b-open');
      const wExt = scrollWeb.items.find((it) => it.id === 'web-c-p1-b-open-ext');
      assert.ok(wOpen && wExt);
      assert.equal(wExt.x, wOpen.x + textWidth(wOpen.text));
      wOpen.onActivate();
      wExt.onActivate();
      assert.deepEqual(openedInBrowser, [
        'https://amadeus.example/snapshots/s1',
        'https://amadeus.example/pages/demo',
      ]);
      assert.deepEqual(openedExternal, [
        'https://amadeus.example/snapshots/s1',
        'https://amadeus.example/pages/demo',
      ]);
    } finally {
      off();
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

test('inline links always have distinct color from body text across all 14 themes including monochrome amoled/my-led', () => {
  const prevPalette = { ...PALETTE };
  try {
    for (const theme of THEMES) {
      Object.assign(PALETTE, theme.palette);
      const runs = md.parseInlineMarkdown('текст [Unscriptum](https://unscriptum.example) конец', { color: PALETTE.foreground });
      const linkRun = runs.find((r) => r.href);
      assert.ok(linkRun, `link run exists for theme ${theme.id}`);
      assert.notEqual(
        linkRun.color.toLowerCase(),
        PALETTE.foreground.toLowerCase(),
        `theme ${theme.id}: inline link color (${linkRun.color}) must stand out from foreground (${PALETTE.foreground})`
      );
      if (theme.id === 'amoled' || theme.id === 'my-led') {
        assert.equal(linkRun.color, PALETTE.muted, `${theme.id} falls back to PALETTE.muted when light === foreground`);
      } else if (theme.id === 'amadeus') {
        assert.equal(linkRun.color, PALETTE.light, 'amadeus uses accent PALETTE.light');
      }
    }
  } finally {
    Object.assign(PALETTE, prevPalette);
  }
});

test('parses short http://, localhost, IPv4/IPv6, www, app URIs and attachment file:/// quotes while rejecting unsafe schemes', () => {
  const openedDesktop = [];
  const prevWindow = globalThis.window;
  globalThis.window = {
    runtime: { BrowserOpenURL: (u) => openedDesktop.push(u) },
  };
  try {
    const runs = md.parseInlineMarkdown(
      'проверь http://a.b, http://localhost:3000, localhost:5173/app, 127.0.0.1:8080/api, [::1]:8000/v1, www.example.com/docs, steam://run/570, tg://resolve?domain=durov, vscode://file/c:/repo/app.js:10, mailto:hi@example.com и file:///repo/uploads/2026-12-23/image%20%285%29.png. Не трогай javascript:alert(1), data:text/html,hi, app.js и localhost без порта.',
      {}
    );
    const links = runs.filter((r) => r.href).map((r) => [r.text, r.href]);
    assert.deepEqual(links, [
      ['(a.b)', 'http://a.b'],
      ['(localhost:3000)', 'http://localhost:3000'],
      ['(localhost:5173/app)', 'http://localhost:5173/app'],
      ['(127.0.0.1:8080/api)', 'http://127.0.0.1:8080/api'],
      ['([::1]:8000/v1)', 'http://[::1]:8000/v1'],
      ['(example.com/docs)', 'https://www.example.com/docs'],
      ['(steam://run/570)', 'steam://run/570'],
      ['(tg://resolve?domain=durov)', 'tg://resolve?domain=durov'],
      ['(vscode://file/c:/repo/app.js:10)', 'vscode://file/c:/repo/app.js:10'],
      ['(mailto:hi@example.com)', 'mailto:hi@example.com'],
      ['(image (5).png)', 'file:///repo/uploads/2026-12-23/image%20%285%29.png'],
    ]);

    // External app URLs open via openExternalAppLink, while javascript:/data: are blocked
    assert.equal(webLinks.openExternalAppLink('steam://run/570'), true);
    assert.equal(webLinks.openExternalAppLink('mailto:hi@example.com'), true);
    assert.equal(webLinks.openExternalAppLink('javascript:alert(1)'), false);
    assert.equal(webLinks.openExternalAppLink('data:text/html,hi'), false);
    assert.deepEqual(openedDesktop, ['steam://run/570', 'mailto:hi@example.com']);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('clicking a quoted attachment link in a message opens the matched attachment in the media viewer', () => {
  const imgFile = {
    kind: 'image',
    name: 'image (5).png',
    mime: 'image/png',
    size: 2048000,
    url: '/app/api/media/tok_img5',
    downloadUrl: '/app/api/media/tok_img5?download=1',
  };
  const txtFile = {
    kind: 'file',
    name: 'notes.md',
    mime: 'text/markdown',
    size: 512,
    url: '/app/api/media/tok_notes',
    downloadUrl: '/app/api/media/tok_notes?download=1',
  };
  const msg = {
    entryId: 'u1',
    num: 1,
    role: 'user',
    kind: 'chat',
    text: 'сравни file:///repo/uploads/2026-12-23/image%20%285%29.png и file:///repo/uploads/2026-12-23/notes.md',
    files: [imgFile, txtFile],
    timestamp: 3000,
  };
  const ctx = makeMsgCtx([msg]);
  const built = buildMessageItems(ctx, 100, 40);

  const imgQuoteBtn = built.items.find((it) => it.type === 'button' && it.text === '(image (5).png)');
  const txtQuoteBtn = built.items.find((it) => it.type === 'button' && it.text === '(notes.md)');
  assert.ok(imgQuoteBtn, 'quoted image renders as inline button');
  assert.ok(txtQuoteBtn, 'quoted text attachment renders as inline button');

  imgQuoteBtn.onActivate();
  assert.equal(ctx.state.modal?.kind, 'media-preview');
  assert.equal(ctx.state.modal?.file?.url, '/app/api/media/tok_img5');
  assert.equal(ctx.state.modal?.file?.kind, 'image');

  txtQuoteBtn.onActivate();
  assert.equal(ctx.state.modal?.kind, 'media-preview');
  assert.equal(ctx.state.modal?.file?.url, '/app/api/media/tok_notes');
  assert.equal(ctx.state.modal?.file?.viewerKind, 'text');

  // Fallback to openCloudFileByPath when attachment is not in message.files
  const cloudOpened = [];
  const msg2 = {
    entryId: 'u2',
    num: 2,
    role: 'user',
    kind: 'chat',
    text: 'открой file:///repo/uploads/2026-12-20/old%20shot.png',
    files: [],
    timestamp: 4000,
  };
  const ctx2 = makeMsgCtx([msg2], {
    openCloudFileByPath: (p, l) => cloudOpened.push([p, l]),
  });
  const built2 = buildMessageItems(ctx2, 100, 40);
  const oldBtn = built2.items.find((it) => it.type === 'button' && it.text === '(old shot.png)');
  assert.ok(oldBtn);
  oldBtn.onActivate();
  assert.deepEqual(cloudOpened, [['/repo/uploads/2026-12-20/old shot.png', 'old shot.png']]);
});

test('message text quotes format cleanly for agent, parse as inline buttons, and highlight exact wrapped span in target message', () => {
  // 1. Building agent-friendly quote links (including brackets & newlines & self-chat)
  const ref = quotes.buildMessageQuoteRef({
    chatRef: 'amadeus://chat/1369d88dd8f54be7',
    msgNum: 4,
    text: 'выделенный\n  текст с arr[0] и «кавычками»',
  });
  assert.equal(ref, '[«выделенный текст с arr\\[0\\] и "кавычками"»](amadeus://chat/1369d88dd8f54be7/4)');
  assert.equal(quotes.parseQuoteLabel('«выделенный текст с arr\\[0\\] и "кавычками"»'), 'выделенный текст с arr[0] и "кавычками"');

  // 2. Quote button placement inside composer bottom bar
  const widePlace = quotes.resolveQuoteButtonPlacement({
    afterVoiceX: 10,
    afterMicX: 20,
    rightLimitX: 50,
    hasMic: true,
  });
  assert.equal(widePlace.text, '[tab: цитата]');
  assert.equal(widePlace.hideMic, false);
  assert.equal(widePlace.x, 50 - textWidth('[tab: цитата]'));

  const midPlace = quotes.resolveQuoteButtonPlacement({
    afterVoiceX: 10,
    afterMicX: 20,
    rightLimitX: 26,
    hasMic: true,
  });
  assert.equal(midPlace.text, '[tab: цитата]');
  assert.equal(midPlace.hideMic, true);

  const narrowPlace = quotes.resolveQuoteButtonPlacement({
    afterVoiceX: 10,
    afterMicX: 18,
    rightLimitX: 20,
    hasMic: true,
  });
  assert.equal(narrowPlace.text, '[цитата]');
  assert.equal(narrowPlace.hideMic, true);

  // 3. Inline parsing preserves quote text while plain [label](amadeus://chat/...) keeps chat title
  const runs = md.parseInlineMarkdown(
    `см. ${ref} и [«заметка»](amadeus://self/notes/2) и [тут](amadeus://chat/1369d88dd8f54be7/4)`,
    {}
  );
  const hrefRuns = runs.filter((r) => r.href);
  assert.equal(hrefRuns.length, 3);
  assert.equal(hrefRuns[0].href, 'amadeus://chat/1369d88dd8f54be7/4');
  assert.equal(hrefRuns[0].text, quotes.formatQuoteButtonText('выделенный текст с arr[0] и "кавычками"'));
  assert.ok(textWidth(hrefRuns[0].text) <= quotes.QUOTE_BUTTON_MAX_LABEL_WIDTH + 4);
  assert.equal(hrefRuns[0].linkLabel, '«выделенный текст с arr[0] и "кавычками"»');
  assert.equal(hrefRuns[1].href, 'amadeus://self/notes/2');
  assert.equal(hrefRuns[1].text, '(«заметка»)');
  assert.equal(hrefRuns[2].href, 'amadeus://chat/1369d88dd8f54be7/4');
  assert.equal(hrefRuns[2].text, '(диалог #4)');

  // 4. Clicking quote passes (url, label) to openChatRef, and highlightMsg highlights the exact wrapped zone
  const openedRefs = [];
  const longLines = Array.from({ length: 24 }, (_, k) => `строка контекста номер ${k + 1} перед цитатой`).join('\n');
  const targetMsg = {
    entryId: 'm1',
    num: 1,
    role: 'assistant',
    kind: 'chat',
    text: `${longLines}\n\nЗдесь находится длинный фрагмент который переносится на следующую строчку и должен подсветиться целиком.`,
    timestamp: 1000,
  };
  const quoteMsg = {
    entryId: 'm2',
    num: 2,
    role: 'user',
    kind: 'chat',
    text: 'поправь [«фрагмент который переносится на следующую строчку»](amadeus://chat/1369d88dd8f54be7/1)',
    timestamp: 2000,
  };
  const ctx = makeMsgCtx([targetMsg, quoteMsg], {
    openChatRef: (u, l) => openedRefs.push([u, l]),
  });
  ctx.state.highlightMsg = { num: 1, quote: 'фрагмент который переносится на следующую строчку' };
  const built = buildMessageItems(ctx, 56, 40);

  // Selection region carries message metadata for quoting
  const selReg0 = built.items.find((it) => it.id === 'msel-0');
  assert.equal(selReg0?.type, 'selectionRegion');
  assert.equal(selReg0?.msgNum, 1);
  assert.equal(selReg0?.entryId, 'm1');

  // Target message was auto-expanded and the exact wrapped phrase is highlighted with PALETTE.selectionBg
  const hlRuns = [];
  for (const it of built.items) {
    if (it.type !== 'rich' || !Array.isArray(it.runs)) continue;
    for (const r of it.runs) {
      if (r.bg === PALETTE.selectionBg) hlRuns.push({ y: it.y, text: r.text });
    }
  }
  assert.ok(hlRuns.length >= 2, 'wrapped quote span highlights across multiple lines');
  const combinedHl = hlRuns.map((r) => r.text).join(' ').replace(/\s+/g, ' ').trim();
  assert.equal(combinedHl, 'фрагмент который переносится на следующую строчку');
  const rowEntry0 = ctx.state.messageRowMap.find((r) => r.num === 1);
  assert.equal(rowEntry0.quoteRow, hlRuns[0].y, 'messageRowMap records the exact first highlighted row');

  // Clicking the inline quote button passes both URL and quote label
  const qBtn = built.items.find((it) => it.type === 'button' && it.text.includes('фрагмент который'));
  assert.ok(qBtn);
  qBtn.onActivate();
  assert.deepEqual(openedRefs, [
    ['amadeus://chat/1369d88dd8f54be7/1', '«фрагмент который переносится на следующую строчку»'],
  ]);
});

test('inline caret quote action places (tab: цитата) directly after the caret across empty, end, middle, selection and narrow widths', () => {
  const full = buttonText('[tab: цитата]', false, true);
  const short = buttonText('[цитата]', false, true);
  assert.equal(full, '(tab: цитата)');
  assert.equal(short, '(цитата)');

  // 1. Empty composer hides placeholder and starts at col 0 without leading/trailing spaces
  const empty = buildInlineCaretActionSegments({
    value: '',
    selStart: 0,
    selEnd: 0,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.deepEqual(empty, {
    caret: 0,
    before: '',
    padBefore: '',
    label: '(tab: цитата)',
    padAfter: '',
    after: '',
    hidePlaceholder: true,
    reflowText: false,
  });

  // 2. Caret at end after non-space adds a single visual space, no reflow needed
  const atEnd = buildInlineCaretActionSegments({
    value: 'проверь',
    selStart: 7,
    selEnd: 7,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(atEnd.before + atEnd.padBefore + atEnd.label + atEnd.padAfter + atEnd.after, 'проверь (tab: цитата)');
  assert.equal(atEnd.hidePlaceholder, false);
  assert.equal(atEnd.reflowText, false);

  // 3. Caret at end after existing space does not double the space
  const atEndSpace = buildInlineCaretActionSegments({
    value: 'проверь ',
    selStart: 8,
    selEnd: 8,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(atEndSpace.before + atEndSpace.padBefore + atEndSpace.label, 'проверь (tab: цитата)');
  assert.equal(atEndSpace.reflowText, false);

  // 4. Caret in the middle of text reflows the tail cleanly around the inline button
  const inMiddle = buildInlineCaretActionSegments({
    value: 'проверь этот кусок',
    selStart: 8,
    selEnd: 8,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(inMiddle.before + inMiddle.padBefore + inMiddle.label + inMiddle.padAfter + inMiddle.after, 'проверь (tab: цитата) этот кусок');
  assert.equal(inMiddle.reflowText, true);

  // 5. Caret between two non-space chars adds spacing on both sides
  const tightMiddle = buildInlineCaretActionSegments({
    value: 'приветмир',
    selStart: 6,
    selEnd: 6,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(tightMiddle.before + tightMiddle.padBefore + tightMiddle.label + tightMiddle.padAfter + tightMiddle.after, 'привет (tab: цитата) мир');
  assert.equal(tightMiddle.reflowText, true);

  // 6. Active selection in composer anchors right after selectionEnd
  const withSelection = buildInlineCaretActionSegments({
    value: 'замени это тут',
    selStart: 7,
    selEnd: 10,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(withSelection.caret, 10);
  assert.equal(withSelection.before + withSelection.padBefore + withSelection.label + withSelection.padAfter + withSelection.after, 'замени это (tab: цитата) тут');
  assert.equal(withSelection.reflowText, true);

  // 7. After newline starts flush at column 0 without leading space
  const afterNewline = buildInlineCaretActionSegments({
    value: 'строка 1\n',
    selStart: 9,
    selEnd: 9,
    text: full,
    shortText: short,
    maxWidthCells: 40,
  });
  assert.equal(afterNewline.padBefore, '');
  assert.equal(afterNewline.before + afterNewline.label, 'строка 1\n(tab: цитата)');

  // 8. Ultra-narrow composer width falls back to compact (цитата)
  const narrow = buildInlineCaretActionSegments({
    value: '',
    selStart: 0,
    selEnd: 0,
    text: full,
    shortText: short,
    maxWidthCells: 10,
  });
  assert.equal(narrow.label, '(цитата)');

  // 9. Action color stands out from foreground text across all 14 themes (including monochrome amoled/my-led)
  for (const theme of THEMES) {
    const c = quotes.resolveQuoteActionColor(theme.palette);
    assert.ok(c, `theme ${theme.id} has quote action color`);
    assert.notEqual(
      c.toLowerCase(),
      theme.palette.foreground.toLowerCase(),
      `theme ${theme.id}: inline quote color (${c}) must stand out from foreground (${theme.palette.foreground})`
    );
  }
});
