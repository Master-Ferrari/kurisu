import fs from "node:fs/promises";
import { constants as flags } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const maxBytes = 512 * 1024;
const locks = new Set();
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// A grant is bound to one selected personal directory. Pin directory descriptors
// and walk components without following symlinks, even during concurrent edits.
export async function coreFiles({ ownerRoot, vmRoot, readOnly }, { operation, file = ".", text, revision }) {
  const relative = path.relative(ownerRoot, vmRoot);
  if (relative.startsWith("..") || path.isAbsolute(relative) || typeof file !== "string" ||
      path.isAbsolute(file) || file.includes("\0")) throw new Error("invalid path");
  const parts = file === "." ? [] : file.split("/");
  if (parts.some(s => !s || s === "." || s === "..")) throw new Error("invalid path");
  const leaf = operation === "list" ? "" : parts.pop();
  if (operation !== "list" && !leaf) throw new Error("file required");
  const dirFlags = flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW;
  let dir = await fs.open(ownerRoot, dirFlags);
  const base = () => "/proc/self/fd/" + dir.fd;
  try {
    for (const part of [...relative.split("/").filter(Boolean), ...parts]) {
      const next = await fs.open(base() + "/" + part, dirFlags);
      await dir.close();
      dir = next;
    }
    if (operation === "list") {
      const entries = await fs.readdir(base(), { withFileTypes: true });
      return { entries: entries.filter(d => d.isDirectory() || d.isFile()).slice(0, 500)
        .map(d => ({ name: d.name, directory: d.isDirectory() })), truncated: entries.length > 500 };
    }
    const target = base() + "/" + leaf;
    const read = async () => {
      const handle = await fs.open(target, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) throw new Error("expected text file up to 512 KiB");
        const bytes = await handle.readFile();
        return { revision: hash(bytes), text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
      } finally { await handle.close(); }
    };
    if (operation === "read") return await read();
    if (operation !== "write" || readOnly || typeof text !== "string" || Buffer.byteLength(text) > maxBytes) {
      throw new Error("write denied");
    }
    const key = path.resolve(vmRoot, file);
    if (locks.has(key)) throw new Error("file busy");
    locks.add(key);
    const temp = base() + "/.amadeus-" + randomUUID();
    try {
      await fs.writeFile(temp, text, { flag: "wx", mode: 0o600 });
      if (revision) {
        if ((await read()).revision !== revision) throw new Error("file changed, read again");
        await fs.rename(temp, target);
      } else {
        await fs.link(temp, target);
      }
      return { revision: hash(text) };
    } finally {
      locks.delete(key);
      await fs.unlink(temp).catch(() => {});
    }
  } finally { await dir.close(); }
}
