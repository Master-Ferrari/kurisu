import test from "node:test";
import assert from "node:assert/strict";
import {
  bytesToBase64,
  createDownloadNoticeHandler,
  downloadFileSmart,
  formatDownloadProgressNotice,
  getDownloadNoticeKey,
  saveBlobNative,
} from "./public/modules/native-download.js";
import { parseShowNoticeArgs, recordNotice } from "./public/modules/notices-modal.js";

test("formatDownloadProgressNotice formats downloading, done, cancelled and error states", () => {
  assert.equal(
    formatDownloadProgressNotice({
      name: "archive.zip",
      stage: "downloading",
      downloaded: 5 * 1024 * 1024,
      total: 10 * 1024 * 1024,
      percent: 50,
    }),
    "скачивание archive.zip · 50% (5.0 мб / 10.0 мб)",
  );
  assert.equal(
    formatDownloadProgressNotice({
      name: "stream.bin",
      stage: "downloading",
      downloaded: 2048,
      total: 0,
    }),
    "скачивание stream.bin · 2.0 кб…",
  );
  assert.equal(
    formatDownloadProgressNotice({
      name: "report.pdf",
      stage: "done",
      location: "Downloads/Amadeus",
    }),
    "сохранено в Downloads/Amadeus: report.pdf",
  );
  assert.equal(
    formatDownloadProgressNotice({
      name: "report.pdf",
      stage: "cancelled",
    }),
    "загрузка отменена: report.pdf",
  );
  assert.equal(
    formatDownloadProgressNotice({
      name: "report.pdf",
      stage: "error",
      error: "нет соединения",
    }),
    "ошибка скачивания report.pdf: нет соединения",
  );
});

test("downloadFileSmart uses Desktop Save As dialog for HTTP URLs and stays silent on cancel", async () => {
  const notices = [];
  const calls = [];
  const native = {
    async saveDownloadUrl(url, name) {
      calls.push({ url, name });
      return { saved: true, name: "renamed.pdf", path: "C:\\Temp\\renamed.pdf" };
    },
  };

  const res = await downloadFileSmart(
    { name: "report.pdf", downloadUrl: "/app/api/media/tok1?download=1" },
    { native, showNotice: (m) => notices.push(m) },
  );
  assert.equal(res.saved, true);
  assert.deepEqual(calls, [{ url: "/app/api/media/tok1?download=1", name: "report.pdf" }]);
  assert.deepEqual(notices, ["сохранено: renamed.pdf"]);

  const cancelNotices = [];
  const cancelRes = await downloadFileSmart(
    { name: "report.pdf", downloadUrl: "/app/api/media/tok1?download=1" },
    {
      native: { async saveDownloadUrl() { return { cancelled: true }; } },
      showNotice: (m) => cancelNotices.push(m),
    },
  );
  assert.equal(cancelRes.cancelled, true);
  assert.deepEqual(cancelNotices, []);
});

test("downloadFileSmart opens Desktop Save As before reading remote ownerFiles", async () => {
  const order = [];
  const native = {
    async beginSaveBlob(name) {
      order.push("begin:" + name);
      return { cancelled: true };
    },
    async writeSaveBlobChunk() {
      order.push("write");
    },
    async finishSaveBlob() {
      order.push("finish");
      return { saved: true };
    },
  };
  const ownerFiles = {
    async read() {
      order.push("ownerRead");
      return new Blob(["secret"]);
    },
  };

  const cancelled = await downloadFileSmart(
    { name: "notes.txt", ownerDevice: "pc1", localPath: "C:/notes.txt" },
    { native, ownerFiles },
  );
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(order, ["begin:notes.txt"]);

  const chunks = [];
  const okNative = {
    async beginSaveBlob(name) {
      return { id: "s1", name };
    },
    async writeSaveBlobChunk(id, b64) {
      assert.equal(id, "s1");
      chunks.push(Buffer.from(b64, "base64").toString("utf8"));
    },
    async finishSaveBlob(id) {
      assert.equal(id, "s1");
      return { saved: true, name: "notes.txt", path: "D:\\notes.txt" };
    },
  };
  const saved = await downloadFileSmart(
    { name: "notes.txt", ownerDevice: "pc1", localPath: "C:/notes.txt" },
    { native: okNative, ownerFiles },
  );
  assert.equal(saved.saved, true);
  assert.equal(chunks.join(""), "secret");
});

