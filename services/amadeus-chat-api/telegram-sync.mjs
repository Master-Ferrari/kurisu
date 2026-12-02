import crypto from "node:crypto";

import { stripMediaDirectives } from "./media-store.mjs";
import { escapeTgHtml, telegramCall, telegramSend, telegramSendFile } from "./routes/helpers.mjs";
import { resolveTelegramTargetFromKey } from "./user-scope.mjs";

const WS_PREFIX_RE = /^\[Amadeus workspace:[^\]]*\]\s*/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveEffectiveTelegramTarget(sessionKey, stateStore) {
  const key = String(sessionKey || "");
  const meta = stateStore?.getSession?.(key) || null;
  const tm = meta?.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : null;
  const nativeTg = resolveTelegramTargetFromKey(key);
  if (tm && Number(tm.threadId) > 0 && tm.chatId) {
    return {
      chatId: String(tm.chatId),
      threadId: Number(tm.threadId),
      native: Boolean(nativeTg && Number(nativeTg.threadId) === Number(tm.threadId)),
    };
  }
  if (nativeTg) {
    return {
      chatId: String(nativeTg.chatId),
      threadId: Number(nativeTg.threadId || 0),
      native: true,
    };
  }
  return null;
}

export function isTelegramMirrorEnabled(sessionKey, stateStore, explicitDeliver) {
  if (explicitDeliver === false) return false;
  const target = resolveEffectiveTelegramTarget(sessionKey, stateStore);
  if (!target) return false;
  const meta = stateStore?.getSession?.(String(sessionKey || "")) || null;
  const tm = meta?.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : null;
  if (tm && typeof tm.enabled === "boolean") return tm.enabled;
  return Boolean(target.native);
}

export function normalizeSyncText(raw) {
  const withoutWs = String(raw || "").replace(WS_PREFIX_RE, "");
  const { cleanText } = stripMediaDirectives(withoutWs);
  return cleanText.replace(/\r\n/g, "\n").trim();
}

export function normalizeSyncFiles(msg) {
  const list = Array.isArray(msg?.files)
    ? msg.files
    : Array.isArray(msg?.attachments)
      ? msg.attachments
      : [];
  const out = [];
  for (const f of list) {
    if (!f || typeof f !== "object") continue;
    const name = String(f.name || f.filename || "").trim();
    const token = String(f.token || "").trim();
    const absPath = String(f.absPath || f.realPath || "").trim();
    const size = Number(f.size || 0);
    const mime = String(f.mime || "").trim();
    const missing = Boolean(f.missing);
    if (!name && !token && !absPath) continue;
    out.push({ name, token, absPath, size, mime, missing });
  }
  return out;
}

export function computeMessageFingerprint({ role, text, files = [] }) {
  const normRole = role === "user" ? "u" : "a";
  const normText = normalizeSyncText(text);
  const fileSig = (Array.isArray(files) ? files : [])
    .map((f) => String(f?.name || f?.filename || "").trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join("|");
  const digest = crypto
    .createHash("sha256")
    .update(`${normRole}\0${normText}\0${fileSig}`)
    .digest("hex")
    .slice(0, 16);
  return `${normRole}:${digest}`;
}

export function buildSyncKeySequence(messages) {
  const counts = new Map();
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = normalizeSyncText(m.text);
    const files = normalizeSyncFiles(m);
    if (!text && !files.length) continue;
    const fp = computeMessageFingerprint({ role: m.role, text, files });
    const n = (counts.get(fp) || 0) + 1;
    counts.set(fp, n);
    out.push({
      key: `${fp}#${n}`,
      role: m.role,
      text,
      files,
      raw: m,
    });
  }
  return out;
}

