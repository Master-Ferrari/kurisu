import fs from "node:fs";
import path from "node:path";
import { hostPath, workspaceItems } from "./sandbox.mjs";

const DEFAULT_USER_BASE =
  process.env.AMADEUS_VM_USER_BASE || "/home/nv1c56f5f39540/.openclaw/user-repos";
const MAX_DIFF_FILES = 30;
const MAX_DIFF_LINES_PER_FILE = 260;
const MAX_LINE_CHARS = 320;
const MAX_LCS_CELLS = 220_000;

function clipLine(s) {
  const str = String(s ?? "").replace(/\r$/, "");
  return str.length > MAX_LINE_CHARS ? str.slice(0, MAX_LINE_CHARS) + "…" : str;
}

function splitLines(text) {
  const s = String(text ?? "");
  if (!s) return [];
  const raw = s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = raw.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Compute line-level unified diff hunks between oldText and newText.
 * Uses prefix/suffix trimming + bounded LCS DP for speed and safety.
 */
export function computeUnifiedDiff(oldText, newText, { context = 2, maxLines = MAX_DIFF_LINES_PER_FILE } = {}) {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);

  if (a.length === 0 && b.length === 0) {
    return { added: 0, removed: 0, lines: [], truncated: false };
  }

  // Build ops list for the changed middle region: { kind: 'ctx'|'del'|'add', text, oldLine, newLine }
  const ops = [];
  let added = 0;
  let removed = 0;

  // Leading context before changed block
  const ctxStart = Math.max(0, prefix - context);
  for (let i = ctxStart; i < prefix; i++) {
    ops.push({ kind: "ctx", text: clipLine(oldLines[i]), oldLine: i + 1, newLine: i + 1 });
  }

  if (a.length === 0) {
    for (let j = 0; j < b.length; j++) {
      added++;
      ops.push({ kind: "add", text: clipLine(b[j]), newLine: prefix + j + 1 });
    }
  } else if (b.length === 0) {
    for (let i = 0; i < a.length; i++) {
      removed++;
      ops.push({ kind: "del", text: clipLine(a[i]), oldLine: prefix + i + 1 });
    }
  } else if (a.length * b.length <= MAX_LCS_CELLS) {
    const m = a.length;
    const n = b.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ kind: "ctx", text: clipLine(a[i]), oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        removed++;
        ops.push({ kind: "del", text: clipLine(a[i]), oldLine: prefix + i + 1 });
        i++;
      } else {
        added++;
        ops.push({ kind: "add", text: clipLine(b[j]), newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      removed++;
      ops.push({ kind: "del", text: clipLine(a[i]), oldLine: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      added++;
      ops.push({ kind: "add", text: clipLine(b[j]), newLine: prefix + j + 1 });
      j++;
    }
  } else {
    // Bounded fallback for very large middle windows
    for (let i = 0; i < a.length; i++) {
      removed++;
      ops.push({ kind: "del", text: clipLine(a[i]), oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < b.length; j++) {
      added++;
      ops.push({ kind: "add", text: clipLine(b[j]), newLine: prefix + j + 1 });
    }
  }

  // Trailing context after changed block
  const tailEnd = Math.min(suffix, context);
  for (let k = 0; k < tailEnd; k++) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    ops.push({ kind: "ctx", text: clipLine(oldLines[oi]), oldLine: oi + 1, newLine: ni + 1 });
  }

  // Group into compact hunks (collapse long runs of unchanged ctx lines)
  const changedIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "ctx") changedIndices.push(idx);
  }
  if (!changedIndices.length) {
    return { added: 0, removed: 0, lines: [], truncated: false };
  }

  const lines = [];
  let truncated = false;
  let rangeStart = Math.max(0, changedIndices[0] - context);
  let rangeEnd = Math.min(ops.length - 1, changedIndices[0] + context);

  const flushRange = (s, e) => {
    const slice = ops.slice(s, e + 1);
    const firstOld = slice.find((x) => x.oldLine)?.oldLine || 1;
    const firstNew = slice.find((x) => x.newLine)?.newLine || 1;
    const oldCnt = slice.filter((x) => x.kind !== "add").length;
    const newCnt = slice.filter((x) => x.kind !== "del").length;
    if (lines.length < maxLines) {
      lines.push({ kind: "hunk", text: `@@ -${firstOld},${oldCnt} +${firstNew},${newCnt} @@` });
    } else {
      truncated = true;
      return;
    }
    for (const op of slice) {
      if (lines.length >= maxLines) {
        truncated = true;
        return;
      }
      lines.push({ kind: op.kind, text: op.text });
    }
  };

  for (let c = 1; c < changedIndices.length; c++) {
    const idx = changedIndices[c];
    const nextStart = Math.max(0, idx - context);
    if (nextStart <= rangeEnd + 1) {
      rangeEnd = Math.min(ops.length - 1, idx + context);
    } else {
      flushRange(rangeStart, rangeEnd);
      rangeStart = nextStart;
      rangeEnd = Math.min(ops.length - 1, idx + context);
    }
  }
  flushRange(rangeStart, rangeEnd);

  return { added, removed, lines, truncated };
}

export function buildCreatedFileDiff(content, { maxLines = MAX_DIFF_LINES_PER_FILE } = {}) {
  const rawLines = splitLines(content);
  const added = rawLines.length;
  const lines = [];
  if (added > 0) {
    lines.push({ kind: "hunk", text: `@@ -0,0 +1,${added} @@` });
    const limit = Math.min(added, Math.max(1, maxLines - 1));
    for (let i = 0; i < limit; i++) {
      lines.push({ kind: "add", text: clipLine(rawLines[i]) });
    }
  }
  return {
    status: "created",
    added,
    removed: 0,
    lines,
    truncated: added > maxLines - 1,
  };
}

export function buildDeletedFileDiff(oldContent = "", { maxLines = MAX_DIFF_LINES_PER_FILE } = {}) {
  const rawLines = splitLines(oldContent);
  const removed = rawLines.length;
  const lines = [];
  if (removed > 0) {
    lines.push({ kind: "hunk", text: `@@ -1,${removed} +0,0 @@` });
    const limit = Math.min(removed, Math.max(1, maxLines - 1));
    for (let i = 0; i < limit; i++) {
      lines.push({ kind: "del", text: clipLine(rawLines[i]) });
    }
  }
  return {
    status: "deleted",
    added: 0,
    removed,
    lines,
    truncated: removed > maxLines - 1,
  };
}

/**
 * Parse Codex / OpenClaw `apply_patch` unified patch text into file diff entries.
 */
export function parseApplyPatchText(patchText) {
  const raw = String(patchText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!raw.trim()) return [];
  const srcLines = raw.split("\n");
  const entries = [];
  let cur = null;

  const flush = () => {
    if (!cur || !cur.path) return;
    entries.push(cur);
    cur = null;
  };

  for (const line of srcLines) {
    if (line.startsWith("*** Begin Patch") || line.startsWith("*** End Patch")) {
      if (line.startsWith("*** End Patch")) flush();
      continue;
    }
    let m;
    if ((m = line.match(/^\*\*\*\s+Add File:\s*(.+)$/))) {
      flush();
      cur = { path: m[1].trim(), status: "created", added: 0, removed: 0, lines: [], truncated: false };
      continue;
    }
    if ((m = line.match(/^\*\*\*\s+Update File:\s*(.+)$/))) {
      flush();
      cur = { path: m[1].trim(), status: "modified", added: 0, removed: 0, lines: [], truncated: false };
      continue;
    }
    if ((m = line.match(/^\*\*\*\s+Delete File:\s*(.+)$/))) {
      flush();
      cur = { path: m[1].trim(), status: "deleted", added: 0, removed: 0, lines: [], truncated: false };
      continue;
    }
    if (cur && (m = line.match(/^\*\*\*\s+Move to:\s*(.+)$/))) {
      cur.path = m[1].trim();
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("*** End of File")) continue;

    if (line.startsWith("@@")) {
      if (cur.lines.length < MAX_DIFF_LINES_PER_FILE) {
        cur.lines.push({ kind: "hunk", text: clipLine(line) });
      } else {
        cur.truncated = true;
      }
    } else if (line.startsWith("+")) {
      cur.added++;
      if (cur.lines.length < MAX_DIFF_LINES_PER_FILE) {
        cur.lines.push({ kind: "add", text: clipLine(line.slice(1)) });
      } else {
        cur.truncated = true;
      }
    } else if (line.startsWith("-")) {
      cur.removed++;
      if (cur.lines.length < MAX_DIFF_LINES_PER_FILE) {
        cur.lines.push({ kind: "del", text: clipLine(line.slice(1)) });
      } else {
        cur.truncated = true;
      }
    } else if (line.startsWith(" ")) {
      if (cur.lines.length < MAX_DIFF_LINES_PER_FILE) {
        cur.lines.push({ kind: "ctx", text: clipLine(line.slice(1)) });
      } else {
        cur.truncated = true;
      }
    }
  }
  flush();
  return entries;
}

function pickString(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of keys) {
    if (typeof obj[k] === "string" && obj[k].trim()) return obj[k].trim();
  }
  return "";
}

function pickRawString(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    if (typeof obj[k] === "string") return obj[k];
  }
  return null;
}

