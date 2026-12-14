import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_ATTACH_ROWS,
  buildComposerAttachmentItems,
  buildFileThumbnailSvg,
  extractFileExtension,
  extractTextSnippet,
  formatAttachmentSubtitle,
  inferAttachmentKind,
  isTextPreviewable,
} from './public/modules/composer-attachments.js';

test('infers attachment kind from MIME and file extension', () => {
  assert.equal(inferAttachmentKind('photo.png', 'image/png'), 'image');
  assert.equal(inferAttachmentKind('clip.mov', ''), 'video');
  assert.equal(inferAttachmentKind('track.flac', ''), 'audio');
  assert.equal(inferAttachmentKind('notes.md', ''), 'file');
  assert.equal(extractFileExtension('archive.tar.gz'), 'gz');
  assert.equal(extractFileExtension('README'), '');
});

test('detects text-previewable files and extracts cleaned snippets', async () => {
  assert.equal(isTextPreviewable('app.js', ''), true);
  assert.equal(isTextPreviewable('data.json', 'application/json'), true);
  assert.equal(isTextPreviewable('archive.zip', 'application/zip'), false);

  const fakeFile = {
    slice() {
      return {
        async text() {
          return '\n\tconst x = 1;\r\n  // hello world\n\nconst longLine = "abcdefghijklmnopqrstuvwxyz";\n';
        },
      };
    },
  };
  const snippet = await extractTextSnippet(fakeFile, { maxLines: 3, maxLineChars: 20 });
  assert.deepEqual(snippet, ['  const x = 1;', '  // hello world', 'const longLine = "ab']);

  const binaryFile = {
    slice() {
      return {
        async text() {
          return 'PNG\u0000\u0001\u0002';
        },
      };
    },
  };
  assert.deepEqual(await extractTextSnippet(binaryFile), []);
});

test('renders rounded card with real thumbnails, filename, separate remove button, and horizontal scroll overflow', () => {
  const removed = [];
  const previewed = [];
  const attachments = [
    {
      id: 'att_img',
      name: 'screenshot-2026.png',
      kind: 'image',
      mime: 'image/png',
      size: 245760,
      previewUrl: 'blob:img-1',
      status: 'ready',
    },
    {
      id: 'att_vid',
      name: 'demo.mp4',
      kind: 'video',
      mime: 'video/mp4',
      size: 4200000,
      previewUrl: 'blob:vid-1',
      thumbUrl: 'data:image/jpeg;base64,AAA',
      status: 'ready',
    },
    {
      id: 'att_vid_raw',
      name: 'clip.webm',
      kind: 'video',
      mime: 'video/webm',
      size: 1200000,
      url: '/app/api/media/clip.webm',
      status: 'ready',
    },
    {
      id: 'att_txt',
      name: 'server.mjs',
      kind: 'file',
      mime: 'text/javascript',
      size: 4096,
      textSnippet: ['import http from "node:http";', 'console.log("hi");'],
      status: 'uploading',
      progress: 50,
    },
  ];

  const strip = buildComposerAttachmentItems({
    attachments,
    x: 20,
    y: 12,
    width: 60,
    palette: {
      background: '#130e20',
      cardBg: '#1b142c',
      foreground: '#e9dce8',
      line: '#412c56',
      muted: '#9b83ad',
      dim: '#6e5882',
      light: '#ffb4d1',
      amber: '#ffd18c',
      negative: '#ff7096',
    },
    formatBytes: (n) => `${Math.round(n / 1024)} KB`,
    onRemove: (att) => removed.push(att.id),
    onPreview: (att, src) => previewed.push([att.id, src]),
  });

  assert.equal(strip.type, 'scroll');
  assert.equal(strip.axis, 'x');
  assert.equal(strip.height, COMPOSER_ATTACH_ROWS);
  assert.equal(strip.width, 60);
  // 4 cards * (26 + 1) + 1 = 109 > 60 -> triggers horizontal scrollbar in divider
  assert.ok(strip.contentCols > strip.width);

  const byId = new Map(strip.items.map((it) => [it.id, it]));

  // Each attachment has its own rounded box (sharp is falsy)
  for (const att of attachments) {
    const box = byId.get(`patt-box-${att.id}`);
    assert.equal(box.type, 'box');
    assert.equal(box.height, COMPOSER_ATTACH_ROWS - 1);
    assert.ok(!box.sharp);

    const nameItem = byId.get(`patt-name-${att.id}`);
    assert.equal(nameItem.type, 'text');
    assert.equal(nameItem.text, att.name);

    const rmBtn = byId.get(`patt-rm-${att.id}`);
    assert.equal(rmBtn.type, 'button');
    assert.equal(rmBtn.text, '[×]');
    assert.equal(rmBtn.y, 0);
  }

  // Real image thumbnail
  const imgThumb = byId.get('patt-thumb-att_img');
  assert.equal(imgThumb.type, 'image');
  assert.equal(imgThumb.src, 'blob:img-1');
  imgThumb.onActivate();
  assert.deepEqual(previewed[0], ['att_img', 'blob:img-1']);

  // Extracted video frame thumbnail opens original video preview
  const vidThumb = byId.get('patt-thumb-att_vid');
  assert.equal(vidThumb.type, 'image');
  assert.equal(vidThumb.src, 'data:image/jpeg;base64,AAA');
  vidThumb.onActivate();
  assert.deepEqual(previewed[1], ['att_vid', 'blob:vid-1']);

  // Video without extracted poster falls back to live <video> thumbnail
  const rawVidThumb = byId.get('patt-thumb-att_vid_raw');
  assert.equal(rawVidThumb.type, 'video');
  assert.equal(rawVidThumb.src, '/app/api/media/clip.webm');

  // Text/code file renders miniature SVG containing actual code snippet
  const txtThumb = byId.get('patt-thumb-att_txt');
  assert.equal(txtThumb.type, 'image');
  assert.ok(txtThumb.src.startsWith('data:image/svg+xml;charset=utf-8,'));
  const decodedSvg = decodeURIComponent(txtThumb.src.slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.ok(decodedSvg.includes('import http from'));
  assert.ok(decodedSvg.includes('MJS'));

  // Uploading item displays progress percentage and rich progress bar
  assert.equal(byId.get('patt-meta-att_txt').text, 'загрузка 50%');
  assert.equal(byId.get('patt-sub-att_txt').type, 'rich');

  // Separate remove button triggers onRemove only for that attachment
  byId.get('patt-rm-att_vid').onActivate();
  assert.deepEqual(removed, ['att_vid']);
});

test('does not overflow horizontally when cards fit within viewport width', () => {
  const strip = buildComposerAttachmentItems({
    attachments: [{ id: 'a1', name: 'doc.pdf', kind: 'file', size: 1024, status: 'ready' }],
    x: 1,
    y: 1,
    width: 60,
    palette: {},
  });
  assert.equal(strip.contentCols, 60);
  assert.equal(formatAttachmentSubtitle({ name: 'doc.pdf', kind: 'file' }), 'pdf');
  const svg = decodeURIComponent(buildFileThumbnailSvg({ name: 'doc.pdf', kind: 'file' }, {}).split(',')[1]);
  assert.ok(svg.includes('PDF'));
});
