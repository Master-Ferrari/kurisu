import { createTurnPool, roomKind } from "./turn-pool.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createQueuedTurns } from "./queued-turns.mjs";
import { createChatWaits } from "./chat-waits.mjs";
import { createChatEvents } from "./chat-events.mjs";
import { resolveProjectIntroWords } from "./projects.mjs";
import { countSpecialToolCalls } from "./user-limits.mjs";
import { mergeDiffEntries } from "./diff-utils.mjs";
import { formatLimitFeedbackForAgent } from "./node-wire.mjs";
import {
  extractMarkdownMediaRefs,
  stripMediaDirectives,
  stripResolvedMarkdownImages,
} from "./media-store.mjs";
import {
  buildPromptTagValues,
  filterAllowedWorkspace,
  hostFilePath,
  resolveExecutionWorkspace,
  workspaceItems,
} from "./sandbox.mjs";
import {
  PROMPT_TAGS,
  normalizePromptTemplates,
  renderPromptTemplate,
} from "./public/modules/prompt-templates.js";

export function formatQuestionAnswerText(questions = [], answers = []) {
  if (!Array.isArray(questions) || !questions.length) return "";
  const blocks = [];
  questions.forEach((q, qi) => {
    if (!q) return;
    const a = answers[qi] || {};
    const optLabelFor = (val) => {
      const idx = Array.isArray(q.optionValues) ? q.optionValues.indexOf(String(val)) : -1;
      return idx >= 0 && q.options?.[idx] ? String(q.options[idx]) : String(val);
    };
    const otherOn = Boolean(a.otherChecked);
    const custom = otherOn ? String(a.otherText || "").trim() : "";
    let ansDisplay = "";
    if (q.multiSelect) {
      const arr = Array.isArray(a.selected) ? a.selected : a.selected ? [a.selected] : [];
      const displayArr = arr.map(optLabelFor).filter(Boolean);
      if (custom) displayArr.push(custom);
      ansDisplay = displayArr.join(", ");
    } else {
      const selRaw = Array.isArray(a.selected) ? a.selected[0] : a.selected;
      const selStr = !otherOn && selRaw != null ? String(selRaw) : "";
      ansDisplay = custom || (selStr ? optLabelFor(selStr) : "");
    }
    if (!ansDisplay) return;
    const qTitle = String(q.question || "").trim();
    const heading = questions.length > 1 ? `${qi + 1}. ${qTitle}` : qTitle;
    blocks.push(heading ? `${heading}\n— ${ansDisplay}` : ansDisplay);
  });
  return blocks.join("\n\n").trim();
}