function extractSimpleRmPaths(cmd) {
  const s = String(cmd || "").trim();
  if (!s || /[|;&<>`$\n*?\[\]]/.test(s)) return [];
  // Match simple `rm [-f|-r|-rf] file1 [file2...]` or PowerShell `Remove-Item file`
  const mRm = s.match(/^(?:rm|unlink)\s+(.+)$/i);
  const mPs = !mRm ? s.match(/^(?:Remove-Item|del)\s+(.+)$/i) : null;
  const rest = (mRm?.[1] || mPs?.[1] || "").trim();
  if (!rest) return [];
  const tokens = rest.match(/"[^"]+"|'[^']+'|\S+/g) || [];
  const paths = [];
  for (const tok of tokens) {
    const clean = tok.replace(/^["']|["']$/g, "");
    if (!clean || clean.startsWith("-")) continue;
    if (clean.startsWith("/tmp/") || clean.includes(".tmp-")) continue;
    paths.push(clean);
  }
  return paths.slice(0, 10);
}

/**
 * Extract normalized raw diff records from a single tool call (OpenClaw or AGY).
 * `preContent` is optional pre-existing file text snapshotted before a write/delete.
 */
export function extractDiffsFromToolCall(name, rawArgs, { contentBlocks = null, preContent = null, existedBefore = null } = {}) {
  const out = [];
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const low = String(name || "").trim().toLowerCase();

  // 1. Native ACP diff blocks inside tool_call_update.content
  if (Array.isArray(contentBlocks)) {
    for (const blk of contentBlocks) {
      if (blk && blk.type === "diff" && typeof blk.path === "string" && blk.path.trim()) {
        const p = blk.path.trim();
        const oldText = typeof blk.oldText === "string" ? blk.oldText : null;
        const newText = typeof blk.newText === "string" ? blk.newText : null;
        if (oldText === null && newText !== null) {
          out.push({ path: p, ...buildCreatedFileDiff(newText) });
        } else if (oldText !== null && newText === null) {
          out.push({ path: p, ...buildDeletedFileDiff(oldText) });
        } else if (oldText !== null && newText !== null) {
          const d = computeUnifiedDiff(oldText, newText);
          if (d.added > 0 || d.removed > 0) {
            out.push({ path: p, status: "modified", ...d });
          }
        }
      }
    }
    if (out.length) return out;
  }

  // 2. apply_patch (Codex / OpenClaw)
  if (low === "apply_patch" || low === "applypatch" || low === "patch") {
    const patchStr = pickRawString(args, ["input", "patch", "diff", "content", "text"]);
    if (patchStr) return parseApplyPatchText(patchStr);
    return out;
  }

  // 3. PC workspace edit / write tools (mcp_pc_edit, mcp_amadeus-pc_amadeus_edit, amadeus_edit, ...)
  const pcSubMatch = low.match(/^(?:mcp_(?:amadeus-pc|pc)_)?(?:amadeus_)?(edit|write|delete|exec)$/);
  const isPcPrefixed = /^(?:mcp_(?:amadeus-pc|pc)_|amadeus_)/.test(low);
  if (isPcPrefixed && pcSubMatch?.[1] === "edit") {
    const p = pickString(args, ["path", "file_path", "filePath"]);
    if (!p) return out;
    const target = pickRawString(args, ["target", "old_string", "oldText"]) ?? "";
    const replacement = pickRawString(args, ["replacement", "new_string", "newText"]) ?? "";
    if (target || replacement) {
      const d = computeUnifiedDiff(target, replacement);
      if (d.added > 0 || d.removed > 0 || target !== replacement) {
        out.push({ path: p, status: "modified", ...d, sourceHint: "pc" });
      }
    }
    return out;
  }

  if (isPcPrefixed && pcSubMatch?.[1] === "write") {
    const p = pickString(args, ["path", "file_path", "filePath"]);
    if (!p) return out;
    const mode = String(args.mode || "write").toLowerCase();
    if (mode === "replace") {
      const target = pickRawString(args, ["target", "old_string", "oldText"]) ?? "";
      const replacement = pickRawString(args, ["replacement", "new_string", "newText"]) ?? "";
      const d = computeUnifiedDiff(target, replacement);
      out.push({ path: p, status: "modified", ...d, sourceHint: "pc" });
    } else {
      const content = pickRawString(args, ["content", "text"]) ?? "";
      if (existedBefore && typeof preContent === "string") {
        const d = computeUnifiedDiff(preContent, content);
        out.push({ path: p, status: "modified", ...d, sourceHint: "pc" });
      } else {
        out.push({ path: p, ...buildCreatedFileDiff(content), sourceHint: "pc" });
      }
    }
    return out;
  }

  // 4. multi_replace_file_content / multi_edit
  if (low === "multi_replace_file_content" || low === "multi_edit" || low === "multiedit") {
    const p = pickString(args, ["TargetFile", "Path", "path", "file_path", "filePath"]);
    const chunks = Array.isArray(args.ReplacementChunks)
      ? args.ReplacementChunks
      : Array.isArray(args.edits)
        ? args.edits
        : [];
    if (p && chunks.length) {
      let totalAdded = 0;
      let totalRemoved = 0;
      const lines = [];
      let truncated = false;
      for (const ch of chunks) {
        const oldT = pickRawString(ch, ["TargetContent", "Target", "old_string", "oldText", "old_str"]) ?? "";
        const newT = pickRawString(ch, ["ReplacementContent", "Replacement", "new_string", "newText", "new_str"]) ?? "";
        const d = computeUnifiedDiff(oldT, newT, { maxLines: Math.max(10, MAX_DIFF_LINES_PER_FILE - lines.length) });
        totalAdded += d.added;
        totalRemoved += d.removed;
        for (const ln of d.lines) {
          if (lines.length < MAX_DIFF_LINES_PER_FILE) lines.push(ln);
          else truncated = true;
        }
        if (d.truncated) truncated = true;
      }
      if (totalAdded > 0 || totalRemoved > 0) {
        out.push({ path: p, status: "modified", added: totalAdded, removed: totalRemoved, lines, truncated });
      }
    }
    return out;
  }

  // 5. edit / edit_file / replace_file_content / str_replace_editor
  if (
    low === "edit" ||
    low === "edit_file" ||
    low === "replace_file_content" ||
    low === "str_replace_editor" ||
    low === "str_replace"
  ) {
    const p = pickString(args, ["Path", "TargetFile", "path", "file_path", "filePath"]);
    if (!p) return out;
    const oldT = pickRawString(args, ["Target", "TargetContent", "old_string", "oldText", "old_str", "old"]);
    const newT = pickRawString(args, ["Replacement", "ReplacementContent", "new_string", "newText", "new_str", "new"]);
    if (oldT !== null && newT !== null) {
      const d = computeUnifiedDiff(oldT, newT);
      if (d.added > 0 || d.removed > 0 || oldT !== newT) {
        out.push({ path: p, status: "modified", ...d });
      }
    }
    return out;
  }

  // 6. write / write_file / write_to_file / create_file
  if (
    low === "write" ||
    low === "write_file" ||
    low === "write_to_file" ||
    low === "create_file"
  ) {
    const p = pickString(args, ["Path", "TargetFile", "path", "file_path", "filePath"]);
    const content = pickRawString(args, ["Content", "CodeContent", "content", "text"]);
    if (!p || content === null) return out;
    if (args.Append) {
      const addedLines = splitLines(content);
      const lines = addedLines.length ? [{ kind: "hunk", text: `@@ +append ${addedLines.length} @@` }] : [];
      for (let i = 0; i < Math.min(addedLines.length, MAX_DIFF_LINES_PER_FILE - 1); i++) {
        lines.push({ kind: "add", text: clipLine(addedLines[i]) });
      }
      out.push({
        path: p,
        status: "modified",
        added: addedLines.length,
        removed: 0,
        lines,
        truncated: addedLines.length > MAX_DIFF_LINES_PER_FILE - 1,
      });
    } else if (existedBefore && typeof preContent === "string") {
      const d = computeUnifiedDiff(preContent, content);
      if (d.added > 0 || d.removed > 0) {
        out.push({ path: p, status: "modified", ...d });
      }
    } else if (args.Overwrite && existedBefore === true) {
      out.push({ path: p, ...buildCreatedFileDiff(content), status: "modified" });
    } else {
      out.push({ path: p, ...buildCreatedFileDiff(content) });
    }
    return out;
  }

  // 7. Explicit delete tools
  if (low === "delete_file" || low === "remove_file" || low === "unlink" || (isPcPrefixed && pcSubMatch?.[1] === "delete")) {
    const p = pickString(args, ["Path", "TargetFile", "path", "file_path", "filePath"]);
    if (p) {
      out.push({ path: p, ...buildDeletedFileDiff(typeof preContent === "string" ? preContent : "") });
    }
    return out;
  }

  // 8. Simple unambiguous shell file ops (rm, printf/echo/cat-heredoc redirect > / >>)
  const isPcExec = isPcPrefixed && pcSubMatch?.[1] === "exec";
  if (low === "run_command" || low === "exec" || low === "bash" || low === "gateway_exec" || isPcExec) {
    const cmd = pickString(args, ["CommandLine", "command", "cmd"]);
    const workdir = pickString(args, ["workdir", "cwd", "Cwd"]);
    const resolveRel = (p) => {
      if (!p) return "";
      if (isPcExec || path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || !workdir) return p;
      return path.posix.join(workdir.replace(/\\/g, "/").replace(/\/+$/, ""), p.replace(/^\.\//, ""));
    };
    const rmPaths = extractSimpleRmPaths(cmd);
    for (const p of rmPaths) {
      out.push({
        path: resolveRel(p),
        ...buildDeletedFileDiff(""),
        ...(isPcExec ? { sourceHint: "pc" } : {}),
      });
    }
    const writeOps = extractShellWriteOps(cmd);
    for (const op of writeOps) {
      const targetPath = resolveRel(op.path);
      if (!targetPath) continue;
      if (op.append) {
        const addedLines = splitLines(op.content);
        const lines = addedLines.length ? [{ kind: "hunk", text: `@@ +append ${addedLines.length} @@` }] : [];
        for (let i = 0; i < Math.min(addedLines.length, MAX_DIFF_LINES_PER_FILE - 1); i++) {
          lines.push({ kind: "add", text: clipLine(addedLines[i]) });
        }
        out.push({
          path: targetPath,
          status: "modified",
          added: addedLines.length,
          removed: 0,
          lines,
          truncated: addedLines.length > MAX_DIFF_LINES_PER_FILE - 1,
          ...(isPcExec ? { sourceHint: "pc" } : {}),
        });
      } else {
        out.push({
          path: targetPath,
          ...buildCreatedFileDiff(op.content),
          ...(isPcExec ? { sourceHint: "pc" } : {}),
        });
      }
    }
  }

  return out;
}

function unescapeShellDoubleQuotes(s) {
  return String(s || "")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function cleanShellTargetPath(raw) {
  const p = String(raw || "").trim().replace(/^['"]|['"]$/g, "");
  if (!p || p === "/dev/null" || p.startsWith("&") || p.startsWith("-") || p.includes("$") || p.includes("*")) return "";
  return p;
}

function extractShellWriteOps(commandStr) {
  const cmd = String(commandStr || "");
  if (!cmd || (!cmd.includes(">") && !/\btee\b/.test(cmd))) return [];
  const ops = [];
  const seen = new Set();
  const pushOp = (targetRaw, append, content) => {
    const p = cleanShellTargetPath(targetRaw);
    if (!p) return;
    const key = `${p}:${append ? "a" : "w"}:${content.slice(0, 64)}`;
    if (seen.has(key)) return;
    seen.add(key);
    ops.push({ path: p, append: Boolean(append), content: String(content || "") });
  };

  // 1. Heredoc: cat <<'EOF' > file  OR  cat > file <<'EOF'  OR  tee [-a] file <<'EOF'
  const hdRe = /(?:cat\s+(?:(>>?)\s*(['"]?[^\s;&|<>'"]+['"]?)\s+)?<<-?\s*['"]?([A-Za-z0-9_]+)['"]?(?:\s*(>>?)\s*(['"]?[^\s;&|<>'"]+['"]?))?|tee\s+(-a\s+)?(['"]?[^\s;&|<>'"]+['"]?)\s+<<-?\s*['"]?([A-Za-z0-9_]+)['"]?)[^\n]*\n([\s\S]*?)\n[ \t]*\3\b/g;
  let m;
  while ((m = hdRe.exec(cmd)) !== null) {
    if (m[7]) {
      pushOp(m[7], Boolean(m[6]), m[9] || "");
    } else {
      const redir = m[1] || m[4] || ">";
      const tgt = m[2] || m[5] || "";
      pushOp(tgt, redir === ">>", m[9] || "");
    }
  }

  // 2. printf / echo redirected to a file (> or >>) within simple command segments
  const segments = cmd.split(/(?:\s*&&\s*|\s*;\s*|\r?\n)/);
  for (const seg of segments) {
    const s = seg.trim();
    if (!s || !/(?:^|\s)(?:printf|echo)\s/.test(s)) continue;
    const redirM = s.match(/^(?:printf|echo)\s+([\s\S]+?)\s*(>>?)\s*(['"]?[^\s;&|<>'"]+['"]?)\s*$/);
    if (!redirM) continue;
    const isPrintf = /^printf\s/.test(s);
    const argsStr = redirM[1].trim();
    const append = redirM[2] === ">>";
    const target = redirM[3];
    // Extract quoted tokens (preserving single-quoted literal text & double-quoted unescaped text)
    const tokens = [];
    const tokRe = /'([^']*)'|"((?:\\.|[^"\\])*)"/g;
    let tm;
    while ((tm = tokRe.exec(argsStr)) !== null) {
      if (tm[1] !== undefined) tokens.push(tm[1]);
      else tokens.push(unescapeShellDoubleQuotes(tm[2]));
    }
    if (!tokens.length) continue;
    let content = "";
    if (isPrintf) {
      if (tokens.length >= 2 && /^%s(?:\\n|\n)?$/.test(tokens[0])) {
        content = tokens.slice(1).join("\n");
      } else if (tokens.length === 1) {
        content = unescapeShellDoubleQuotes(tokens[0]);
      } else {
        content = tokens.slice(1).join("\n");
      }
    } else {
      content = tokens.join(" ");
    }
    if (content) pushOp(target, append, content);
  }

  return ops;
}

/**
 * Safely read a small text file before modification (up to 256 KB) for exact write_file Overwrite diffs.
 */
export function snapshotTextFileSafe(filePath, maxBytes = 256 * 1024) {
  try {
    if (!filePath || !path.isAbsolute(filePath)) return { existed: false, content: null };
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { existed: false, content: null };
    if (st.size > maxBytes) return { existed: true, content: null };
    const buf = fs.readFileSync(filePath);
    if (buf.subarray(0, 1024).includes(0)) return { existed: true, content: null };
    return { existed: true, content: buf.toString("utf8") };
  } catch {
    return { existed: false, content: null };
  }
}

function normalizePathKey(p) {
  return String(p || "").trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "");
}

/**
 * Merge multiple raw diff entries for the same file within a single assistant message.
 */
export function mergeDiffEntries(rawList) {
  const byPath = new Map();
  for (const item of rawList || []) {
    if (!item || !item.path) continue;
    const key = normalizePathKey(item.path);
    if (!key) continue;
    const prev = byPath.get(key);
    if (!prev) {
      if (byPath.size >= MAX_DIFF_FILES) continue;
      byPath.set(key, {
        path: item.path,
        status: item.status || "modified",
        added: Number(item.added || 0),
        removed: Number(item.removed || 0),
        lines: Array.isArray(item.lines) ? item.lines.slice(0, MAX_DIFF_LINES_PER_FILE) : [],
        truncated: Boolean(item.truncated),
        ...(item.sourceHint ? { sourceHint: item.sourceHint } : {}),
      });
    } else {
      prev.added += Number(item.added || 0);
      prev.removed += Number(item.removed || 0);
      if (item.status === "deleted") {
        prev.status = "deleted";
      } else if (prev.status === "deleted" && (item.status === "created" || item.status === "modified")) {
        prev.status = "modified";
      }
      if (item.sourceHint && !prev.sourceHint) prev.sourceHint = item.sourceHint;
      if (Array.isArray(item.lines) && item.lines.length) {
        for (const ln of item.lines) {
          if (prev.lines.length < MAX_DIFF_LINES_PER_FILE) {
            prev.lines.push(ln);
          } else {
            prev.truncated = true;
            break;
          }
        }
      }
      if (item.truncated) prev.truncated = true;
    }
  }
  return [...byPath.values()];
}

function joinWinOrPosix(baseDir, relPath) {
  const b = String(baseDir || "").trim();
  const r = String(relPath || "").trim().replace(/^\.\//, "");
  if (!b) return r;
  if (!r) return b;
  const isWin = /^[A-Za-z]:[\\/]/.test(b) || b.includes("\\");
  if (isWin) {
    const cleanB = b.replace(/[\\/]+$/, "");
    const cleanR = r.replace(/\//g, "\\").replace(/^\\+/, "");
    return `${cleanB}\\${cleanR}`;
  }
  return path.posix.join(b.replace(/\/+$/, ""), r.replace(/\\/g, "/").replace(/^\/+/, ""));
}

/**
 * Enrich diff records with display name, storage location, and PC explorer path
 * so the frontend can preview, jump to Хранилище, or open in Explorer.
 */
export function enrichDiffEntries(entries, { owner = "", workspace = null, mounts, userBase = DEFAULT_USER_BASE } = {}) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const ownerStr = String(owner || "");
  const storageRoot = ownerStr ? path.resolve(userBase, ownerStr).replace(/\\/g, "/") : "";
  const wsItems = workspaceItems(workspace);
  const vmItem = wsItems.find((i) => i.mode === "vm") || null;
  const pcItems = wsItems.filter((i) => i.mode === "pc");
  const wsMode = workspace?.mode || "none";
  const wsVmAbs = vmItem?.absPath ? String(vmItem.absPath).replace(/\\/g, "/").replace(/\/+$/, "") : "";
  const wsPcLocal = pcItems.find((i) => i.localPath)?.localPath?.trim() || "";
  const wsPcLocals = pcItems.map((i) => String(i.localPath || "").trim()).filter(Boolean);
  // wsVmAbs & wsPcLocal computed above from workspaceItems
  // wsPcLocal computed above from workspaceItems

  return entries.map((e) => {
    const rawPath = String(e.path || "").trim();
    const normPosix = rawPath.replace(/\\/g, "/");
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(rawPath);
    const isPosixAbs = normPosix.startsWith("/");
    const isPcHint = e.sourceHint === "pc" || pcItems.length > 0 && !isPosixAbs || isWinAbs;

    let absVm = "";
    let storageRel = "";
    let storageDir = "";
    let explorerPath = "";
    let displayPath = rawPath;

    if (isPosixAbs) {
      absVm = hostPath(mounts, normPosix);
      if (storageRoot && (absVm === storageRoot || absVm.startsWith(storageRoot + "/"))) {
        storageRel = absVm.slice(storageRoot.length + 1);
        const parts = storageRel ? storageRel.split("/") : [];
        storageDir = parts.length > 1 ? parts.slice(0, -1).join("/") : ".";
        displayPath = storageRel || path.posix.basename(absVm);
      } else if (wsVmAbs && absVm.startsWith(wsVmAbs + "/")) {
        displayPath = absVm.slice(wsVmAbs.length + 1);
      }
    } else if (isWinAbs) {
      explorerPath = rawPath;
      for (const pcBase of wsPcLocals) {
        const lowBase = pcBase.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
        const lowRaw = rawPath.replace(/\//g, "\\").toLowerCase();
        if (lowRaw.startsWith(lowBase + "\\")) {
          displayPath = rawPath.slice(pcBase.length + 1).replace(/\\/g, "/");
          break;
        }
      }
      if (false && wsPcLocal) {
        const lowBase = wsPcLocal.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
        const lowRaw = rawPath.replace(/\//g, "\\").toLowerCase();
        if (lowRaw.startsWith(lowBase + "\\")) {
          displayPath = rawPath.slice(lowBase.length + 1).replace(/\\/g, "/");
        }
      }
    } else {
      // Relative path
      const cleanRel = normPosix.replace(/^\.\//, "");
      displayPath = cleanRel || rawPath;
      if (isPcHint && wsPcLocal) {
        explorerPath = joinWinOrPosix(wsPcLocal, cleanRel);
      } else if (isPcHint) {
        explorerPath = cleanRel;
      } else if (wsVmAbs) {
        absVm = path.posix.resolve(wsVmAbs, cleanRel);
        if (storageRoot && absVm.startsWith(storageRoot + "/")) {
          storageRel = absVm.slice(storageRoot.length + 1);
          const parts = storageRel ? storageRel.split("/") : [];
          storageDir = parts.length > 1 ? parts.slice(0, -1).join("/") : ".";
        }
      } else if (storageRoot) {
        const candidate = path.posix.resolve(storageRoot, cleanRel);
        if (candidate.startsWith(storageRoot + "/")) {
          absVm = candidate;
          storageRel = absVm.slice(storageRoot.length + 1);
          const parts = storageRel ? storageRel.split("/") : [];
          storageDir = parts.length > 1 ? parts.slice(0, -1).join("/") : ".";
        }
      }
    }

    const name = path.posix.basename(normPosix) || rawPath;

    return {
      path: rawPath,
      displayPath,
      name,
      status: e.status === "created" || e.status === "deleted" ? e.status : "modified",
      added: Number(e.added || 0),
      removed: Number(e.removed || 0),
      lines: Array.isArray(e.lines) ? e.lines : [],
      ...(e.truncated ? { truncated: true } : {}),
      ...(storageRel ? { storageRel, storageDir } : {}),
      ...(explorerPath ? { explorerPath } : {}),
      ...(absVm ? { vmAbsPath: absVm } : {}),
    };
  });
}
