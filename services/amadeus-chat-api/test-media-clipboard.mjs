import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { copyMediaToClipboard, isGifMedia, isSvgMedia, isVideoMedia } from './public/modules/media-clipboard.js';

function createMockDocument(drawn = []) {
  return {
    createElement(tag) {
      if (tag === 'canvas') {
        const canvas = {
          width: 0,
          height: 0,
          getContext(type) {
            if (type !== '2d') return null;
            return {
              drawImage(src, x, y, w, h) {
                drawn.push({ src, x, y, w, h, canvasW: canvas.width, canvasH: canvas.height });
              },
            };
          },
          toBlob(cb, mime) {
            cb(new Blob([`encoded:${canvas.width}x${canvas.height}`], { type: mime }));
          },
        };
        return canvas;
      }
      throw new Error(`unexpected tag: ${tag}`);
    },
  };
}

test('media kind detection distinguishes video, gif, and svg', () => {
  assert.equal(isVideoMedia({ kind: 'video', name: 'x' }), true);
  assert.equal(isVideoMedia({ mime: 'video/mp4', name: 'x' }), true);
  assert.equal(isVideoMedia({ name: 'clip.webm' }), true);
  assert.equal(isVideoMedia({ kind: 'image', name: 'anim.gif' }), false);

  assert.equal(isGifMedia({ kind: 'image', mime: 'image/gif', name: 'a' }), true);
  assert.equal(isGifMedia({ kind: 'image', name: 'anim.GIF' }), true);
  assert.equal(isGifMedia({ kind: 'image', url: '/app/api/media/x.gif?v=1' }), true);
  assert.equal(isGifMedia({ kind: 'image', name: 'pic.png' }), false);

  assert.equal(isSvgMedia({ kind: 'image', url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E' }), true);
  assert.equal(isSvgMedia({ kind: 'image', name: 'diagram.svg' }), true);
  assert.equal(isSvgMedia({ kind: 'image', name: 'pic.png' }), false);
});

test('copyMediaToClipboard preserves PNG bytes and invokes clipboard.write synchronously', async () => {
  const pngBlob = new Blob(['raw-png-bytes'], { type: 'image/png' });
  let writeCalledSync = false;
  const writtenItems = [];
  class MockClipboardItem {
    constructor(data) {
      this.data = data;
    }
  }
  const clipboard = {
    async write(items) {
      writeCalledSync = true;
      writtenItems.push(...items);
      for (const item of items) {
        for (const val of Object.values(item.data)) {
          await val;
        }
      }
    },
  };
  const fetchFn = async (url, init) => {
    assert.equal(url, '/app/api/media/pic.png');
    assert.equal(init?.credentials, 'include');
    return { ok: true, blob: async () => pngBlob };
  };

  const pending = copyMediaToClipboard(
    { kind: 'image', name: 'pic.png', url: '/app/api/media/pic.png' },
    { clipboard, ClipboardItemCtor: MockClipboardItem, fetchFn }
  );
  assert.equal(writeCalledSync, true, 'clipboard.write must be called before any await');
  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'image');
  assert.equal(res.mime, 'image/png');
  assert.equal(await writtenItems[0].data['image/png'], pngBlob);
});

test('copyMediaToClipboard converts JPEG to PNG via canvas and closes bitmap', async () => {
  const drawn = [];
  let closed = false;
  const written = [];
  class MockClipboardItem {
    constructor(data) {
      this.data = data;
    }
  }
  const clipboard = {
    async write(items) {
      for (const item of items) {
        written.push({ mime: Object.keys(item.data)[0], blob: await Object.values(item.data)[0] });
      }
    },
  };
  const res = await copyMediaToClipboard(
    { kind: 'image', name: 'photo.jpg', mime: 'image/jpeg', url: '/app/api/media/photo.jpg' },
    {
      clipboard,
      ClipboardItemCtor: MockClipboardItem,
      documentObj: createMockDocument(drawn),
      fetchFn: async () => ({ ok: true, blob: async () => new Blob(['jpg'], { type: 'image/jpeg' }) }),
      createImageBitmapFn: async () => ({
        width: 320,
        height: 240,
        close() {
          closed = true;
        },
      }),
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'image');
  assert.equal(closed, true);
  assert.equal(drawn[0].canvasW, 320);
  assert.equal(drawn[0].canvasH, 240);
  assert.equal(written[0].mime, 'image/png');
  assert.equal(await written[0].blob.text(), 'encoded:320x240');
});

test('copyMediaToClipboard copies GIF natively when supported and falls back to PNG frame otherwise', async () => {
  const gifBlob = new Blob(['GIF89a'], { type: 'image/gif' });
  class GifSupportedItem {
    static supports(mime) {
      return mime === 'image/gif' || mime === 'image/png';
    }
    constructor(data) {
      this.data = data;
    }
  }
  const writtenNative = [];
  const resNative = await copyMediaToClipboard(
    { kind: 'image', name: 'dance.gif', mime: 'image/gif', url: '/app/api/media/dance.gif' },
    {
      clipboard: {
        async write(items) {
          writtenNative.push({ mime: Object.keys(items[0].data)[0], blob: await Object.values(items[0].data)[0] });
        },
      },
      ClipboardItemCtor: GifSupportedItem,
      fetchFn: async () => ({ ok: true, blob: async () => gifBlob }),
    }
  );
  assert.equal(resNative.ok, true);
  assert.equal(resNative.kind, 'gif');
  assert.equal(writtenNative[0].mime, 'image/gif');

  class PngOnlyItem {
    static supports(mime) {
      return mime === 'image/png';
    }
    constructor(data) {
      this.data = data;
    }
  }
  const drawn = [];
  const writtenFallback = [];
  const resFallback = await copyMediaToClipboard(
    { kind: 'image', name: 'dance.gif', mime: 'image/gif', url: '/app/api/media/dance.gif' },
    {
      mediaEl: { tagName: 'IMG', complete: true, naturalWidth: 200, naturalHeight: 150 },
      clipboard: {
        async write(items) {
          writtenFallback.push({ mime: Object.keys(items[0].data)[0], blob: await Object.values(items[0].data)[0] });
        },
      },
      ClipboardItemCtor: PngOnlyItem,
      documentObj: createMockDocument(drawn),
    }
  );
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.kind, 'gif-frame');
  assert.equal(writtenFallback[0].mime, 'image/png');
  assert.equal(drawn[0].canvasW, 200);
  assert.equal(drawn[0].canvasH, 150);
});

test('copyMediaToClipboard captures current frame of live video element and falls back to resolved Blob when needed', async () => {
  const drawn = [];
  let calls = 0;
  let capturedBlob = null;
  class StrictBlobClipboardItem {
    constructor(data) {
      for (const val of Object.values(data)) {
        if (typeof val?.then === 'function') {
          throw new TypeError('Promise not supported in ClipboardItem');
        }
      }
      this.data = data;
    }
  }
  const clipboard = {
    async write(items) {
      calls++;
      capturedBlob = items[0].data['image/png'];
    },
  };
  const videoEl = { tagName: 'VIDEO', readyState: 4, videoWidth: 1280, videoHeight: 720 };
  const res = await copyMediaToClipboard(
    { kind: 'video', name: 'demo.mp4', url: '/app/api/media/demo.mp4' },
    {
      mediaEl: videoEl,
      clipboard,
      ClipboardItemCtor: StrictBlobClipboardItem,
      documentObj: createMockDocument(drawn),
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'video-frame');
  assert.equal(calls, 1);
  assert.equal(drawn[0].src, videoEl);
  assert.equal(await capturedBlob.text(), 'encoded:1280x720');
});

test('copyMediaToClipboard scales crisp SVG data URLs 2x and handles unsupported clipboard cleanly', async () => {
  const drawn = [];
  const written = [];
  class MockClipboardItem {
    constructor(data) {
      this.data = data;
    }
  }
  class MockImage {
    set src(val) {
      this._src = val;
      this.naturalWidth = 400;
      this.naturalHeight = 200;
      queueMicrotask(() => this.onload?.());
    }
  }
  const res = await copyMediaToClipboard(
    { kind: 'image', name: 'diagram.svg', url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E' },
    {
      clipboard: {
        async write(items) {
          written.push(await items[0].data['image/png']);
        },
      },
      ClipboardItemCtor: MockClipboardItem,
      documentObj: createMockDocument(drawn),
      ImageCtor: MockImage,
    }
  );
  assert.equal(res.ok, true);
  assert.equal(drawn[0].canvasW, 800);
  assert.equal(drawn[0].canvasH, 400);
  assert.equal(await written[0].text(), 'encoded:800x400');

  const unsupported = await copyMediaToClipboard(
    { kind: 'image', name: 'a.png', url: '/app/api/media/a.png' },
    { clipboard: null, ClipboardItemCtor: null }
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, 'unsupported');
});

test('media-preview and artifact-detail modals render copy buttons for images, gifs, and videos without overlap', async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      return next(spec.startsWith('/app/') ? new URL('./public/' + spec.slice(5), import.meta.url).href : spec, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import('./public/modules/modals.js');
  const { buildMessageItems } = await import('./public/modules/messages.js');

  const calls = [];
  const copyMediaFile = (file, opts) => calls.push({ file, opts });

  for (const cols of [40, 86]) {
    const imgFile = { kind: 'image', name: 'cat.png', url: '/app/api/media/cat.png', size: 12345 };
    const state = { cols, rows: 28, modal: { kind: 'media-preview', file: imgFile }, sessions: [] };
    const ctx = { state, copyMediaFile, downloadMediaFile() {}, draw() {} };
    const overlay = buildModalOverlay(ctx);
    const imgNode = overlay.items.find((i) => i.id === 'mp-img');
    const cp = overlay.items.find((i) => i.id === 'mp-cp');
    const dl = overlay.items.find((i) => i.id === 'mp-dl');
    const sz = overlay.items.find((i) => i.id === 'mp-sz');
    assert.equal(imgNode.height, overlay.height - 4);
    assert.equal(cp.text, '[копировать]');
    assert.equal(dl.text, '[↓ скачать]');
    assert.equal(cp.y, overlay.height - 1);
    assert.equal(dl.y, overlay.height - 1);
    assert.equal(dl.x + dl.text.length, overlay.width - 2);
    assert.ok(cp.x + cp.text.length < dl.x);
    if (sz) {
      assert.equal(sz.x, 2);
      assert.equal(sz.y, overlay.height - 1);
      assert.ok(sz.x + sz.width < cp.x);
    }
    cp.onActivate();
    assert.equal(calls.at(-1).opts.nodeId, 'mp-img');
  }

  // Video in media-preview + copying/copied states
  const vidFile = { kind: 'video', name: 'clip.mp4', url: '/app/api/media/clip.mp4', size: 55000 };
  const vidState = {
    cols: 86,
    rows: 28,
    copyingMediaKey: 'media:/app/api/media/clip.mp4',
    modal: { kind: 'media-preview', file: vidFile },
    sessions: [],
  };
  let overlay = buildModalOverlay({ state: vidState, copyMediaFile, downloadMediaFile() {}, draw() {} });
  const vNode = overlay.items.find((i) => i.id === 'mp-video');
  assert.equal(vNode.type, 'video');
  assert.equal(vNode.controls, true);
  assert.equal(vNode.preload, 'auto');
  let vCp = overlay.items.find((i) => i.id === 'mp-cp');
  assert.equal(vCp.text, '[копирование…]');
  assert.equal(vCp.disabled, true);

  vidState.copyingMediaKey = null;
  vidState.copiedCodeKey = 'media:/app/api/media/clip.mp4';
  overlay = buildModalOverlay({ state: vidState, copyMediaFile, downloadMediaFile() {}, draw() {} });
  vCp = overlay.items.find((i) => i.id === 'mp-cp');
  assert.equal(vCp.text, '[скопировано]');

  vidState.copiedCodeKey = null;
  overlay = buildModalOverlay({ state: vidState, copyMediaFile, downloadMediaFile() {}, draw() {} });
  vCp = overlay.items.find((i) => i.id === 'mp-cp');
  assert.equal(vCp.text, '[копировать кадр]');
  vCp.onActivate();
  assert.equal(calls.at(-1).opts.nodeId, 'mp-video');

  // Video + GIF in artifact-detail modal
  for (const [art, expectedText] of [
    [{ source: 'cloud', kind: 'image', name: 'anim.gif', url: '/app/api/media/anim.gif', size: 100 }, '[копировать]'],
    [{ source: 'cloud', kind: 'video', name: 'demo.mp4', url: '/app/api/media/demo.mp4', size: 200 }, '[копировать кадр]'],
  ]) {
    const adState = { cols: 90, rows: 34, modal: { kind: 'artifact-detail', artifact: art }, sessions: [] };
    const adOverlay = buildModalOverlay({ state: adState, copyMediaFile, downloadMediaFile() {}, draw() {} });
    const adMedia = adOverlay.items.find((i) => i.id === 'ad-media');
    const adCp = adOverlay.items.find((i) => i.id === 'ad-cp');
    assert.equal(adCp.text, expectedText);
    if (art.kind === 'video') {
      assert.equal(adMedia.type, 'video');
      assert.equal(adMedia.preload, 'auto');
    } else {
      assert.equal(adMedia.type, 'image');
    }
    adCp.onActivate();
    assert.equal(calls.at(-1).opts.nodeId, 'ad-media');
  }

  // Video attachment in chat message opens media-preview
  const msgState = {
    cols: 90,
    rows: 34,
    rightView: 'chat',
    activeKey: 's1',
    sessions: [{ key: 's1', title: 'test' }],
    messages: [
      {
        id: 'm1',
        role: 'assistant',
        text: 'готово',
        files: [{ kind: 'video', name: 'out.mp4', url: '/app/api/media/out.mp4', size: 1024 }],
      },
    ],
    expandedTools: new Set(),
    expandedThinking: new Set(),
    queuedTurns: [],
    pendingFiles: [],
    modal: null,
  };
  const built = buildMessageItems(
    {
      state: msgState,
      getNative: () => null,
      activeSession: () => msgState.sessions[0],
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      showNotice() {},
      draw() {},
      downloadMediaFile() {},
    },
    80,
    24
  );
  const openBtn = built.items.find((i) => i.id === 'mfv-0-0');
  const dlBtn = built.items.find((i) => i.id === 'mfd-0-0');
  assert.ok(openBtn, 'video message should render preview button');
  assert.match(openBtn.text, /▶ out\.mp4/);
  assert.equal(dlBtn.text, '[↓ скачать]');
  openBtn.onActivate();
  assert.equal(msgState.modal?.kind, 'media-preview');
  assert.equal(msgState.modal?.file?.name, 'out.mp4');
});