export function createChatOrchestrator(opts) {
  const {
    db,
    codexEngine,
    agyEngine,
    claudeEngine = null,
    eventBus,
    telegramBridge,
    mediaStore,
    storageArtifacts,
    pcWorkspaceProxy,
    adminService,
    userLimits = null,
    userBase,
  } = opts;
  /**
   * Live foreground turn state by sessionKey:
   * `{ runId, owner, assistantEntryId, startedAt, status, text, tools, steps, pendingQuestion }`
   */
  const activeRuns = new Map();
  const contextReads = new Map();
  const activeMetaOps = new Map();
  const pendingLimitNotices = new Map();
  const waitEdges = new Map();

  function recordPendingLimitNotices(sessionKey, notices) {
    const key = String(sessionKey || "");
    if (!key || !Array.isArray(notices) || !notices.length) return;
    const prev = pendingLimitNotices.get(key) || [];
    const merged = [...new Set([...prev, ...notices.map((x) => String(x || "").trim()).filter(Boolean)])].slice(-4);
    if (!merged.length) return;
    pendingLimitNotices.delete(key);
    pendingLimitNotices.set(key, merged);
    if (pendingLimitNotices.size > 500) {
      pendingLimitNotices.delete(pendingLimitNotices.keys().next().value);
    }
  }
  const callerWaitAborts = new Map();
  const waitStatuses = new WeakMap();
  const idleListeners = new Set();
  const busyListeners = new Set();
  let draining = false;
  let settlingRuns = 0;
  const hasVmAccess = (o) => Boolean(adminService?.getRights?.(o)?.exec);

  const TRANSFER_MAX_HOPS = 8;
  const TRANSFER_PER_MSG_CHARS = 12_000;
  const TRANSFER_TOTAL_BUDGET_CHARS = 120_000;

  function buildTransferredHistoryHandoff(ownerStr, session, { excludeEntryId = "", beforeSeq = 0 } = {}) {
    const hasPendingInPlace = Boolean(session?.pendingTransfer);
    const firstSourceKey = String(session?.transferredFrom || "").trim();
    if (!hasPendingInPlace && !firstSourceKey) return "";

    const visited = new Set([String(session.key || "")]);
    const chain = [];
    let curKey = firstSourceKey;
    while (curKey && chain.length < TRANSFER_MAX_HOPS && !visited.has(curKey)) {
      visited.add(curKey);
      if (curKey.startsWith("legacy:")) {
        const legData = opts.legacyReader?.getSessionAndMessages?.(ownerStr, curKey, {
          limit: 600,
          overridesMap: db.getLegacyOverridesMap?.(ownerStr),
        });
        if (!legData?.session) break;
        const ref = String(legData.session.legacyRef || `amadeus://legacy/${curKey.replace(/^legacy:/, "")}`);
        chain.push({
          key: curKey,
          title: String(legData.session.title || "диалог").trim(),
          ref,
          messages: Array.isArray(legData.messages) ? legData.messages : [],
        });
        break;
      }
      const src = db.getSession(curKey, ownerStr);
      if (!src) break;
      const ref = String(src.chatRef || `amadeus://chat/${curKey.split(":").pop() || curKey}`);
      const msgs = db.listMessages(curKey, { limit: 600, includeStreaming: false });
      chain.push({
        key: curKey,
        title: String(src.title || "диалог").trim(),
        ref,
        messages: Array.isArray(msgs) ? msgs : [],
      });
      curKey = String(src.transferredFrom || "").trim();
    }
    chain.reverse();

    if (hasPendingInPlace) {
      const ownMsgs = db.listMessages(session.key, { limit: 600, includeStreaming: false });
      const filteredOwn = (Array.isArray(ownMsgs) ? ownMsgs : []).filter((m) => {
        if (!m) return false;
        if (excludeEntryId && m.entryId === excludeEntryId) return false;
        if (beforeSeq > 0 && Number(m.seq || 0) >= beforeSeq) return false;
        return true;
      });
      chain.push({
        key: session.key,
        title: String(session.title || "диалог").trim(),
        ref: String(session.chatRef || `amadeus://chat/${String(session.key || "").split(":").pop() || session.key}`),
        messages: filteredOwn,
      });
    }

    if (!chain.length) return "";
    const latestSeg = chain[chain.length - 1];

    const rawEntries = [];
    for (const seg of chain) {
      for (const m of seg.messages) {
        if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
        if (m.kind === "context" || m.status === "streaming") continue;
        const text = String(m.text || "").trim();
        const fileNames = Array.isArray(m.files)
          ? m.files.map((f) => String(f?.name || "").trim()).filter(Boolean)
          : [];
        if (!text && !fileNames.length) continue;
        const clipped = text.length > TRANSFER_PER_MSG_CHARS
          ? `${text.slice(0, TRANSFER_PER_MSG_CHARS)}\n… [сокращено]`
          : text;
        const filesTag = fileNames.length ? `[вложения: ${fileNames.join(", ")}]` : "";
        const body = [filesTag, clipped].filter(Boolean).join("\n");
        const roleLabel = m.role === "user" ? "Пользователь" : "Ассистент";
        rawEntries.push(`${roleLabel}:\n${body}`);
      }
    }

    if (!rawEntries.length) return "";

    const tail = [];
    let usedChars = 0;
    for (let i = rawEntries.length - 1; i >= 0; i--) {
      const item = rawEntries[i];
      if (usedChars + item.length + 2 > TRANSFER_TOTAL_BUDGET_CHARS && tail.length > 0) break;
      tail.push(item);
      usedChars += item.length + 2;
    }
    tail.reverse();

    const omitted = rawEntries.length - tail.length;
    const blocks = [];
    if (omitted > 0) {
      const firstItem = rawEntries[0];
      if (firstItem && firstItem.length < 8000) {
        blocks.push(firstItem);
        blocks.push(`[… пропущено промежуточных сообщений: ${omitted - 1}; полный диалог доступен по ссылке ${latestSeg.ref} …]`);
      } else {
        blocks.push(`[… пропущено ранних сообщений: ${omitted}; полный диалог доступен по ссылке ${latestSeg.ref} …]`);
      }
    }
    blocks.push(...tail);

    const transferredCount = rawEntries.length;
    const pt = session.pendingTransfer;
    const routeHint = pt
      ? ` (с ${pt.fromNodeId || "?"} · ${pt.fromEngine || "?"} на ${pt.toNodeId || session.nodeId} · ${pt.toEngine || session.engine})`
      : "";

    return [
      `[Техническое событие Amadeus: этот диалог («${latestSeg.title}», ${latestSeg.ref}) перенесён на другую ноду/движок${routeHint}. Ниже приведена предыдущая история этого диалога (${transferredCount} сообщ.). Продолжай общение естественно от лица ассистента этого диалога, сохраняя весь контекст, тон и детали, без лишних оговорок о самом переносе. После истории идёт новое сообщение пользователя — ответь на него.]`,
      `<transferred_dialog_history ref="${latestSeg.ref}">\n${blocks.join("\n\n")}\n</transferred_dialog_history>`,
      "[Новое сообщение пользователя:]",
    ].join("\n\n");
  }

  function beginMetaOp(sessionKey) {
    const k = String(sessionKey || "");
    if (!k) return () => {};
    activeMetaOps.set(k, (activeMetaOps.get(k) || 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = (activeMetaOps.get(k) || 1) - 1;
      if (next <= 0) activeMetaOps.delete(k);
      else activeMetaOps.set(k, next);
    };
  }

  function hasActiveSessionContext(sessionKey) {
    const k = String(sessionKey || "");
    if (!k) return false;
    return Boolean(
      activeRuns.has(k) ||
      contextReads.has(k) ||
      activeMetaOps.has(k) ||
      agyEngine?.hasActiveSession?.(k)
    );
  }

  function getEngine(session) {
    return opts.nodes?.resolve(session) ?? (session.engine === "agy" ? agyEngine : session.engine === "claude" ? claudeEngine : codexEngine);
  }

  function getActiveRun(sessionKey) {
    return activeRuns.get(String(sessionKey)) || null;
  }

  function pauseWatchdog(sessionKey) {
    const key = String(sessionKey || "");
    const run = activeRuns.get(key);
    if (run) getEngine(run)?.pauseWatchdog?.(key);
  }

  function resumeWatchdog(sessionKey) {
    const key = String(sessionKey || "");
    const run = activeRuns.get(key);
    if (run) getEngine(run)?.resumeWatchdog?.(key);
  }

  function hasAnyActiveRun() {
    return activeRuns.size > 0;
  }

  function hasBusyRuns() {
    return activeRuns.size > 0 || settlingRuns > 0;
  }

  function notifyBusy() {
    for (const fn of [...busyListeners]) {
      try {
        fn();
      } catch {}
    }
  }

  function onBusy(fn) {
    if (typeof fn !== "function") return () => {};
    busyListeners.add(fn);
    return () => busyListeners.delete(fn);
  }

  function notifyIfIdle() {
    if (hasBusyRuns()) return;
    for (const fn of [...idleListeners]) {
      try {
        fn();
      } catch {}
    }
  }

  function onIdle(fn) {
    if (typeof fn !== "function") return () => {};
    idleListeners.add(fn);
    return () => idleListeners.delete(fn);
  }

  function isDraining() {
    return draining;
  }

  function setDraining(flag) {
    const next = Boolean(flag);
    if (draining === next) return draining;
    draining = next;
    if (draining) {
      queuedTurns.pause();
      chatWaits.pause();
      chatEvents.pause();
      queuedTurns.notifyAll();
    } else {
      queuedTurns.unpause();
      chatWaits.unpause();
      chatEvents.unpause();
      queuedTurns.notifyAll();
    }
    return draining;
  }

  function listActiveRuns() {
    return [...activeRuns.entries()].map(([sessionKey, r]) => ({
      sessionKey,
      owner: r.owner,
      runId: r.runId,
      nodeId: r.nodeId || "nd1",
      engine: r.engine || "codex",
      startedAt: r.startedAt,
      status: r.status,
    }));
  }

  function broadcastSubagents(ownerStr, sessionKey) {
    const items = db.listSessionSubagents(sessionKey);
    const active = items.filter((x) => x.status === "running").length;
    eventBus.broadcast(String(ownerStr), "subagents", {
      sessionKey,
      active,
      total: items.length,
      items,
    });
    return { active, total: items.length, items };
  }

  function handleSubagentEvent(sessionKey, ownerStr, evt) {
    if (!sessionKey || !evt || typeof evt !== "object") return;
    let changed = false;
    if (evt.action === "upsert" && evt.subagent) {
      const saved = db.upsertSessionSubagent(sessionKey, evt.subagent);
      if (saved) changed = true;
    } else if (evt.action === "settle_all") {
      changed =
        db.settleRunningSubagents(sessionKey, evt.status || "stopped", {
          engine: evt.engine || null,
        }) > 0;
    } else if (evt.action === "kill_ids" && Array.isArray(evt.ids)) {
      const existing = db.listSessionSubagents(sessionKey);
      for (const rawId of evt.ids) {
        const needle = String(rawId || "").trim();
        if (!needle) continue;
        const match = existing.find((x) => x.externalId === needle || x.id === needle);
        if (match) {
          db.upsertSessionSubagent(sessionKey, {
            id: match.id,
            externalId: match.externalId || needle,
            engine: evt.engine || match.engine,
            status: "stopped",
          });
          changed = true;
        }
      }
    } else if (evt.action === "send_message" && evt.recipient) {
      const rec = String(evt.recipient).trim();
      const existing = db.listSessionSubagents(sessionKey);
      let match = existing.find((x) => x.externalId === rec || x.id === rec);
      if (!match) {
        const unbound = existing.filter((x) => x.engine === (evt.engine || "agy") && !x.externalId);
        if (unbound.length === 1) match = unbound[0];
      }
      if (match) {
        db.upsertSessionSubagent(sessionKey, {
          id: match.id,
          externalId: rec,
          engine: evt.engine || match.engine,
          status: "running",
        });
        changed = true;
      } else {
        const saved = db.upsertSessionSubagent(sessionKey, {
          id: rec,
          externalId: rec,
          engine: evt.engine || "agy",
          role: "subagent",
          status: "running",
          statusExact: false,
          taskPreview: String(evt.message || ""),
        });
        if (saved) changed = true;
      }
    }
    if (changed) {
      broadcastSubagents(ownerStr, sessionKey);
    }
  }

  function handleEngineSubagentEvent(evt) {
    if (!evt || !evt.owner) return;
    const ownerStr = String(evt.owner);
    let sessionKey = "";
    if (evt.parentThreadId) {
      const subEngine = evt.subagent?.engine || evt.engine || "codex";
      const sess = db.findSessionByEngineThreadId(ownerStr, evt.parentThreadId, subEngine);
      if (sess) sessionKey = sess.key;
    }
    if (!sessionKey && evt.threadId) {
      sessionKey = db.findSessionKeyBySubagentExternalId(ownerStr, evt.threadId) || "";
    }
    if (!sessionKey) return;
    handleSubagentEvent(sessionKey, ownerStr, evt);
  }

  function resolveSessionAttachments(owner, rawAttachments = []) {
    const resolvedFiles = [];
    const mediaEntries = [];
    const engineAttachments = [];

    if (!Array.isArray(rawAttachments)) {
      return { resolvedFiles, mediaEntries, engineAttachments };
    }

    const ownerDir = path.join(userBase, String(owner));
    for (const att of rawAttachments) {
      if (!att || typeof att !== "object") continue;
      let absPath = "";
      if (typeof att.absPath === "string" && path.isAbsolute(att.absPath)) {
        absPath = att.absPath;
      } else if (typeof att.relPath === "string" && att.relPath) {
        const cleanRel = att.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
        const candidate = path.resolve(ownerDir, cleanRel);
        const relCheck = path.relative(ownerDir, candidate);
        if (!relCheck.startsWith("..") && !path.isAbsolute(relCheck)) {
          absPath = candidate;
        }
      }
      if (!absPath) continue;
      const reg = mediaStore.registerFile(owner, "main", absPath, {
        filename: att.name || path.basename(absPath),
        mime: att.mime || "",
      });
      if (reg) {
        resolvedFiles.push({
          absPath,
          name: reg.name,
          mime: reg.mime,
          kind: reg.kind,
          size: reg.size,
          token: reg.token,
          url: reg.url,
          downloadUrl: reg.downloadUrl,
        });
        const entry = mediaStore.getForOwner(reg.token, owner);
        if (entry) mediaEntries.push(entry);
        engineAttachments.push({
          absPath: entry?.realPath || absPath,
          name: reg.name,
          mime: reg.mime,
        });
      }
    }

    return { resolvedFiles, mediaEntries, engineAttachments };
  }

  function isSubpath(parentDir, childPath) {
    if (!parentDir || !childPath) return false;
    try {
      const pReal = fs.realpathSync(parentDir);
      const cReal = fs.realpathSync(childPath);
      const rel = path.relative(pReal, cReal);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  function stageGeneratedMediaFile(owner, session, rawPath, mounts, { trustedEngineOutput = false } = {}) {
    if (!rawPath || typeof rawPath !== "string") return null;
    const expanded = rawPath.trim().startsWith("~/")
      ? path.join(os.homedir(), rawPath.trim().slice(2))
      : rawPath.trim();
    const hostCandidate = hostFilePath(mounts, expanded);
    if (!hostCandidate) return null;

    // Fast path: already accepted inside owner's allowed roots
    const direct = mediaStore.registerFile(owner, "main", hostCandidate);
    if (direct) return direct;

    // Copy engine-generated images (Codex ~/.codex/generated_images or AGY ~/.gemini/antigravity-cli/brain)
    // into this owner's isolated generated/ directory so mediaStore & Telegram can serve them safely
    // without ever exposing shared engine directories across users.
    let realSrc;
    let stat;
    try {
      realSrc = fs.realpathSync(hostCandidate);
      stat = fs.statSync(realSrc);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > 50 * 1024 * 1024) return null;

    const codexGenRoot = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "generated_images");
    const agyBrainRoot = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
    const threadId = String(session?.engineThreadId || "").trim();
    const safeThreadId = /^[a-z0-9][a-z0-9._-]{3,120}$/i.test(threadId) ? threadId : "";

    const allowedEngineSrc =
      (trustedEngineOutput && (isSubpath(codexGenRoot, realSrc) || isSubpath(agyBrainRoot, realSrc))) ||
      (safeThreadId &&
        (isSubpath(path.join(codexGenRoot, safeThreadId), realSrc) ||
          isSubpath(path.join(agyBrainRoot, safeThreadId), realSrc)));
    if (!allowedEngineSrc) return null;

    try {
      const genDir = path.join(userBase, String(owner), "generated");
      fs.mkdirSync(genDir, { recursive: true, mode: 0o700 });
      const origBase = path.basename(realSrc).replace(/[^a-zA-Z0-9._-]/g, "_") || "image.png";
      const hashPrefix = crypto.createHash("sha256").update(realSrc).digest("hex").slice(0, 10);
      const destName = origBase.startsWith(`${hashPrefix}-`) ? origBase : `${hashPrefix}-${origBase}`;
      const destPath = path.join(genDir, destName);
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(realSrc, destPath);
        try {
          fs.chmodSync(destPath, 0o600);
        } catch {}
      }
      return mediaStore.registerFile(owner, "main", destPath, { filename: origBase });
    } catch {
      return null;
    }
  }

  function collectAssistantMedia(owner, session, rawText, diffs = [], generatedPaths = [], mounts, received = null) {
    const stripped = stripMediaDirectives(String(rawText || ""));
    let cleanText = stripped.cleanText;
    const mdRefs = extractMarkdownMediaRefs(cleanText);

    const candidates = [];
    const seenRaw = new Set();
    const pushCandidate = (p, opts = {}) => {
      const s = String(p || "").trim();
      if (!s) return;
      const key = `${opts.trustedEngineOutput ? "1" : "0"}:${s}`;
      if (seenRaw.has(key)) return;
      seenRaw.add(key);
      candidates.push({ path: s, ...opts });
    };

    for (const p of generatedPaths || []) pushCandidate(p, { trustedEngineOutput: true });
    for (const p of stripped.paths || []) pushCandidate(p, { trustedEngineOutput: false });
    for (const ref of mdRefs) pushCandidate(ref.path, { trustedEngineOutput: false, fromMarkdownImage: ref.isImage });

    // Also surface newly created markdown/image artifacts on VM disk
    for (const d of diffs) {
      if (d?.path && path.isAbsolute(d.path) && /\.(?:png|jpe?g|webp|gif|svg|pdf|md)$/i.test(d.path)) {
        pushCandidate(d.path, { trustedEngineOutput: false });
      }
    }

    const files = [];
    const artifacts = [];
    const mediaEntries = [];
    const seenTokens = new Set();
    const seenContentHashes = new Set();
    const resolvedMdImagePaths = new Set();

    for (const cand of candidates) {
      if (received && !received.has(cand.path)) continue;
      const reg = stageGeneratedMediaFile(owner, session, received?.get(cand.path) || cand.path, mounts, {
        trustedEngineOutput: Boolean(cand.trustedEngineOutput),
      });
      if (!reg) continue;
      if (cand.fromMarkdownImage) resolvedMdImagePaths.add(cand.path);
      if (seenTokens.has(reg.token)) continue;
      seenTokens.add(reg.token);

      const entry = mediaStore.getForOwner(reg.token, owner);
      if (entry?.realPath && entry.size > 0 && entry.size <= 15 * 1024 * 1024) {
        try {
          const contentHash = crypto.createHash("sha256").update(fs.readFileSync(entry.realPath)).digest("hex");
          if (seenContentHashes.has(contentHash)) continue;
          seenContentHashes.add(contentHash);
        } catch {}
      }
      if (/\.(?:md|markdown)$/i.test(reg.name)) {
        artifacts.push({
          name: reg.name,
          path: entry?.realPath || cand.path,
          url: reg.url,
          downloadUrl: reg.downloadUrl,
        });
        if (entry) mediaEntries.push(entry);
      } else {
        files.push({
          absPath: entry?.realPath || cand.path,
          name: reg.name,
          mime: reg.mime,
          kind: reg.kind,
          size: reg.size,
          token: reg.token,
          url: reg.url,
          downloadUrl: reg.downloadUrl,
        });
        if (entry) mediaEntries.push(entry);
      }
      storageArtifacts
        .recordLocalArtifact?.(owner, "main", {
          absPath: entry?.realPath || cand.path,
          sessionKey: session.key,
          sessionTitle: session.title,
        })
        ?.catch?.(() => {});
    }

    if (resolvedMdImagePaths.size > 0) {
      cleanText = stripResolvedMarkdownImages(cleanText, resolvedMdImagePaths);
    }

    return { cleanText, files, artifacts, mediaEntries };
  }

  function compactionText(before, after) {
    const tokens = (n) => Number.isSafeInteger(n) ? n.toLocaleString("ru-RU") + " ток." : "нет замера";
    return `контекст сжат · до: ${tokens(before)} → после: ${tokens(after)}`;
  }

  function saveTokenUsage(session, { contextUsed, contextLimit, inputTokens, outputTokens }) {
    const updated = db.patchSession(session.key, session.owner, {
      contextUsed, contextLimit, addInputTokens: inputTokens, addOutputTokens: outputTokens, touchUpdatedAt: false,
    });
    if (updated) eventBus.broadcast(session.owner, "sessions", {
      action: "context_usage", sessionKey: session.key, contextUsed: updated.contextUsed,
      contextLimit: updated.contextLimit, contextMeasuredAt: updated.contextMeasuredAt,
    });
  }

  function ensureEngineAccess(session, owner) {
    const allowed = opts.nodes
      ? opts.nodes.lookup(owner, session.nodeId).engines.includes(session.engine)
      : session.engine === "agy" ? adminService.hasAgyAccess(owner) : (adminService.hasCodexAccess?.(owner) ?? true);
    if (!allowed) throw Object.assign(new Error("нет доступа к движку"), { status: 403 });
  }

  async function getContextUsage(sessionKey, owner, verify = false) {
    const session = db.getSession(sessionKey, owner);
    if (!session) throw Object.assign(new Error("диалог не найден"), { status: 404 });
    ensureEngineAccess(session, owner);
    const snapshot = (s) => {
      const run = activeRuns.get(sessionKey);
      if (!s || (run && !run.hasUsage)) return { contextUsed: null, contextLimit: 0, pending: Boolean(run) };
      if (!s.engineThreadId) return { contextUsed: 0, contextLimit: 0 };
      return { contextUsed: s.contextMeasuredAt ? s.contextUsed : null, contextLimit: s.contextLimit };
    };
    if (activeRuns.has(sessionKey) || !session.engineThreadId || (!verify && session.contextMeasuredAt)) {
      return snapshot(session);
    }
    if (contextReads.has(sessionKey)) return contextReads.get(sessionKey);
    const read = (async () => {
      const leaseId = `ctx_${crypto.randomBytes(12).toString("hex")}`;
      const endMeta = beginMetaOp(sessionKey);
      let usage = null;
      try {
        const workspaceEnv = resolveExecutionWorkspace({
          session, userBase, pcWorkspaceProxy, pcApiUrl: opts.pcApiUrl, isAdmin: adminService.isAdmin(owner), allowVm: hasVmAccess(owner),
          availableWorkspaces: opts.workspaces?.list?.(owner) || null,
          tokenLease: { leaseId, requireActiveTurn: true },
        });
        usage = await getEngine(session).readContextUsage({ session, workspaceEnv }).catch(() => null);
      } finally {
        endMeta();
        pcWorkspaceProxy?.revokeLease?.(leaseId);
      }
      const current = db.getSession(sessionKey, owner);
      if (!current || activeRuns.has(sessionKey) || current.engineThreadId !== session.engineThreadId ||
          current.model !== session.model || current.thinkingLevel !== session.thinkingLevel ||
          current.updatedAt !== session.updatedAt || current.contextMeasuredAt !== session.contextMeasuredAt ||
          current.contextInvalidatedAt !== session.contextInvalidatedAt) {
        return snapshot(current);
      }
      // The rollout writer can lag behind a live engine notification for the same thread.
      if (usage?.reportedAt && usage.reportedAt < Math.max(current.contextMeasuredAt, current.contextInvalidatedAt)) {
        return snapshot(current);
      }
      if (!usage) return { contextUsed: null, contextLimit: 0 };
      if (!current.contextMeasuredAt || current.contextUsed !== usage.contextUsed || current.contextLimit !== usage.contextLimit) {
        saveTokenUsage(current, usage);
      }
      return usage;
    })();
    contextReads.set(sessionKey, read);
    try {
      return await read;
    } finally {
      contextReads.delete(sessionKey);
    }
  }

  function describeQueued(request) {
    if (request.origin?.source === "wait" || request.origin?.source === "event") {
      return {
        text: String(request.origin?.label || (request.origin?.source === "event" ? "событие…" : "событие ожидания…")),
        files: [],
        attachments: [],
        isWaitWakeup: true,
      };
    }
    const { resolvedFiles } = resolveSessionAttachments(request.owner, request.attachments);
    const root = path.join(userBase, request.owner);
    const files = resolvedFiles.map(({ absPath, ...file }) => {
      const rel = path.relative(root, absPath);
      return { ...file, id: file.token, relPath: rel.startsWith("..") || path.isAbsolute(rel) ? "" : rel.split(path.sep).join("/") };
    });
    return { text: request.text, files, attachments: files };
  }

  function available(session, running) {
    if (opts.nodes?.updates?.blocked(session.nodeId)) return false;
    if (session.nodeId && session.owner != null && opts.nodes?.inspect) {
      const node = opts.nodes.inspect(String(session.owner), session.nodeId);
      if (node && !node.online) return false;
    }
    const limits = opts.nodes?.access?.concurrency(session.nodeId, session.engine);
    const ceiling = session.engine === "agy"
      ? opts.nodes?.agyCeiling?.(session.nodeId) ?? (agyEngine?.reserveTurn ? agyEngine.maxConcurrency || 1 : Infinity)
      : Infinity;
    return roomKind(session, running, limits, ceiling);
  }
  const pool = createTurnPool(available);
  opts.nodes?.access?.onLimitChange(pool.dispatch);

  function describeQueueReason(req, { index = 0 } = {}) {
    if (index > 0) return "queued_behind";
    if (draining || queuedTurns.isPaused()) return "server_restarting";
    const session = db.getSession(req.sessionKey, req.owner);
    if (!session) return "chat_busy";
    if (opts.nodes?.updates?.blocked(session.nodeId)) {
      const phase = opts.nodes.updates.status?.(session.nodeId)?.phase;
      return phase === "offline" ? "node_offline" : "node_updating";
    }
    if (session.nodeId && opts.nodes?.inspect) {
      const node = opts.nodes.inspect(String(req.owner), session.nodeId);
      if (node && !node.online) return "node_offline";
    }
    const live = activeRuns.get(session.key);
    if (live) {
      return live.status === "сжатие контекста…" ? "compacting" : "chat_busy";
    }
    if (pool.isPending(session.key)) {
      return pool.isRunning(session.key) ? "chat_busy" : "concurrency_limit";
    }
    if (pool.isRunning(session.key)) return "starting";
    return pool.canClaim(session) ? "starting" : "concurrency_limit";
  }

  const queuedTurns = createQueuedTurns({
    db,
    start: beginTurn,
    describe: describeQueued,
    describeReason: describeQueueReason,
    async reserve(req, controller, start) {
      const session = db.getSession(req.sessionKey, req.owner);
      if (!session) throw new Error("сессия не найдена");
      return pool.reserve(session, controller.signal, () => {
        if (session.nodeId === "nd1" && session.engine === "agy" && agyEngine?.reserveTurn) {
          return agyEngine.reserveTurn(controller, start, session.key, true);
        }
        return Promise.resolve().then(() => start(null));
      });
    },
    notify: ({ owner, sessionKey }) => eventBus.broadcast(owner, "sessions", { action: "queue_changed", sessionKey }),
    onActivity: notifyBusy,
    onIdle: notifyIfIdle,
    onCancel: (req) => {
      chatWaits.onTurnFinished(req.sessionKey, req.owner, {
        status: "aborted",
        result: { errorMessage: "Ход в целевом диалоге был отменён в очереди." },
      });
    },
  });

  function notifyNodeQueued(nodeId) {
    queuedTurns.notifyAll((req) => {
      const session = db.getSession(req.sessionKey, req.owner);
      return Boolean(session && session.nodeId === nodeId);
    });
  }
  opts.nodes?.updates?.bind(pool, notifyNodeQueued);
  opts.nodes?.onLinkChange?.((nodeId) => {
    pool.dispatch();
    notifyNodeQueued(nodeId);
  });

  const chatWaits = createChatWaits({
    db,
    isSessionBusy: (sk, own) =>
      activeRuns.has(String(sk)) || queuedTurns.getPending(String(sk), String(own)).length > 0,
    hasActiveRun: (sk) => activeRuns.has(String(sk)),
    getSessionLiveStatus: (sk) => activeRuns.get(String(sk))?.status || "",
    startWakeupTurn: (req) => startTurn(req),
    notify: (own, sk, items) => {
      eventBus.broadcast(String(own), "waits", { sessionKey: String(sk), items });
      eventBus.broadcast(String(own), "sessions", {
        action: "waits_changed",
        sessionKey: String(sk),
        activeWaitsCount: items.length,
      });
    },
    ...(opts.clock ? { clock: opts.clock } : {}),
  });

  const chatEvents = createChatEvents({
    db,
    hasActiveRun: (sk) => activeRuns.has(String(sk)),
    startWakeupTurn: (req) => startTurn(req),
    notify: (own, sk, items) => {
      eventBus.broadcast(String(own), "events", { sessionKey: String(sk), items });
    },
    ...(opts.clock ? { clock: opts.clock } : {}),
  });

  function startTurn(request) {
    const owner = String(request.owner);
    const session = db.getSession(request.sessionKey, owner);
    if (!session) {
      throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
    }
    const updating = opts.nodes?.updates?.blocked(session.nodeId);
    if (updating) opts.nodes.lookup(owner, session.nodeId);
    else getEngine(session);
    const isAgy = session.engine === "agy";
    if (!opts.nodes) ensureEngineAccess(session, owner);

    const shouldQueueForDrain = draining || updating;
    const shouldQueueForAgy = isAgy && session.nodeId === "nd1" && Boolean(agyEngine.reserveTurn);
    const hasPendingQueued = queuedTurns.getPending(session.key, owner).length > 0;

    if (!shouldQueueForDrain && !shouldQueueForAgy && !hasPendingQueued) {
      if (activeRuns.has(session.key)) {
        throw Object.assign(new Error("В этом диалоге уже выполняется ход"), { status: 409 });
      }
      const release = pool.claim(session);
      if (release) {
        try {
          const started = beginTurn(request);
          started.completionPromise.then(release, release);
          return started;
        } catch (error) {
          release();
          throw error;
        }
      }
    }

    if (shouldQueueForDrain && request.origin?.source === "agent" && request.waitForReply) {
      throw Object.assign(
        new Error("Сервер завершает текущие задачи перед перезапуском — повтори запрос после перезапуска"),
        { status: 503 },
      );
    }

    if (request.compactFromMenu && !shouldQueueForDrain) {
      if (queuedTurns.list(session.key, owner).length) {
        throw Object.assign(new Error("в диалоге есть сообщения в очереди"), { status: 409 });
      }
      if (activeRuns.has(session.key)) throw Object.assign(new Error("диалог занят"), { status: 409 });
    }
    if (!shouldQueueForDrain && !["web", "wait"].includes(request.origin?.source) && activeRuns.has(session.key)) {
      throw Object.assign(new Error("В этом диалоге уже выполняется ход"), { status: 409 });
    }
    const text = String(request.text || "").trim();
    if (!text && !resolveSessionAttachments(owner, request.attachments).engineAttachments.length) {
      throw Object.assign(new Error("Пустое сообщение"), { status: 400 });
    }
    const isCompactCmd =
      request.compactFromMenu ||
      (text === "/compact" && !request.attachments?.length && request.origin?.source !== "agent");
    if (isCompactCmd && !session.engineThreadId) {
      throw Object.assign(new Error("пока нечего сжимать"), { status: 409 });
    }
    if (!isCompactCmd && userLimits) {
      userLimits.checkTurnAllowed(owner, {
        engine: session.engine,
        model: session.model,
        thinkingLevel: request.thinkingOverride || session.thinkingLevel,
      });
    }
    return queuedTurns.enqueue({ ...request, owner, text, engine: session.engine });
  }

  function beginTurn({
    sessionKey,
    owner,
    text = "",
    attachments = [],
    thinkingOverride = "",
    approvalClient = "",
    mcpApprovalClient = approvalClient,
    clientId = "",
    clientDeviceId = "",
    origin = { source: "web" },
    inboundTgMessageId = 0,
    compactFromMenu = false,
    skipUserMessage = false,
    agentHopDepth = 0,
    agentChain = null,
  }, reservation, queuedId) {
    const ownerStr = String(owner);
    let session = db.getSession(sessionKey, ownerStr);
    if (!session) {
      throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
    }
    const engine = getEngine(session);
    opts.nodes?.checkWorkspace(session.nodeId, session.workspace);
    if (!opts.nodes) ensureEngineAccess(session, ownerStr);
    if (activeRuns.has(session.key)) {
      throw Object.assign(new Error("В этом диалоге уже выполняется ход"), { status: 409 });
    }

    const { resolvedFiles, mediaEntries: userMediaEntries, engineAttachments } =
      resolveSessionAttachments(ownerStr, attachments);

    const cleanUserText = String(text || "").trim();
    if (!cleanUserText && !engineAttachments.length) {
      throw Object.assign(new Error("Пустое сообщение"), { status: 400 });
    }

    const compact = compactFromMenu || (origin?.source !== "agent" && cleanUserText === "/compact" && !engineAttachments.length);
    if (compact && !session.engineThreadId) {
      throw Object.assign(new Error("пока нечего сжимать"), { status: 409 });
    }

    const effectiveThinking = thinkingOverride || session.thinkingLevel;
    if (!compact && userLimits) {
      userLimits.checkTurnAllowed(ownerStr, {
        engine: session.engine,
        model: session.model,
        thinkingLevel: effectiveThinking,
      });
    }

    if (thinkingOverride && thinkingOverride !== session.thinkingLevel) {
      session = db.patchSession(session.key, ownerStr, {
        thinkingLevel: thinkingOverride,
        touchUpdatedAt: false,
      });
    }

    // A queued turn reaches this point only after it owns the process slot.
    const recentMessagesPrior =
      session.engine === "agy" ? db.listMessages(session.key, { limit: 24 }) : [];

    const omitUserMsg = Boolean(compactFromMenu || skipUserMessage || origin?.source === "wait" || origin?.source === "event");
    const userMsg = omitUserMsg ? null : db.appendMessage({
      sessionKey: session.key,
      owner: ownerStr,
      role: "user",
      text: cleanUserText,
      model: session.model,
      thinkingLevel: session.thinkingLevel,
      files: resolvedFiles,
      origin,
      status: "complete",
    });

    if (queuedId && userMsg && origin?.source === "agent" && origin.sessionKey) {
      db.setAgentReadCursor(ownerStr, origin.sessionKey, session.chatRef, userMsg.seq);
    }

    const hasTg = session.tgThreadId !== null && session.tgThreadId !== undefined && Number(session.tgThreadId) >= 0;
    if (userMsg && inboundTgMessageId > 0 && hasTg) {
      db.recordTgLink({
        entryId: userMsg.entryId,
        sessionKey: session.key,
        owner: ownerStr,
        tgThreadId: session.tgThreadId,
        tgMessageId: inboundTgMessageId,
        direction: "inbound",
      });
    } else if (userMsg && session.tgMirrorEnabled && hasTg) {
      telegramBridge
        .mirrorMessageAsync(session.key, ownerStr, userMsg, { mediaEntries: userMediaEntries })
        .catch(() => {});
    }

    const runId = queuedId || `run_${crypto.randomBytes(8).toString("hex")}`;
    const assistantPlaceholder = db.appendMessage({
      sessionKey: session.key,
      owner: ownerStr,
      role: compact ? "system" : "assistant",
      kind: compact ? "compaction" : "chat",
      text: compact ? "сжатие контекста…" : "",
      model: session.model,
      thinkingLevel: session.thinkingLevel,
      status: "streaming",
    });

    function quotaNotice(error) {
      const exhausted = /\bquota (?:has been )?(?:reached|exceeded|exhausted)|\b(?:usage|rate|session|weekly|daily|plan)[ _-]limit[ _-](?:reached|exceeded|exhausted)|\bhit your (?:\w+ )?limit\b|(?:исчерпана|закончилась) квота|квота исчерпана/i;
      if (!error || !exhausted.test(error)) return null;
      return { role: "system", kind: "quota", text: error, status: "error" };
    }

    const MAX_MCP_RELOADS = 3;
    const initialContextUsed = Number(session.contextUsed || 0);
    const liveRun = {
      runId,
      approvalClient,
      mcpApprovalClient,
      clientId,
      owner: ownerStr,
      sessionKey: session.key,
      nodeId: session.nodeId,
      engine: session.engine,
      assistantEntryId: assistantPlaceholder.entryId,
      startedAt: Date.now(),
      status: compact ? "сжатие контекста…" : "запуск…",
      text: "",
      rawText: "",
      committedPrefixLen: 0,
      committedPrefixText: "",
      committedAnyPrefix: false,
      tools: [],
      steps: [],
      pendingQuestion: null,
      pendingMcpRequest: null,
      peakContextUsed: initialContextUsed,
      runInputTokens: 0,
      runOutputTokens: 0,
      execCount: 0,
      agentHopDepth: Math.max(0, Number(agentHopDepth) || 0),
      agentChain: Array.isArray(agentChain) ? [...agentChain] : [session.key],
      pendingMcpReload: [],
      pendingMcpReloadNote: "",
      mcpReloadCount: 0,
      externalDiffs: [],
      abortRequested: false,
      restartingMcp: false,
      registeredWait: false,
      scheduleMcpReload(name, opts = null) {
        if (compact || this.abortRequested || this.mcpReloadCount >= MAX_MCP_RELOADS) return false;
        const label = String(name || "").trim();
        if (label && !this.pendingMcpReload.includes(label)) this.pendingMcpReload.push(label);
        if (opts && typeof opts.note === "string" && opts.note.trim()) {
          this.pendingMcpReloadNote = opts.note.trim().slice(0, 400);
        }
        return true;
      },
    };
    activeRuns.set(session.key, liveRun);
    settlingRuns += 1;
    notifyBusy();
    if (!compact) {
      saveTokenUsage(session, { contextUsed: null });
      userLimits?.recordTurnStart({
        runId,
        owner: ownerStr,
        sessionKey: session.key,
        nodeId: session.nodeId || "nd1",
        engine: session.engine,
        model: session.model,
        thinkingLevel: session.thinkingLevel,
        source: origin?.source || "web",
        contextUsed: initialContextUsed,
      });
    }

    eventBus.broadcast(ownerStr, "sessions", {
      action: "sent",
      sessionKey: session.key,
      runId,
    });
    eventBus.broadcast(ownerStr, "status", {
      sessionKey: session.key,
      runId,
      text: liveRun.status,
    });

    // 2. Execute turn asynchronously in background
    const completionPromise = (async () => {
      const activeHints = [];
      if (!compact && origin?.source !== "wait") {
        const waitsHint = chatWaits.formatActiveHint(session.key, ownerStr);
        if (waitsHint) activeHints.push(waitsHint);
      }
      if (!compact && origin?.source !== "event") {
        const eventsHint = chatEvents.formatActiveHint(session.key, ownerStr);
        if (eventsHint) activeHints.push(eventsHint);
      }
      const activeWaitsHint = activeHints.join("\n");
      const basePromptText =
        origin?.source === "agent"
          ? `[Сообщение от @kurisu из соседнего диалога${origin.sessionTitle ? ` «${origin.sessionTitle}»` : ""}${origin.chatRef ? ` (${origin.chatRef})` : ""}]\n\n${cleanUserText}`
          : cleanUserText;
      const promptTextForEngine = activeWaitsHint
        ? `${activeWaitsHint}\n\n${basePromptText}`
        : basePromptText;

      const feedback = compact ? null : telegramBridge.startTurnFeedback(session, inboundTgMessageId);
      let compactBefore = session.contextUsed;
      let compactUsage = null;
      let finishedStatus = "error";
      let finishedResult = null;
      let workspaceEnv = null;
      let currentLeaseId = "";
      function releaseTurnLease({ allowDefer = false } = {}) {
        if (!currentLeaseId) return;
        const leaseToRevoke = currentLeaseId;
        currentLeaseId = "";
        if (allowDefer) {
          const isLocalAgy = session.engine === "agy" && (!session.nodeId || session.nodeId === "nd1");
          const deferred = isLocalAgy && typeof agyEngine?.deferTurnCleanup === "function"
            ? agyEngine.deferTurnCleanup(session.key, () => pcWorkspaceProxy?.revokeLease?.(leaseToRevoke))
            : false;
          if (deferred) return;
        }
        pcWorkspaceProxy?.revokeLease?.(leaseToRevoke);
      }
      try {
        async function refreshTurnWorkspace() {
          releaseTurnLease({ allowDefer: false });
          currentLeaseId = `turn_${crypto.randomBytes(12).toString("hex")}`;
          const hasPc = workspaceItems(session.workspace).some(item => item.mode === "pc");
        const [numberedDevices, sessionMcps] = await Promise.all([
          hasPc && opts.getNumberedDevices ? opts.getNumberedDevices(ownerStr).catch(() => []) : null,
          session.mcps?.length && pcWorkspaceProxy?.resolveSessionMcps
            ? pcWorkspaceProxy.resolveSessionMcps(ownerStr, session.mcps, session.key).catch(() => null)
            : null,
        ]);
        workspaceEnv = resolveExecutionWorkspace({
          session, userBase, pcWorkspaceProxy, pcApiUrl: opts.pcApiUrl,
          sessionMcps, numberedDevices,
          disabledBuiltinMcps: db.getDisabledBuiltinMcps?.(ownerStr) || null,
          availableWorkspaces: opts.workspaces?.list?.(ownerStr) || null,
          clientDeviceId,
          tokenLease: { leaseId: currentLeaseId, requireActiveTurn: true },
        });
        // Engines may cache tools/list across turns. Keep the compact catalog in sync.
        if (!compact && workspaceEnv.mcpAmadeus && opts.mcpAccess) {
          const lookup = opts.mcpAccess(
            { purpose: "legacy-chat", owner: ownerStr, sessionKey: session.key },
            { action: "list_mcps", snapshot: true }
          ).catch(() => null);
          // Never hold up a chat turn for the relay's full connection timeout.
          let timer;
          const catalog = await Promise.race([
            lookup, new Promise(resolve => { timer = setTimeout(resolve, 900); }),
          ]);
          clearTimeout(timer);
          if (catalog?.ok) {
            workspaceEnv.mcpCatalog = catalog.servers.map(({ name, description, label, connected }) =>
              [name, description, label, connected]);
          }
        }
        }
        await refreshTurnWorkspace();
        let introWords = "";
        if (!compact && session.readIntroWords && session.projectId && db.beginProjectVisit(session.key, session.projectId)) {
          const project = opts.projectsStore.getForOwner(session.projectId, ownerStr);
          const isSubchat = Boolean(db.getSessionBranch?.(ownerStr, session.key)?.parentKey);
          introWords = resolveProjectIntroWords(project, { isSubchat });
        }
        let lastPromptContext = db.getPromptContext(session.key);
        const mergedTools = [];
        const mergedExecs = [];
        let mergedDiffs = [];
        const mergedGeneratedPaths = [];
        const mergedLimitNotices = [];
        let hasReceived = false;
        const mergedReceived = new Map();
        const mergeTools = (base, extra) => {
          const out = [...base];
          for (const t of extra || []) {
            if (t && !out.includes(t)) out.push(t);
          }
          return out;
        };

        let result = null;
        const prevLimitNotices = !compact ? pendingLimitNotices.get(session.key) : null;
        if (prevLimitNotices) pendingLimitNotices.delete(session.key);
        const limitFeedback = formatLimitFeedbackForAgent(prevLimitNotices);
        const needsTransferHandoff =
          !compact && (Boolean(session.pendingTransfer) || (Boolean(session.transferredFrom) && !session.engineThreadId));
        const transferHandoff = needsTransferHandoff
          ? buildTransferredHistoryHandoff(ownerStr, session, {
              excludeEntryId: userMsg?.entryId || "",
              beforeSeq: Number(userMsg?.seq || 0),
            })
          : "";
        const textPrefix = [introWords, limitFeedback, transferHandoff].filter(Boolean).join("\n\n");
        let nextText = textPrefix ? `${textPrefix}\n\n${promptTextForEngine}` : promptTextForEngine;
        let nextAttachments = engineAttachments;

        for (let pass = 0; ; pass++) {
          if (pass > 0) {
            session = db.getSession(session.key, ownerStr) || session;
            if (liveRun.abortRequested || reservation?.controller?.signal?.aborted) {
              result = { ...(result || {}), status: "aborted", text: "" };
              liveRun.restartingMcp = false;
              break;
            }
            await refreshTurnWorkspace();
            if (liveRun.abortRequested || reservation?.controller?.signal?.aborted) {
              result = { ...(result || {}), status: "aborted", text: "" };
              liveRun.restartingMcp = false;
              break;
            }
          }

          liveRun.restartingMcp = false;
          const passResult = await engine.runTurn({
          poolReserved: session.engine === "agy",
          session,
          text: nextText,
          compact,
          attachments: nextAttachments,
          recentMessages: pass === 0 && !transferHandoff ? recentMessagesPrior : [],
          previousPromptContext: lastPromptContext,
          onPromptContext: (promptContext) => {
            lastPromptContext = promptContext;
            db.updateMessage(assistantPlaceholder.entryId, { promptContext });
          },
          promptTemplates: db.getPromptTemplates(ownerStr),
          workspaceEnv,
          onThreadReady: ({ engineThreadId, engineCwd }) => {
            if (
              engineThreadId &&
              (engineThreadId !== session.engineThreadId || engineCwd !== session.engineCwd || session.pendingTransfer)
            ) {
              session =
                db.patchSession(session.key, ownerStr, {
                  engineThreadId,
                  engineCwd,
                  ...(session.pendingTransfer ? { pendingTransfer: null } : {}),
                  touchUpdatedAt: false,
                }) || session;
            }
          },
          onDelta: (deltaText) => {
            if (compact) return;
            liveRun.rawText = deltaText;
            const visible = stripCommittedPrefix(liveRun, deltaText);
            feedback?.writing(visible);
            liveRun.text = visible;
            liveRun.status = "пишет…";
            eventBus.broadcast(ownerStr, "chat", {
              sessionKey: session.key,
              runId,
              state: "delta",
              message: visible,
            });
          },
          onStatus: (statusText) => {
            if (compact) return;
            liveRun.status = statusText;
            eventBus.broadcast(ownerStr, "status", {
              sessionKey: session.key,
              runId,
              text: statusText,
            });
          },
          onSteps: (steps) => {
            db.updateMessage(assistantPlaceholder.entryId, { steps });
            liveRun.steps = steps;
            eventBus.broadcast(ownerStr, "steps", {
              sessionKey: session.key,
              runId,
              steps,
            });
          },
          onSubagentEvent: (evt) => {
            handleSubagentEvent(session.key, ownerStr, evt);
          },
          onTool: (toolName) => {
            feedback?.tool(toolName);
            if (!liveRun.tools.includes(toolName)) {
              liveRun.tools.push(toolName);
            }
            eventBus.broadcast(ownerStr, "tool", {
              sessionKey: session.key,
              runId,
              data: { name: toolName },
            });
          },
          onQuestion: (questionPayload) => {
            feedback?.question();
            liveRun.pendingQuestion = questionPayload;
            eventBus.broadcast(ownerStr, "question", {
              sessionKey: session.key,
              runId,
              question: questionPayload,
            });
          },
          onContextBefore: (used) => { compactBefore = used; },
          onTokenUsage: (usage) => {
            if (compact) compactUsage = usage;
            else {
              liveRun.hasUsage = true;
              if (Number(usage?.contextUsed) > liveRun.peakContextUsed) {
                liveRun.peakContextUsed = Number(usage.contextUsed);
              }
              if (Number(usage?.inputTokens) > 0) liveRun.runInputTokens += Number(usage.inputTokens);
              if (Number(usage?.outputTokens) > 0) liveRun.runOutputTokens += Number(usage.outputTokens);
              saveTokenUsage(session, usage);
              const special = countSpecialToolCalls(liveRun.tools);
              userLimits?.updateTurnUsage({
                runId,
                engine: session.engine,
                model: session.model,
                thinkingLevel: session.thinkingLevel,
                contextUsed: liveRun.peakContextUsed,
                inputTokens: liveRun.runInputTokens,
                outputTokens: liveRun.runOutputTokens,
                toolCalls: liveRun.tools.length,
                execCalls: liveRun.execCount,
                outputChars: liveRun.text.length,
                imageCalls: special.imageCalls,
                subagentCalls: special.subagentCalls,
              });
            }
          },
          onCompaction: ({ before, after }) => {
            if (compact) return;
            if (after == null) {
              liveRun.hasUsage = false;
              saveTokenUsage(session, { contextUsed: null });
            }
            db.appendMessage({ sessionKey: session.key, owner: ownerStr, role: "system",
              kind: "compaction", text: compactionText(before, after) });
            eventBus.broadcast(ownerStr, "sessions", { action: "compacted", sessionKey: session.key });
          },
          onCheckpoint: ({ text: cpText, tools, execs, diffs }) => {
            if (compact) return;
            execs = Array.isArray(execs) ? [...mergedExecs, ...execs] : mergedExecs;
            liveRun.execCount = execs.length;
            tools = mergeTools(mergedTools, tools);
            diffs = mergeDiffEntries([
              ...mergedDiffs,
              ...(liveRun.externalDiffs || []),
              ...(Array.isArray(diffs) ? diffs : []),
            ]);
            db.updateMessage(assistantPlaceholder.entryId, {
              text: stripCommittedPrefix(liveRun, cpText),
              tools,
              execs,
              diffs,
            });
          },
        }, reservation);

          if (passResult.engineThreadId && (passResult.engineThreadId !== session.engineThreadId || session.pendingTransfer)) {
            session =
              db.patchSession(session.key, ownerStr, {
                engineThreadId: passResult.engineThreadId,
                ...(session.pendingTransfer ? { pendingTransfer: null } : {}),
                touchUpdatedAt: false,
              }) || session;
          } else if (session.pendingTransfer && passResult.status === "complete") {
            session =
              db.patchSession(session.key, ownerStr, {
                pendingTransfer: null,
                touchUpdatedAt: false,
              }) || session;
          }
          for (const t of passResult.tools || []) {
            if (t && !mergedTools.includes(t)) mergedTools.push(t);
          }
          if (Array.isArray(passResult.execs) && passResult.execs.length) {
            mergedExecs.push(...passResult.execs);
          }
          if ((Array.isArray(passResult.diffs) && passResult.diffs.length) || liveRun.externalDiffs?.length) {
            mergedDiffs = mergeDiffEntries([
              ...mergedDiffs,
              ...(liveRun.externalDiffs || []),
              ...(Array.isArray(passResult.diffs) ? passResult.diffs : []),
            ]);
          }
          if (Array.isArray(passResult.generatedPaths) && passResult.generatedPaths.length) {
            mergedGeneratedPaths.push(...passResult.generatedPaths);
          }
          if (Array.isArray(passResult.limitNotices) && passResult.limitNotices.length) {
            for (const n of passResult.limitNotices) {
              if (n && !mergedLimitNotices.includes(n)) mergedLimitNotices.push(n);
            }
          }
          if (passResult.received instanceof Map) {
            hasReceived = true;
            for (const [k, v] of passResult.received.entries()) {
              mergedReceived.set(k, v);
            }
          }

          if (liveRun.pendingInteractionCommit) {
            await liveRun.pendingInteractionCommit;
          }

          const rawPassText = String(passResult.text || "");
          const finalPassText = stripCommittedPrefix(liveRun, rawPassText);

          result = {
            ...passResult,
            text: finalPassText,
            tools: mergedTools,
            execs: mergedExecs,
            diffs: mergedDiffs,
            generatedPaths: mergedGeneratedPaths,
            ...(hasReceived ? { received: mergedReceived } : {}),
          };

          if (
            !compact &&
            passResult.status === "complete" &&
            liveRun.pendingMcpReload.length > 0 &&
            liveRun.mcpReloadCount < MAX_MCP_RELOADS &&
            !liveRun.abortRequested &&
            !reservation?.controller?.signal?.aborted
          ) {
            const reloadedNames = liveRun.pendingMcpReload.splice(0);
            const reloadNote = liveRun.pendingMcpReloadNote || "";
            liveRun.pendingMcpReloadNote = "";
            liveRun.mcpReloadCount += 1;
            liveRun.restartingMcp = true;
            liveRun.text = "";
            liveRun.rawText = "";
            liveRun.committedPrefixLen = 0;
            liveRun.committedPrefixText = "";
            liveRun.status = `перезапуск с mcp: ${reloadedNames.join(", ")}…`;
            db.updateMessage(assistantPlaceholder.entryId, {
              text: "",
              tools: mergedTools,
              execs: mergedExecs,
              diffs: mergedDiffs,
            });
            eventBus.broadcast(ownerStr, "chat", {
              sessionKey: session.key,
              runId,
              state: "delta",
              message: "",
            });
            eventBus.broadcast(ownerStr, "status", {
              sessionKey: session.key,
              runId,
              text: liveRun.status,
            });
            nextText = reloadNote
              ? `[Система: MCP ${reloadedNames.join(", ")} обновлены/подключены к этому диалогу и их инструменты теперь доступны (${reloadNote}). Продолжи выполнение и проверку последнего запроса пользователя без повторного приветствия.]`
              : `[Система: MCP ${reloadedNames.join(", ")} подключены к этому диалогу и их инструменты теперь доступны. Продолжи выполнение последнего запроса пользователя без повторного приветствия.]`;
            nextAttachments = [];
            continue;
          }
          break;
        }

        const { cleanText, files, artifacts, mediaEntries } = compact
          ? { cleanText: "", files: [], artifacts: [], mediaEntries: [] }
          : collectAssistantMedia(ownerStr, session, result.text, result.diffs, result.generatedPaths, workspaceEnv.mounts, result.received);

        let finalText = cleanText.trim();
        const quota = result.status === "error" && quotaNotice(result.errorMessage);
        const keepPartial = quota && !compact && Boolean(
          finalText || files.length || artifacts.length || result.diffs?.length || result.execs?.length
        );
        const emptyWaitOnly =
          !compact &&
          result.status === "complete" &&
          (liveRun.registeredWait || liveRun.committedAnyPrefix) &&
          !finalText &&
          !files.length &&
          !result.diffs?.length &&
          !result.execs?.length;

        if (compact) {
          if (result.status === "complete") {
            saveTokenUsage(session, compactUsage || { contextUsed: null });
            finalText = compactionText(compactBefore, compactUsage?.contextUsed);
          } else {
            finalText = result.status === "aborted" ? "сжатие контекста остановлено" :
              `не удалось сжать контекст: ${result.errorMessage || "ошибка движка"}`;
          }
        } else if (result.status === "error") {
          const errNote = `⚠️ ${result.errorMessage || "Ошибка выполнения"}`;
          finalText = finalText ? `${finalText}\n\n${errNote}` : errNote;
        } else if (result.status === "aborted" && !finalText) {
          finalText = "_(остановлено)_";
        } else if (!emptyWaitOnly && !finalText && !files.length && !result.diffs?.length && !result.execs?.length) {
          finalText = "_(пустой ответ)_";
        }

        // ACP reports context occupancy separately from these per-message estimates.
        let estIn = 0;
        let estOut = 0;
        if (session.engine === "agy" && !compact) {
          estIn = Math.ceil(cleanUserText.length / 4);
          estOut = Math.ceil(finalText.length / 4);
          db.patchSession(session.key, ownerStr, {
            addInputTokens: estIn,
            addOutputTokens: estOut,
          });
        }

        if (!compact && userLimits) {
          const finalIn = liveRun.runInputTokens > 0 ? liveRun.runInputTokens : estIn;
          const finalOut = liveRun.runOutputTokens > 0 ? liveRun.runOutputTokens : estOut;
          const hadOutput = Boolean(
            cleanText.trim() || files.length || result.diffs?.length || result.execs?.length
          );
          const turnTools = result.tools || liveRun.tools || [];
          const genImageCount = (Array.isArray(files) ? files : []).filter((f) => String(f?.mime || "").startsWith("image/")).length;
          const special = countSpecialToolCalls(turnTools, genImageCount);
          userLimits.finishTurn({
            runId,
            engine: session.engine,
            model: session.model,
            thinkingLevel: session.thinkingLevel,
            status: result.status,
            contextUsed: liveRun.peakContextUsed,
            inputTokens: finalIn,
            outputTokens: finalOut,
            toolCalls: turnTools.length,
            execCalls: (result.execs || []).length,
            outputChars: cleanText.trim().length,
            imageCalls: special.imageCalls,
            subagentCalls: special.subagentCalls,
            hadOutput,
          });
        }

        if (!compact) {
          if (
            result.status === "error" &&
            /превышен лимит размера сообщения|переполнен буфер отправки|превышен размер сообщения/i.test(
              String(result.errorMessage || "")
            )
          ) {
            mergedLimitNotices.push(
              "Предыдущий ход завершился ошибкой из-за переполнения канала ноды (лимит 24 МБ): не передавай большие бинарные/base64-данные в аргументах bash и не генерируй десятки огромных команд/выводов подряд — пиши файлы скриптом и проверяй кратко."
            );
          }
          if (mergedLimitNotices.length) {
            recordPendingLimitNotices(session.key, mergedLimitNotices);
          }
        }

        const finishedAt = Date.now();
        let savedAssistant = null;
        if (emptyWaitOnly) {
          db.deleteMessage(assistantPlaceholder.entryId);
        } else {
          savedAssistant = db.updateMessage(assistantPlaceholder.entryId, {
            text: keepPartial ? cleanText.trim() : finalText,
            ...(quota && !keepPartial ? quota : {}),
            engineTurnId: result.engineTurnId || "",
            tools: result.tools || [],
            execs: result.execs || [],
            diffs: result.diffs || [],
            artifacts,
            files,
            status: result.status,
            createdAt: finishedAt,
          });
        }

        if (keepPartial) {
          db.appendMessage({ sessionKey: session.key, owner: ownerStr, ...quota });
          // Keep the combined failure for turn consumers and the Telegram mirror.
          savedAssistant = { ...savedAssistant, text: finalText };
        }

        const draftSettled = feedback?.finish(result.status);

        if (!emptyWaitOnly) {
          db.patchSession(session.key, ownerStr, {
            ...(result.status === "complete" || origin?.source === "telegram" || origin?.source === "agent" || origin?.source === "wait" || origin?.source === "event"
              ? { unread: true }
              : {}),
          });
        }

        finishedStatus = result.status || "complete";
        finishedResult = savedAssistant
          ? { ...savedAssistant, errorMessage: result.errorMessage || "" }
          : { status: finishedStatus, text: finalText, errorMessage: result.errorMessage || "" };

        if (session.engine === "agy") {
          const finalSubStatus = result.status === "complete" ? "done" : "stopped";
          if (db.settleRunningSubagents(session.key, finalSubStatus, { engine: "agy" }) > 0) {
            broadcastSubagents(ownerStr, session.key);
          }
        } else if (result.status !== "complete") {
          if (db.settleRunningSubagents(session.key, "stopped", { engine: session.engine }) > 0) {
            broadcastSubagents(ownerStr, session.key);
          }
        }

        activeRuns.delete(session.key);
        releaseTurnLease({ allowDefer: true });

        const sseState =
          result.status === "error"
            ? "error"
            : result.status === "aborted"
              ? "aborted"
              : "final";

        const isMutedSubchat = Boolean(db.getSessionBranch?.(ownerStr, session.key)?.muted);
        eventBus.broadcast(ownerStr, "chat", {
          sessionKey: session.key,
          runId,
          state: sseState,
          ...(quota ? { kind: "quota" } : compact ? { kind: "compaction" } : {}),
          ...(emptyWaitOnly || isMutedSubchat ? { silent: true } : {}),
          message: finalText,
          ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        });
        eventBus.broadcast(ownerStr, "sessions", {
          action: "turn_completed",
          sessionKey: session.key,
        });

        const freshSession = db.getSession(session.key, ownerStr);
        if (!compact && result.status === "complete" && freshSession?.engineThreadId && !freshSession.contextMeasuredAt) {
          getContextUsage(session.key, ownerStr).catch(() => {});
        }
        if (freshSession?.tgMirrorEnabled && freshSession.tgThreadId !== null && freshSession.tgThreadId !== undefined && savedAssistant) {
          await telegramBridge
            .mirrorMessageAsync(freshSession.key, ownerStr, savedAssistant, { mediaEntries, draftSettled })
            .catch(() => {});
        }

        return savedAssistant;
      } catch (unexpectedErr) {
        feedback?.finish("error");
        if (!compact && userLimits) {
          const special = countSpecialToolCalls(liveRun.tools);
          userLimits.finishTurn({
            runId,
            engine: session.engine,
            model: session.model,
            thinkingLevel: session.thinkingLevel,
            status: "error",
            contextUsed: liveRun.peakContextUsed,
            inputTokens: liveRun.runInputTokens,
            outputTokens: liveRun.runOutputTokens,
            toolCalls: liveRun.tools.length,
            execCalls: liveRun.execCount,
            outputChars: liveRun.text.length,
            imageCalls: special.imageCalls,
            subagentCalls: special.subagentCalls,
            hadOutput: Boolean(liveRun.text.trim()),
          });
        }
        const errMsgStr = String(unexpectedErr?.message || "");
        if (
          !compact &&
          /превышен лимит размера сообщения|переполнен буфер отправки|превышен размер сообщения/i.test(errMsgStr)
        ) {
          recordPendingLimitNotices(session.key, [
            "Предыдущий ход оборвался из-за переполнения канала ноды (лимит 24 МБ): не передавай большие бинарные/base64-данные в аргументах bash и не генерируй десятки огромных команд/выводов подряд — пиши файлы скриптом и проверяй кратко.",
          ]);
        }
        const errText = `${compact ? "не удалось сжать контекст:" : "⚠️"} ${unexpectedErr?.message || "внутренняя ошибка хода"}`;
        const quota = quotaNotice(unexpectedErr?.message);
        const failed = db.updateMessage(assistantPlaceholder.entryId, {
          text: errText,
          ...quota,
          status: "error",
          createdAt: Date.now(),
        });
        if (db.settleRunningSubagents(session.key, "stopped") > 0) {
          broadcastSubagents(ownerStr, session.key);
        }
        activeRuns.delete(session.key);
        eventBus.broadcast(ownerStr, "chat", {
          sessionKey: session.key,
          runId,
          state: "error",
          ...(quota ? { kind: "quota" } : {}),
          message: quota?.text || errText,
          errorMessage: unexpectedErr?.message || "Внутренняя ошибка",
        });
        if (compact && session.tgMirrorEnabled && failed) {
          await telegramBridge.mirrorMessageAsync(session.key, ownerStr, failed).catch(() => {});
        }
        finishedStatus = "error";
        finishedResult = { status: "error", text: errText, errorMessage: unexpectedErr?.message || "Внутренняя ошибка" };
        return failed || { status: "error", text: errText };
      } finally {
        if (activeRuns.get(session.key) === liveRun) activeRuns.delete(session.key);
        releaseTurnLease({ allowDefer: false });
        settlingRuns = Math.max(0, settlingRuns - 1);
        notifyIfIdle();
        try {
          chatWaits.onTurnFinished(session.key, ownerStr, {
            status: finishedStatus,
            result: finishedResult,
          });
        } catch {}
        try {
          chatEvents.onTurnFinished(session.key, ownerStr);
        } catch {}
      }
    })();

    liveRun.completionPromise = completionPromise;

    return {
      runId,
      engine: session.engine,
      userMessage: userMsg,
      assistantEntryId: assistantPlaceholder.entryId,
      completionPromise,
    };
  }

  function hasWaitCycle(fromKey, targetKey) {
    if (!fromKey || !targetKey) return false;
    if (fromKey === targetKey) return true;
    const visited = new Set();
    const stack = [targetKey];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === fromKey) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nextMap = waitEdges.get(cur);
      if (nextMap) {
        for (const nextKey of nextMap.keys()) {
          if (!visited.has(nextKey)) stack.push(nextKey);
        }
      }
    }
    return false;
  }

  function wouldDeadlockSlots(callerKey, targetSession) {
    if (!targetSession || activeRuns.has(targetSession.key)) return false;
    const blocked = [...activeRuns.values()].filter(run =>
      run.sessionKey === callerKey || waitEdges.get(run.sessionKey)?.size);
    return !available(targetSession, blocked);
  }

  function addWaitEdge(callerKey, targetKey) {
    if (!callerKey || !targetKey) return;
    let map = waitEdges.get(callerKey);
    if (!map) {
      map = new Map();
      waitEdges.set(callerKey, map);
    }
    map.set(targetKey, (map.get(targetKey) || 0) + 1);
  }

  function removeWaitEdge(callerKey, targetKey) {
    if (!callerKey || !targetKey) return;
    const map = waitEdges.get(callerKey);
    if (!map) return;
    const next = (map.get(targetKey) || 0) - 1;
    if (next <= 0) map.delete(targetKey);
    else map.set(targetKey, next);
    if (map.size === 0) waitEdges.delete(callerKey);
  }

  async function waitForSession({
    targetSessionKey,
    owner,
    callerKey = "",
    initialPromise = null,
    signal = null,
    timeoutMs = 2 * 60 * 60 * 1000,
  }) {
    const ownerStr = String(owner);
    const targetKey = String(targetSessionKey || "");
    const cleanCaller = String(callerKey || "");
    const targetSession = db.getSession(targetKey, ownerStr);
    if (!targetSession) {
      return { ok: false, error: "Целевой диалог не найден." };
    }
    if (cleanCaller && cleanCaller === targetKey) {
      return { ok: false, error: "Нельзя ждать собственный диалог." };
    }
    if (cleanCaller && hasWaitCycle(cleanCaller, targetKey)) {
      return {
        ok: false,
        error: "Ожидание заблокировано: обнаружен цикл взаимного ожидания между диалогами.",
      };
    }

    const hasPendingWork = Boolean(
      initialPromise ||
      activeRuns.get(targetKey)?.completionPromise ||
      queuedTurns.getPending(targetKey, ownerStr).length
    );
    if (!hasPendingWork) {
      return { ok: true, waited: false, completed: true, result: null };
    }

    if (wouldDeadlockSlots(cleanCaller, targetSession)) {
      return {
        ok: false,
        deadlockRisk: true,
        error:
          "Все параллельные слоты движка заняты ожидающими диалогами — синхронное ожидание приведёт к взаимоблокировке.",
      };
    }

    const waitAbort = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal;
    if (cleanCaller) {
      let set = callerWaitAborts.get(cleanCaller);
      if (!set) {
        set = new Set();
        callerWaitAborts.set(cleanCaller, set);
      }
      set.add(waitAbort);
      addWaitEdge(cleanCaller, targetKey);
    }

    const callerRun = cleanCaller ? activeRuns.get(cleanCaller) : null;
    const callerEngine = callerRun ? getEngine(callerRun) : null;
    function updateWaitStatus(state) {
      if (activeRuns.get(cleanCaller) !== callerRun) return;
      const count = state.titles.size;
      const text = count > 1
        ? `ожидает ответы из чатов — ${count}…`
        : count === 1
          ? `ожидает ответ: «${state.titles.values().next().value}»…`
          : state.previous;
      callerRun.status = text;
      eventBus.broadcast(callerRun.owner, "status", {
        sessionKey: cleanCaller,
        runId: callerRun.runId,
        text,
      });
    }
    if (callerRun) {
      callerEngine?.pauseWatchdog?.(cleanCaller);
      let state = waitStatuses.get(callerRun);
      if (!state) {
        state = { previous: callerRun.status || "думает…", titles: new Map() };
        waitStatuses.set(callerRun, state);
      }
      state.titles.set(waitAbort, targetSession.title || "диалог");
      updateWaitStatus(state);
    }

    const TIMED_OUT = Symbol("timed_out");
    const ABORTED = Symbol("aborted");
    let timer = null;
    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 0;
    const timeoutPromise = effectiveTimeoutMs
      ? new Promise((resolve) => {
          timer = setTimeout(() => resolve(TIMED_OUT), effectiveTimeoutMs);
          timer.unref?.();
        })
      : null;

    let onAbort = null;
    const abortPromise = new Promise((resolve) => {
      if (combinedSignal.aborted) {
        resolve(ABORTED);
        return;
      }
      onAbort = () => resolve(ABORTED);
      combinedSignal.addEventListener("abort", onAbort, { once: true });
    });

    const raceWithControls = (promise) => {
      const racers = [promise, abortPromise];
      if (timeoutPromise) racers.push(timeoutPromise);
      return Promise.race(racers);
    };

    try {
      let lastResult = null;
      if (initialPromise) {
        const res = await raceWithControls(initialPromise);
        if (res === TIMED_OUT) return { ok: true, waited: true, completed: false, timedOut: true };
        if (res === ABORTED) return { ok: false, aborted: true, error: "Ожидание прервано." };
        lastResult = res;
      } else {
        let prevPromise = null;
        for (;;) {
          const active = activeRuns.get(targetKey);
          const nextPromise =
            active?.completionPromise ||
            queuedTurns.getPending(targetKey, ownerStr)[0]?.completionPromise ||
            null;
          if (!nextPromise || nextPromise === prevPromise) break;
          if (!active) {
            const freshSess = db.getSession(targetKey, ownerStr);
            if (wouldDeadlockSlots(cleanCaller, freshSess)) {
              return {
                ok: false,
                deadlockRisk: true,
                error:
                  "Все параллельные слоты движка заняты ожидающими диалогами — синхронное ожидание приведёт к взаимоблокировке.",
              };
            }
          }
          prevPromise = nextPromise;
          const res = await raceWithControls(nextPromise);
          if (res === TIMED_OUT) return { ok: true, waited: true, completed: false, timedOut: true };
          if (res === ABORTED) return { ok: false, aborted: true, error: "Ожидание прервано." };
          lastResult = res;
          if (lastResult?.status === "error" || lastResult?.status === "aborted") {
            break;
          }
        }
      }
      return { ok: true, waited: true, completed: true, result: lastResult };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) combinedSignal.removeEventListener("abort", onAbort);
      if (cleanCaller) {
        removeWaitEdge(cleanCaller, targetKey);
        const set = callerWaitAborts.get(cleanCaller);
        if (set) {
          set.delete(waitAbort);
          if (set.size === 0) callerWaitAborts.delete(cleanCaller);
        }
      }
      if (callerRun) {
        callerEngine?.resumeWatchdog?.(cleanCaller);
        const state = waitStatuses.get(callerRun);
        state.titles.delete(waitAbort);
        if (!state.titles.size) waitStatuses.delete(callerRun);
        updateWaitStatus(state);
      }
    }
  }

  async function abortTurn(sessionKey, owner, expectedId = "") {
    const sess = db.getSession(sessionKey, owner);
    if (!sess) return false;
    const run = activeRuns.get(sess.key);
    if (expectedId && expectedId !== "active" && expectedId !== run?.runId) return false;
    const waitSet = callerWaitAborts.get(sess.key);
    if (waitSet) {
      for (const ac of [...waitSet]) {
        try { ac.abort(); } catch {}
      }
    }
    if (run) {
      run.abortRequested = true;
      const stopped = await getEngine(sess).abortTurn(sess.key);
      return stopped || Boolean(run.restartingMcp);
    }
    if (expectedId) return false;
    const [first] = queuedTurns.list(sess.key, owner);
    return first ? queuedTurns.change(sess.key, owner, first.id, "cancel") : false;
  }

  function abortNodeRuns(nodeId) {
    const targetNode = String(nodeId || "").trim();
    if (!targetNode) return 0;
    let count = 0;
    for (const [sessionKey, run] of [...activeRuns.entries()]) {
      if (String(run.nodeId || "nd1") !== targetNode) continue;
      count += 1;
      const waitSet = callerWaitAborts.get(sessionKey);
      if (waitSet) {
        for (const ac of [...waitSet]) {
          try { ac.abort(); } catch {}
        }
      }
      run.abortRequested = true;
      const sess = db.getSession(sessionKey, run.owner);
      if (sess) {
        try {
          Promise.resolve(getEngine(sess).abortTurn?.(sess.key)).catch(() => {});
        } catch {}
      }
    }
    return count;
  }

  function pendingQueuedCountForNode(nodeId) {
    const targetNode = String(nodeId || "").trim();
    if (!targetNode || typeof queuedTurns?.pendingCountWhere !== "function") return 0;
    return queuedTurns.pendingCountWhere((req) => {
      const sess = db.getSession(req.sessionKey, req.owner);
      return String(sess?.nodeId || "nd1") === targetNode;
    });
  }

  function abortAllRuns() {
    const runs = [...activeRuns.entries()];
    for (const [sessionKey, run] of runs) {
      const waitSet = callerWaitAborts.get(sessionKey);
      if (waitSet) {
        for (const ac of [...waitSet]) {
          try { ac.abort(); } catch {}
        }
      }
      run.abortRequested = true;
      const sess = db.getSession(sessionKey, run.owner);
      if (sess) {
        try {
          Promise.resolve(getEngine(sess).abortTurn?.(sess.key)).catch(() => {});
        } catch {}
      }
    }
    return runs.length;
  }

  function stripCommittedPrefix(run, text) {
    const raw = String(text || "");
    if (!run || !run.committedPrefixLen) return raw;
    if (
      raw.length >= run.committedPrefixLen &&
      raw.slice(0, run.committedPrefixLen) === run.committedPrefixText
    ) {
      return raw.slice(run.committedPrefixLen).replace(/^\s*\n+/, "");
    }
    if (raw.trim() && raw.trim() === String(run.committedPrefixText || "").trim()) {
      return "";
    }
    return raw;
  }

  function commitUserInteraction(
    sess,
    run,
    owner,
    { kind, text, origin, preTextSnapshot, preRawSnapshot }
  ) {
    if (!sess || !run?.assistantEntryId) return { preMessage: null, message: null };
    const cleanText = String(text || "").trim();
    if (!cleanText) return { preMessage: null, message: null };
    const ownerStr = String(owner);
    let preMessage = null;
    const pendingPrefix =
      preTextSnapshot !== undefined
        ? String(preTextSnapshot || "").trim()
        : String(run.text || "").trim();
    if (pendingPrefix) {
      preMessage = db.insertMessageBeforeStreaming(run.assistantEntryId, {
        sessionKey: sess.key,
        owner: ownerStr,
        role: "assistant",
        kind: "chat",
        text: pendingPrefix,
        model: sess.model,
        thinkingLevel: sess.thinkingLevel,
        status: "complete",
      });
      const rawPrefix =
        preRawSnapshot !== undefined
          ? String(preRawSnapshot || "")
          : String(run.rawText || run.text || "");
      run.committedPrefixLen = rawPrefix.length;
      run.committedPrefixText = rawPrefix;
      run.committedAnyPrefix = true;
      run.text = stripCommittedPrefix(run, run.rawText || "");
    }
    const savedMessage = db.insertMessageBeforeStreaming(run.assistantEntryId, {
      sessionKey: sess.key,
      owner: ownerStr,
      role: "user",
      kind,
      text: cleanText,
      model: sess.model,
      thinkingLevel: sess.thinkingLevel,
      origin,
      status: "complete",
    });
    if (savedMessage) {
      eventBus.broadcast(ownerStr, "chat", {
        sessionKey: sess.key,
        runId: run.runId || "",
        state: "question_answer",
        ...(preMessage ? { preMessage } : {}),
        message: savedMessage,
      });
    }
    if (preMessage || run.text) {
      eventBus.broadcast(ownerStr, "chat", {
        sessionKey: sess.key,
        runId: run.runId || "",
        state: "delta",
        message: run.text || "",
      });
    }
    return { preMessage, message: savedMessage };
  }

  function recordMcpDecision(sessionKey, owner, { name, label = "", decision = "", reason = "" } = {}) {
    if (!name || !["once", "deny"].includes(decision)) return null;
    if (decision === "deny" && reason) return null; // Only persist explicit user decisions, not unavailable/expired
    const sess = db.getSession(sessionKey, owner);
    const run = sess ? activeRuns.get(sess.key) : null;
    if (!sess || !run?.assistantEntryId) return null;
    const verdict = decision === "once" ? "разрешено" : "отклонено";
    const text = `${String(name).trim().toLowerCase()} · ${verdict}`;
    const { message } = commitUserInteraction(sess, run, owner, {
      kind: "mcp_decision",
      text,
      origin: {
        source: "web",
        kind: "mcp_decision",
        name: String(name).trim().toLowerCase(),
        label: String(label || "").trim(),
        decision,
      },
    });
    return message;
  }

  async function answerQuestion(sessionKey, owner, payload) {
    const sess = db.getSession(sessionKey, owner);
    if (!sess) throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
    const run = activeRuns.get(sess.key);
    const pendingQuestions = Array.isArray(run?.pendingQuestion?.questions)
      ? run.pendingQuestion.questions
      : [];
    const action = payload?.action || "accept";
    const preTextSnapshot = String(run?.text || "").trim();
    const preRawSnapshot = String(run?.rawText || run?.text || "");
    let releaseCommitLock = null;
    if (run && action === "accept" && pendingQuestions.length) {
      run.pendingInteractionCommit = new Promise((resolve) => {
        releaseCommitLock = resolve;
      });
    }
    try {
      const res = await getEngine(sess).answerQuestion(sess.key, payload);
      if (run) run.pendingQuestion = null;

      let preMessage = null;
      let savedMessage = null;
      if (res?.ok && res.mode === "rpc" && action === "accept" && pendingQuestions.length) {
        const answerText = formatQuestionAnswerText(pendingQuestions, payload?.answers || []);
        if (answerText) {
          ({ preMessage, message: savedMessage } = commitUserInteraction(sess, run, owner, {
            kind: "question_answer",
            text: answerText,
            origin: { source: "web", kind: "question_answer" },
            preTextSnapshot,
            preRawSnapshot,
          }));
        }
      }
      return savedMessage ? { ...res, ...(preMessage ? { preMessage } : {}), message: savedMessage } : res;
    } finally {
      if (run) run.pendingInteractionCommit = null;
      releaseCommitLock?.();
    }
  }

  async function forkSession(sessionKey, owner, { entryId, title }) {
    const source = db.getSession(sessionKey, owner);
    if (!source) throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
    const sourceEngine = getEngine(source);
    if (!source.capabilities.fork) {
      throw Object.assign(new Error("Этот движок не поддерживает ветвление истории"), {
        status: 400,
      });
    }
    const targetMsg = db.getMessage(entryId);
    if (targetMsg?.kind === "question_answer" || targetMsg?.kind === "mcp_decision") {
      throw Object.assign(new Error("Для ответа на форму выбери исходное сообщение хода"), {
        status: 400,
      });
    }
    if (activeRuns.has(source.key)) {
      await abortTurn(source.key, owner);
    }

    const forkTitle =
      String(title || `${source.title} (ветка)`).trim().slice(0, 120) || "ветка";
    const created = db.createSession(owner, {
      engine: source.engine,
      nodeId: source.nodeId,
      title: forkTitle,
      model: source.model,
      thinkingLevel: source.thinkingLevel,
      projectId: source.projectId,
      workspace: filterAllowedWorkspace(source.workspace, {
        isAdmin: adminService.isAdmin(owner),
        allowVm: hasVmAccess(owner),
      }),
      mcps: source.mcps,
      forkedFrom: source.key,
      autoApprove: source.autoApprove,
      readOnly: source.readOnly,
    });

    const copied = db.copyMessagesForFork(source.key, created.key, owner, entryId);
    if (!copied) {
      db.deleteSession(created.key, owner);
      throw Object.assign(new Error("Сообщение для ветвления не найдено"), { status: 404 });
    }

    if (source.engine === "codex" && source.engineThreadId) {
      const leaseId = `fork_${crypto.randomBytes(12).toString("hex")}`;
      const endMeta = beginMetaOp(source.key);
      try {
        const workspaceEnv = resolveExecutionWorkspace({
          session: source,
          userBase,
          pcWorkspaceProxy,
          pcApiUrl: opts.pcApiUrl,
          isAdmin: adminService.isAdmin(owner),
          allowVm: hasVmAccess(owner),
          availableWorkspaces: opts.workspaces?.list?.(owner) || null,
          tokenLease: { leaseId, requireActiveTurn: true },
        });
        const forkedEngine = await sourceEngine
          .forkSession({
            sourceSession: source,
            lastTurnId: copied.lastTurnId,
            workspaceEnv,
          })
          .catch(() => ({ engineThreadId: "" }));
        if (forkedEngine.engineThreadId) {
          db.patchSession(created.key, owner, {
            engineThreadId: forkedEngine.engineThreadId,
            engineCwd: workspaceEnv.cwd,
            touchUpdatedAt: false,
          });
        }
      } finally {
        endMeta();
        pcWorkspaceProxy?.revokeLease?.(leaseId);
      }
    }

    const finalSess = db.getSession(created.key, owner);
    eventBus.broadcast(owner, "sessions", { action: "created", sessionKey: finalSess.key });
    return {
      session: finalSess,
      editorText: copied.editorText,
      editorFiles: copied.editorFiles || [],
    };
  }

  async function rewindSession(sessionKey, owner, { entryId }) {
    const sess = db.getSession(sessionKey, owner);
    if (!sess) throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
    const sessEngine = getEngine(sess);
    if (!sess.capabilities.rewind) {
      throw Object.assign(new Error("Откат сообщений отключён для этого движка"), {
        status: 400,
      });
    }
    const targetMsg = db.getMessage(entryId);
    if (targetMsg?.kind === "question_answer" || targetMsg?.kind === "mcp_decision") {
      throw Object.assign(new Error("Для ответа на форму выбери исходное сообщение хода"), {
        status: 400,
      });
    }
    if (activeRuns.has(sess.key)) {
      await abortTurn(sess.key, owner);
    }

    const rewound = db.rewindMessagesFromEntry(sess.key, entryId);
    if (!rewound) {
      throw Object.assign(new Error("Сообщение не найдено"), { status: 404 });
    }

    if (sess.engine === "codex" && sess.engineThreadId) {
      const leaseId = `rewind_${crypto.randomBytes(12).toString("hex")}`;
      const endMeta = beginMetaOp(sess.key);
      try {
        const workspaceEnv = resolveExecutionWorkspace({
          session: sess,
          userBase,
          pcWorkspaceProxy,
          pcApiUrl: opts.pcApiUrl,
          isAdmin: adminService.isAdmin(owner),
          allowVm: hasVmAccess(owner),
          availableWorkspaces: opts.workspaces?.list?.(owner) || null,
          tokenLease: { leaseId, requireActiveTurn: true },
        });
        const rev = await sessEngine
          .rewindSession({
            session: sess,
            beforeTurnId: rewound.beforeTurnId,
            workspaceEnv,
          })
          .catch(() => ({ resetThread: true }));
        if (rev.resetThread) {
          db.patchSession(sess.key, owner, { engineThreadId: "", touchUpdatedAt: false });
        }
      } finally {
        endMeta();
        pcWorkspaceProxy?.revokeLease?.(leaseId);
      }
    }

    if (rewound.tgMessagesToDelete.length > 0) {
      telegramBridge.deleteRewoundMessages(owner, rewound.tgMessagesToDelete).catch(() => {});
    }

    db.patchSession(sess.key, owner, { contextUsed: null, touchUpdatedAt: false });
    eventBus.broadcast(owner, "sessions", { action: "rewound", sessionKey: sess.key });
    return { editorText: rewound.editorText, editorFiles: rewound.editorFiles || [] };
  }

  function compactSession(sessionKey, owner) {
    const started = startTurn({ sessionKey, owner, text: "/compact", compactFromMenu: true });
    return { engine: started.engine, runId: started.runId };
  }

  // Both sources resolve the current row, so a manual rename always wins.
  function applyAutoTitle(session, raw) {
    if (!session?.autoTitle || typeof raw !== "string") return false;
    const title = raw.replace(/\s+/gu, " ").trim();
    if (!title || title.length > 120 || /^(новый диалог|new chat|диалог|untitled)$/i.test(title)) return false;
    const updated = db.patchSession(session.key, session.owner, { title, touchUpdatedAt: false });
    if (!updated) return false;
    eventBus.broadcast(session.owner, "sessions", { action: "patched", sessionKey: session.key });
    telegramBridge.renameTopicIfLinked(updated, title).catch(() => {});
    return true;
  }

  function handleEngineTitle(engine, owner, threadId, title) {
    return applyAutoTitle(db.findSessionByEngineThreadId(owner, threadId, engine), title);
  }

  function handleSuggestedTitle(owner, sessionKey, title) {
    const run = getActiveRun(sessionKey);
    if (!run || run.owner !== owner) return false;
    return applyAutoTitle(db.getSession(sessionKey, owner), title);
  }

  function handleBackgroundUsage(owner, sessionKey, threadId, usage) {
    const session = db.getSession(sessionKey, owner);
    if (session?.engineThreadId === threadId && !activeRuns.has(sessionKey)) saveTokenUsage(session, usage);
  }

  function handleBackgroundTurn({ owner, sessionKey, text, tools, execs, diffs, mounts }) {
    const sess = db.getSession(sessionKey, owner);
    if (!sess) return;
    const { cleanText, files, artifacts, mediaEntries } = collectAssistantMedia(
      owner,
      sess,
      text,
      diffs,
      [],
      mounts
    );
    const saved = db.appendMessage({
      sessionKey: sess.key,
      owner,
      role: "assistant",
      text: cleanText || "_(фоновое уведомление)_",
      model: sess.model,
      thinkingLevel: sess.thinkingLevel,
      tools,
      execs,
      diffs,
      artifacts,
      files,
      status: "complete",
    });
    if (userLimits) {
      const bgRunId = `bg_${saved.entryId}`;
      userLimits.recordTurnStart({
        runId: bgRunId,
        owner,
        sessionKey: sess.key,
        nodeId: sess.nodeId || "nd1",
        engine: sess.engine,
        model: sess.model,
        thinkingLevel: sess.thinkingLevel,
        source: "background",
        contextUsed: sess.contextUsed || 0,
      });
      userLimits.finishTurn({
        runId: bgRunId,
        engine: sess.engine,
        model: sess.model,
        thinkingLevel: sess.thinkingLevel,
        status: "complete",
        contextUsed: sess.contextUsed || 0,
        toolCalls: Array.isArray(tools) ? tools.length : 0,
        execCalls: Array.isArray(execs) ? execs.length : 0,
        outputChars: cleanText.length,
        hadOutput: true,
      });
    }
    db.patchSession(sess.key, owner, { unread: true });
    eventBus.broadcast(owner, "chat", {
      sessionKey: sess.key,
      runId: `bg_${saved.entryId}`,
      state: "final",
      message: saved.text,
    });
    eventBus.broadcast(owner, "sessions", {
      action: "turn_completed",
      sessionKey: sess.key,
    });
    if (sess.tgMirrorEnabled && sess.tgThreadId !== null && sess.tgThreadId !== undefined) {
      telegramBridge
        .mirrorMessageAsync(sess.key, owner, saved, { mediaEntries })
        .catch(() => {});
    }
  }

  async function previewPromptTemplate(
    owner,
    {
      slot = "start",
      template = null,
      sessionKey = "",
      clientDeviceId = "",
      clientId = "",
      sampleMessage = "",
      simulateChanges = true,
    } = {}
  ) {
    const ownerStr = String(owner || "");
    const cleanSlot = slot === "step" ? "step" : "start";
    const defaults = db.getDefaultPromptTemplates();
    const stored = db.getPromptTemplates(ownerStr);
    const activeTemplate =
      typeof template === "string"
        ? normalizePromptTemplates({ [cleanSlot]: template }, { defaults })[cleanSlot]
        : stored[cleanSlot];

    const liveSession = sessionKey ? db.getSession(String(sessionKey), ownerStr) : null;
    const sess = liveSession
      ? {
          ...liveSession,
          workspace: filterAllowedWorkspace(liveSession.workspace, {
            isAdmin: adminService.isAdmin(ownerStr),
            allowVm: hasVmAccess(ownerStr),
          }),
          autoTitle: cleanSlot === "start",
        }
      : {
          key: "preview",
          owner: ownerStr,
          engine: "codex",
          workspace: { mode: "none" },
          mcps: [],
          autoTitle: cleanSlot === "start",
          readOnly: false,
        };

    const previewProxy = pcWorkspaceProxy
      ? { mintToken: () => "preview" }
      : null;
    const hasPc = workspaceItems(sess.workspace).some((item) => item.mode === "pc");
    const [numberedDevices, sessionMcps] = await Promise.all([
      hasPc && opts.getNumberedDevices ? opts.getNumberedDevices(ownerStr).catch(() => []) : null,
      sess.mcps?.length && pcWorkspaceProxy?.resolveSessionMcps && liveSession
        ? pcWorkspaceProxy.resolveSessionMcps(ownerStr, sess.mcps, sess.key).catch(() => null)
        : null,
    ]);

    const workspaceEnv = resolveExecutionWorkspace({
      session: sess,
      userBase,
      pcWorkspaceProxy: previewProxy,
      pcApiUrl: opts.pcApiUrl,
      isAdmin: adminService.isAdmin(ownerStr),
      allowVm: hasVmAccess(ownerStr),
      sessionMcps,
      numberedDevices,
      availableWorkspaces: opts.workspaces?.list?.(ownerStr) || null,
      clientDeviceId,
    });

    if (workspaceEnv.mcpAmadeus && opts.mcpAccess) {
      const lookup = (
        typeof opts.mcpAccess.listSnapshot === "function"
          ? opts.mcpAccess.listSnapshot(ownerStr, {
              mcps: sess.mcps,
              clientId: String(clientId || "").trim(),
              forceRefresh: false,
            })
          : opts.mcpAccess(
              { purpose: "legacy-chat", owner: ownerStr, sessionKey: sess.key },
              { action: "list_mcps", snapshot: true }
            )
      ).catch(() => null);
      let timer;
      const catalog = await Promise.race([
        lookup,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 900);
        }),
      ]);
      clearTimeout(timer);
      if (catalog?.ok) {
        workspaceEnv.mcpCatalog = catalog.servers.map(({ name, description, label, connected }) => [
          name,
          description,
          label,
          connected,
        ]);
      }
    }

    const isStep = cleanSlot === "step";
    const includeSamples = !isStep || Boolean(simulateChanges);
    const sampleAttachments = includeSamples
      ? [{ name: "screenshot.png", absPath: "/repo/uploads/screenshot.png", mime: "image/png" }]
      : [];
    const showSteps = (sess.engine || "codex") === "codex" && Boolean(workspaceEnv.mcpAmadeus || !liveSession);

    const prevContext = isStep
      ? buildPromptTagValues({ session: sess, workspaceEnv, showSteps, isStep: false }).nextContext
      : null;
    const { tagValues } = buildPromptTagValues({
      session: sess,
      workspaceEnv,
      showSteps,
      attachmentPaths: sampleAttachments,
      isStep,
      previous: prevContext,
      forceChanged: !isStep || Boolean(simulateChanges),
    });

    if (!tagValues["мсп"] && includeSamples) {
      const mcpMeta = PROMPT_TAGS.find((t) => t.id === "мсп");
      if (mcpMeta) tagValues["мсп"] = mcpMeta.sample;
    }

    const messageText = String(sampleMessage || "").trim() || "Привет, проверь пожалуйста задачу.";
    const rendered = renderPromptTemplate(activeTemplate, tagValues, { messageText });
    return {
      slot: cleanSlot,
      rendered,
      hasLiveSession: Boolean(liveSession),
      sessionTitle: liveSession?.title || "",
      engine: sess.engine || "codex",
      simulateChanges: Boolean(simulateChanges),
    };
  }

  function recordFileDiff(sessionKey, diffEntry) {
    const key = String(sessionKey || "");
    if (!key || !diffEntry || !diffEntry.path) return false;
    const run = activeRuns.get(key);
    if (!run) return false;
    run.externalDiffs = mergeDiffEntries([...(run.externalDiffs || []), diffEntry]);
    return true;
  }

  return {
    activeRuns,
    queuedTurns,
    chatWaits,
    chatEvents,
    getActiveRun,
    hasActiveSessionContext,
    pauseWatchdog,
    resumeWatchdog,
    hasAnyActiveRun,
    hasBusyRuns,
    isDraining,
    setDraining,
    onIdle,
    onBusy,
    listActiveRuns,
    startTurn,
    waitForSession,
    abortTurn,
    abortNodeRuns,
    pendingQueuedCountForNode,
    abortAllRuns,
    answerQuestion,
    recordMcpDecision,
    recordFileDiff,
    forkSession,
    rewindSession,
    compactSession,
    handleBackgroundTurn,
    handleBackgroundUsage,
    handleEngineTitle,
    handleSuggestedTitle,
    handleEngineSubagentEvent,
    getContextUsage,
    previewPromptTemplate,
  };
}
