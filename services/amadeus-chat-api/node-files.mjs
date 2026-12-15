import fs from "node:fs/promises";
import path from "node:path";

const limit = 12 * 1024 * 1024;
export async function packFiles(files) {
  let total = 0;
  const out = [];
  for (const { absPath, name, mime, ref } of files) {
    const stat = await fs.stat(absPath);
    total += stat.size;
    if (out.length >= 64 || !stat.isFile() || total > limit) throw new Error("лимит вложений ноды — 64 файла и 12 мб");
    out.push({ name, mime, ref, contents: await fs.readFile(absPath, "base64") });
  }
  return out;
}

// The peer supplies display names only. Never resolve a peer path on this host.
export async function unpackFiles(root, files) {
  if (!files?.length) return [];
  if (!Array.isArray(files) || files.length > 64) throw new Error("слишком много файлов");
  const dir = await fs.mkdtemp(path.join(root, "exchange-"));
  const saved = [];
  let total = 0;
  for (const { name, mime, ref, contents } of files) {
    const bytes = Buffer.from(contents, "base64");
    total += bytes.length;
    if (total > limit) throw new Error("слишком много данных");
    const safe = path.basename(name).replace(/[^\p{L}\p{N}_. -]/gu, "_").slice(-65);
    const absPath = path.join(dir, saved.length + "-" + safe);
    await fs.writeFile(absPath, bytes, { mode: 0o600, flag: "wx" });
    saved.push({ name, mime, ref, absPath });
  }
  return saved;
}