export function recordMirroredMessage(
  stateStore,
  sessionKey,
  owner,
  { role, text, files = [], tgMsgIds = [], chatId, threadId }
) {
  if (!stateStore || !sessionKey) return null;
  const meta = stateStore.getSession(sessionKey) || {};
  const prev = meta.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : {};
  const syncedKeys = Array.isArray(prev.syncedKeys) ? [...prev.syncedKeys] : [];
  const syncedMsgIds = Array.isArray(prev.syncedMsgIds) ? prev.syncedMsgIds.map((g) => (Array.isArray(g) ? [...g] : [])) : [];

  const normText = normalizeSyncText(text);
  const normFiles = normalizeSyncFiles({ files });
  if (normText || normFiles.length) {
    const fp = computeMessageFingerprint({ role, text: normText, files: normFiles });
    const prefix = `${fp}#`;
    let count = 0;
    for (const k of syncedKeys) {
      if (typeof k === "string" && k.startsWith(prefix)) count++;
    }
    syncedKeys.push(`${fp}#${count + 1}`);
    syncedMsgIds.push(
      (Array.isArray(tgMsgIds) ? tgMsgIds : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    );
  }

  const nextMirror = {
    ...prev,
    enabled: prev.enabled !== undefined ? Boolean(prev.enabled) : true,
    chatId: String(chatId || prev.chatId || owner),
    threadId: Number(threadId !== undefined ? threadId : prev.threadId || 0),
    syncedKeys,
    syncedMsgIds,
    baselineCaptured: true,
    desynced: false,
    lastSyncedAt: Date.now(),
  };
  stateStore.upsertSession(sessionKey, { owner: String(owner), telegramMirror: nextMirror });
  return nextMirror;
}

export function snapshotTelegramBaseline(
  stateStore,
  sessionKey,
  owner,
  messages,
  { enabled = false, chatId, threadId } = {}
) {
  if (!stateStore || !sessionKey) return null;
  const meta = stateStore.getSession(sessionKey) || {};
  const prev = meta.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : {};
  const prevKeys = Array.isArray(prev.syncedKeys) ? prev.syncedKeys : [];
  const prevIds = Array.isArray(prev.syncedMsgIds) ? prev.syncedMsgIds : [];
  const oldIdMap = new Map();
  for (let i = 0; i < prevKeys.length; i++) {
    if (typeof prevKeys[i] === "string" && Array.isArray(prevIds[i])) {
      oldIdMap.set(prevKeys[i], prevIds[i]);
    }
  }
  const seq = buildSyncKeySequence(messages);
  const syncedKeys = seq.map((x) => x.key);
  const syncedMsgIds = seq.map((x) => oldIdMap.get(x.key) || []);
  const target = resolveEffectiveTelegramTarget(sessionKey, stateStore);
  const nextMirror = {
    ...prev,
    enabled: Boolean(enabled),
    chatId: String(chatId || prev.chatId || target?.chatId || owner),
    threadId: Number(threadId !== undefined ? threadId : prev.threadId || target?.threadId || 0),
    syncedKeys,
    syncedMsgIds,
    baselineCaptured: true,
    desynced: Boolean(prev.desynced),
    lastSyncedAt: Number(prev.lastSyncedAt || Date.now()),
  };
  stateStore.upsertSession(sessionKey, { owner: String(owner), telegramMirror: nextMirror });
  return nextMirror;
}

export function markMirrorDesynced(stateStore, sessionKey, owner) {
  if (!stateStore || !sessionKey) return;
  const target = resolveEffectiveTelegramTarget(sessionKey, stateStore);
  if (!target) return;
  const meta = stateStore.getSession(sessionKey) || {};
  const prev = meta.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : {};
  stateStore.upsertSession(sessionKey, {
    owner: String(owner),
    telegramMirror: {
      ...prev,
      chatId: String(prev.chatId || target.chatId || owner),
      threadId: Number(prev.threadId || target.threadId || 0),
      desynced: true,
    },
  });
}

function splitChunks(text, maxLen) {
  const chunks = [];
  for (let i = 0; i < text.length; i += maxLen) {
    chunks.push(text.slice(i, i + maxLen));
  }
  return chunks;
}

export async function sendSingleMessageToTelegram({
  botToken,
  chatId,
  threadId = 0,
  role,
  text,
  files = [],
  owner,
  agentId = "main",
  mediaStore = null,
  fetchImpl = globalThis.fetch,
  disableNotification = true,
  replyToMessageId = undefined,
}) {
  const tgMsgIds = [];
  let replyId = replyToMessageId;
  const normText = normalizeSyncText(text);
  const normFiles = normalizeSyncFiles({ files });

  const resolveMediaEntry = (f) => {
    if (!mediaStore || f.missing) return null;
    if (f.token) {
      const e = mediaStore.getForOwner(f.token, owner);
      if (e?.realPath) return e;
    }
    if (f.absPath) {
      const reg = mediaStore.registerFile(owner, agentId, f.absPath, {
        filename: f.name || undefined,
        mime: f.mime || undefined,
      });
      if (reg?.token) {
        const e = mediaStore.getForOwner(reg.token, owner);
        if (e?.realPath) return e;
      }
    }
    return null;
  };

  if (role === "user") {
    const bigNames = normFiles
      .filter((f) => f.size > 49 * 1024 * 1024)
      .map((f) => `📎 ${f.name} (${(f.size / (1024 * 1024)).toFixed(1)} MB — в Amadeus)`);
    const missingNames = normFiles
      .filter((f) => f.missing && f.name)
      .map((f) => `📎 ${f.name}`);
    const bodySrc =
      [normText, ...bigNames, ...missingNames].filter(Boolean).join("\n") ||
      normFiles.map((f) => `📎 ${f.name || "файл"}`).join("\n");
    if (bodySrc) {
      const chunks = splitChunks(bodySrc, 3500);
      for (const chunk of chunks) {
        const sent = await telegramSend(
          botToken,
          {
            chat_id: chatId,
            ...(threadId ? { message_thread_id: threadId } : {}),
            text: `<b>💻 Из Amadeus:</b>\n<blockquote>${escapeTgHtml(chunk)}</blockquote>`,
            parse_mode: "HTML",
            disable_notification: Boolean(disableNotification),
          },
          fetchImpl
        ).catch(() => null);
        if (sent?.message_id) {
          tgMsgIds.push(Number(sent.message_id));
          if (!replyId) replyId = Number(sent.message_id);
        }
      }
    }
    for (const f of normFiles) {
      if (f.size > 49 * 1024 * 1024 || f.missing) continue;
      const entry = resolveMediaEntry(f);
      if (!entry) continue;
      const sent = await telegramSendFile(
        botToken,
        { chatId, threadId, replyToMessageId: replyId, entry },
        fetchImpl
      ).catch(() => null);
      if (sent?.message_id) tgMsgIds.push(Number(sent.message_id));
    }
    return { tgMsgIds, firstMsgId: tgMsgIds[0] || undefined };
  }

  // assistant
  if (normText) {
    const chunks = splitChunks(normText, 4000);
    for (const chunk of chunks) {
      const sent = await telegramSend(
        botToken,
        {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: threadId } : {}),
          ...(replyId ? { reply_parameters: { message_id: replyId } } : {}),
          ...(disableNotification ? { disable_notification: true } : {}),
          text: chunk,
        },
        fetchImpl
      ).catch(() => null);
      if (sent?.message_id) {
        tgMsgIds.push(Number(sent.message_id));
        replyId = undefined;
      }
    }
  }
  for (const f of normFiles) {
    if (f.size > 49 * 1024 * 1024 || f.missing) continue;
    const entry = resolveMediaEntry(f);
    if (!entry) continue;
    const sent = await telegramSendFile(
      botToken,
      { chatId, threadId, replyToMessageId: replyId, entry },
      fetchImpl
    ).catch(() => null);
    if (sent?.message_id) {
      tgMsgIds.push(Number(sent.message_id));
      replyId = undefined;
    }
  }
  return { tgMsgIds, firstMsgId: tgMsgIds[0] || undefined };
}