test("downloadFileSmart routes HTTP URLs and Blobs to Android progress downloader", async () => {
  const urlCalls = [];
  const android = {
    downloadUrl(url, name) {
      urlCalls.push({ url, name });
      return 50001;
    },
  };

  const res = await downloadFileSmart(
    { name: "photo.png", downloadUrl: "/app/api/media/abc?download=1" },
    { android, locationHref: "https://amadeus.example.com/app/" },
  );
  assert.equal(res.started, true);
  assert.equal(res.id, 50001);
  assert.deepEqual(urlCalls, [
    { url: "https://amadeus.example.com/app/api/media/abc?download=1", name: "photo.png" },
  ]);

  const received = [];
  let finishedId = 0;
  const androidBlob = {
    beginBlobDownload(name, mime, size) {
      assert.equal(name, "diagram.svg");
      assert.equal(mime, "image/svg+xml");
      assert.equal(size, 11);
      return 50002;
    },
    writeBlobChunk(id, b64) {
      assert.equal(id, 50002);
      received.push(Buffer.from(b64, "base64").toString("utf8"));
      return true;
    },
    finishBlobDownload(id) {
      finishedId = id;
      return true;
    },
  };

  const blobRes = await saveBlobNative(
    new Blob(["<svg></svg>"], { type: "image/svg+xml" }),
    "diagram.svg",
    { android: androidBlob },
  );
  assert.equal(blobRes.saved, true);
  assert.equal(finishedId, 50002);
  assert.equal(received.join(""), "<svg></svg>");
  assert.equal(bytesToBase64(new Uint8Array([65, 66, 67])), "QUJD");
});

test("downloadFileSmart falls back to anchor download in plain web browser", async () => {
  const anchors = [];
  const notices = [];
  const res = await downloadFileSmart(
    { name: "doc.txt", downloadUrl: "/app/api/media/xyz?download=1" },
    {
      triggerAnchor: (url, name) => anchors.push({ url, name }),
      showNotice: (m) => notices.push(m),
    },
  );
  assert.equal(res.saved, true);
  assert.deepEqual(anchors, [{ url: "/app/api/media/xyz?download=1", name: "doc.txt" }]);
  assert.deepEqual(notices, ["скачивание: doc.txt"]);
});

test("createDownloadNoticeHandler collapses progress ticks and terminal SaveDownloadURL into one notice", async () => {
  assert.equal(getDownloadNoticeKey({ id: "abc", name: "a.bin" }), "download:abc");
  assert.equal(getDownloadNoticeKey({ name: "a.bin" }), "download:name:a.bin");

  let list = [];
  const showNotice = (msg, msOrOpts, maybeOpts) => {
    const { text, link, key, silent } = parseShowNoticeArgs(msg, msOrOpts, maybeOpts);
    list = recordNotice(list, text, { link, key, silent }).list;
  };
  const handler = createDownloadNoticeHandler(showNotice);

  // Simulate Desktop SaveDownloadURL emitting 0..100% progress + done, then resolving
  const native = {
    async saveDownloadUrl() {
      for (let pct = 0; pct <= 100; pct += 10) {
        handler.handleEvent({
          id: "dl-1",
          name: "big.zip",
          stage: "downloading",
          downloaded: pct * 1024,
          total: 100 * 1024,
          percent: pct,
        });
      }
      handler.handleEvent({
        id: "dl-1",
        name: "big.zip",
        stage: "done",
        downloaded: 100 * 1024,
        total: 100 * 1024,
        percent: 100,
      });
      return { saved: true, name: "big.zip", path: "C:\\Downloads\\big.zip" };
    },
  };

  await downloadFileSmart(
    { name: "big.zip", downloadUrl: "/app/api/media/big?download=1" },
    {
      native,
      showNotice,
      consumeDownloadNoticeKey: handler.consumeTerminalKey,
    },
  );

  assert.equal(list.length, 1);
  assert.equal(list[0].text, "сохранено: big.zip");

  // Parallel second download gets its own single notice
  handler.handleEvent({ id: "dl-2", name: "other.bin", stage: "downloading", downloaded: 10, total: 100, percent: 10 });
  handler.handleEvent({ id: "dl-2", name: "other.bin", stage: "downloading", downloaded: 50, total: 100, percent: 50 });
  handler.handleEvent({ id: "dl-2", name: "other.bin", stage: "done", location: "Downloads/Amadeus" });
  assert.equal(list.length, 2);
  assert.equal(list[0].text, "сохранено в Downloads/Amadeus: other.bin");
  assert.equal(list[1].text, "сохранено: big.zip");
});

test("saveBlobNative reuses one notice key across start and completion", async () => {
  let list = [];
  const showNotice = (msg, msOrOpts, maybeOpts) => {
    const { text, link, key, silent } = parseShowNoticeArgs(msg, msOrOpts, maybeOpts);
    list = recordNotice(list, text, { link, key, silent }).list;
  };
  const native = {
    async beginSaveBlob(name) { return { id: "blob-7", name }; },
    async writeSaveBlobChunk() {},
    async finishSaveBlob() { return { saved: true, name: "out.txt", path: "C:\\out.txt" }; },
  };
  await saveBlobNative(new Blob(["hello"]), "out.txt", { native, showNotice });
  assert.equal(list.length, 1);
  assert.equal(list[0].text, "сохранено: out.txt");
});