async function deleteTrackedMessages(botToken, chatId, idGroups, fetchImpl, paceMs = 25) {
  let allDeleted = true;
  let hadAny = false;
  for (const grp of idGroups) {
    const ids = Array.isArray(grp) ? grp : [];
    if (!ids.length) {
      // Untracked message in diverged suffix -> cannot guarantee clean deletion
      allDeleted = false;
      continue;
    }
    for (const mid of ids) {
      hadAny = true;
      const ok = await telegramCall(
        botToken,
        "deleteMessage",
        { chat_id: chatId, message_id: Number(mid) },
        fetchImpl
      ).catch(() => null);
      if (!ok) allDeleted = false;
      if (paceMs > 0) await sleep(paceMs);
    }
  }
  return { allDeleted: hadAny && allDeleted, hadAny };
}

export async function syncSessionToTelegram({
  sessionKey,
  owner,
  agentId = "main",
  title = "Диалог Amadeus",
  messages = [],
  botToken,
  stateStore,
  mediaStore = null,
  fetchImpl = globalThis.fetch,
  paceMs = 60,
}) {
  if (!botToken) {
    throw Object.assign(new Error("Telegram бот не настроен"), { status: 503 });
  }
  const ownerStr = String(owner);
  const seq = buildSyncKeySequence(messages);
  const targetKeys = seq.map((x) => x.key);

  const meta = stateStore.getSession(sessionKey) || {};
  const prev = meta.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : null;
  const nativeTg = resolveTelegramTargetFromKey(sessionKey);
  const chatId = String(prev?.chatId || nativeTg?.chatId || ownerStr);
  let threadId = Number(prev?.threadId || nativeTg?.threadId || 0);
  const cleanTitle = String(title || meta.title || "Диалог Amadeus").trim().slice(0, 80) || "Диалог Amadeus";

  const replayItems = async (targetTid, itemsToSend) => {
    const sentGroups = [];
    for (let i = 0; i < itemsToSend.length; i++) {
      const item = itemsToSend[i];
      const r = await sendSingleMessageToTelegram({
        botToken,
        chatId,
        threadId: targetTid,
        role: item.role,
        text: item.text,
        files: item.files,
        owner: ownerStr,
        agentId,
        mediaStore,
        fetchImpl,
        disableNotification: true,
      });
      sentGroups.push(r.tgMsgIds);
      if (paceMs > 0 && i + 1 < itemsToSend.length) await sleep(paceMs);
    }
    return sentGroups;
  };

  // CASE 1: Never linked to Telegram yet (neither native TG nor prior mirrored topic)
  if (!nativeTg && !threadId) {
    const topic = await telegramCall(
      botToken,
      "createForumTopic",
      { chat_id: chatId, name: cleanTitle },
      fetchImpl
    ).catch(() => null);
    const newTid = Number(topic?.message_thread_id || 0);
    if (!Number.isSafeInteger(newTid) || newTid <= 0) {
      throw Object.assign(new Error("Не удалось создать тему в Telegram"), { status: 502 });
    }
    const sentGroups = await replayItems(newTid, seq);
    const nextMirror = {
      enabled: true,
      chatId,
      threadId: newTid,
      syncedKeys: targetKeys,
      syncedMsgIds: sentGroups,
      baselineCaptured: true,
      desynced: false,
      lastSyncedAt: Date.now(),
    };
    stateStore.upsertSession(sessionKey, { owner: ownerStr, telegramMirror: nextMirror });
    return {
      mode: "created",
      threadId: newTid,
      syncedCount: seq.length,
      totalCount: seq.length,
      telegramMirror: nextMirror,
    };
  }

  // Existing Telegram thread (either native or previously mirrored)
  const prevKeys = Array.isArray(prev?.syncedKeys) ? prev.syncedKeys : [];
  const prevIds = Array.isArray(prev?.syncedMsgIds) ? prev.syncedMsgIds : [];
  const hasTrustedBaseline = Boolean(prev && (prev.baselineCaptured || prevKeys.length > 0));

  let commonPrefix = 0;
  if (hasTrustedBaseline) {
    const maxLen = Math.min(prevKeys.length, targetKeys.length);
    while (commonPrefix < maxLen && prevKeys[commonPrefix] === targetKeys[commonPrefix]) {
      commonPrefix++;
    }
  }

  // CASE 2: Exact prefix match -> only append missing tail!
  if (hasTrustedBaseline && commonPrefix === prevKeys.length) {
    const tail = seq.slice(commonPrefix);
    const newGroups = await replayItems(threadId, tail);
    const mergedIds = [...prevIds.slice(0, commonPrefix), ...newGroups];
    const nextMirror = {
      enabled: true,
      chatId,
      threadId,
      syncedKeys: targetKeys,
      syncedMsgIds: mergedIds,
      baselineCaptured: true,
      desynced: false,
      lastSyncedAt: Date.now(),
    };
    stateStore.upsertSession(sessionKey, { owner: ownerStr, telegramMirror: nextMirror });
    return {
      mode: tail.length ? "appended" : "up_to_date",
      threadId,
      syncedCount: tail.length,
      totalCount: seq.length,
      telegramMirror: nextMirror,
    };
  }

  // CASE 3: Diverged history (e.g. rewind/edit) OR missing baseline
  if (hasTrustedBaseline && commonPrefix < prevKeys.length) {
    const staleGroups = prevIds.slice(commonPrefix);
    const delRes = await deleteTrackedMessages(botToken, chatId, staleGroups, fetchImpl, Math.min(paceMs, 25));
    if (delRes.allDeleted) {
      // Surgical cleanup succeeded -> keep same topic and replay only the diverged suffix!
      const suffix = seq.slice(commonPrefix);
      const newGroups = await replayItems(threadId, suffix);
      const mergedIds = [...prevIds.slice(0, commonPrefix), ...newGroups];
      const nextMirror = {
        enabled: true,
        chatId,
        threadId,
        syncedKeys: targetKeys,
        syncedMsgIds: mergedIds,
        baselineCaptured: true,
        desynced: false,
        lastSyncedAt: Date.now(),
      };
      stateStore.upsertSession(sessionKey, { owner: ownerStr, telegramMirror: nextMirror });
      return {
        mode: "rebuilt",
        threadId,
        syncedCount: suffix.length,
        totalCount: seq.length,
        telegramMirror: nextMirror,
      };
    }
  }

  // Fallback for full unity:
  // - If non-native mirrored topic: delete old topic & create a clean new topic, replay entire history.
  if (!nativeTg && threadId > 0) {
    const delTopicOk = await telegramCall(
      botToken,
      "deleteForumTopic",
      { chat_id: chatId, message_thread_id: threadId },
      fetchImpl
    ).catch(() => null);
    if (!delTopicOk && prevIds.length) {
      await deleteTrackedMessages(botToken, chatId, prevIds, fetchImpl, Math.min(paceMs, 25));
    }
    const topic = await telegramCall(
      botToken,
      "createForumTopic",
      { chat_id: chatId, name: cleanTitle },
      fetchImpl
    ).catch(() => null);
    const newTid = Number(topic?.message_thread_id || 0);
    if (Number.isSafeInteger(newTid) && newTid > 0) {
      threadId = newTid;
    }
    const sentGroups = await replayItems(threadId, seq);
    const nextMirror = {
      enabled: true,
      chatId,
      threadId,
      syncedKeys: targetKeys,
      syncedMsgIds: sentGroups,
      baselineCaptured: true,
      desynced: false,
      lastSyncedAt: Date.now(),
    };
    stateStore.upsertSession(sessionKey, { owner: ownerStr, telegramMirror: nextMirror });
    return {
      mode: "rebuilt",
      threadId,
      syncedCount: seq.length,
      totalCount: seq.length,
      telegramMirror: nextMirror,
    };
  }

  // - If native Telegram topic without clean deletion / without baseline:
  //   best-effort delete tracked messages (if any) and replay from commonPrefix.
  if (!hasTrustedBaseline && prevIds.length) {
    await deleteTrackedMessages(botToken, chatId, prevIds, fetchImpl, Math.min(paceMs, 25));
  }
  const replayFrom = hasTrustedBaseline ? commonPrefix : 0;
  const suffix = seq.slice(replayFrom);
  if (suffix.length && !hasTrustedBaseline) {
    await telegramSend(
      botToken,
      {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: "🔄 Синхронизация истории с Amadeus:",
        disable_notification: true,
      },
      fetchImpl
    ).catch(() => null);
  }
  const newGroups = await replayItems(threadId, suffix);
  const mergedIds = hasTrustedBaseline ? [...prevIds.slice(0, replayFrom), ...newGroups] : newGroups;
  const nextMirror = {
    enabled: true,
    chatId,
    threadId,
    syncedKeys: targetKeys,
    syncedMsgIds: mergedIds,
    baselineCaptured: true,
    desynced: false,
    lastSyncedAt: Date.now(),
  };
  stateStore.upsertSession(sessionKey, { owner: ownerStr, telegramMirror: nextMirror });
  return {
    mode: suffix.length ? "rebuilt" : "up_to_date",
    threadId,
    syncedCount: suffix.length,
    totalCount: seq.length,
    telegramMirror: nextMirror,
  };
}
