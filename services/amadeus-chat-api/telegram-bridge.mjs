import { createTurnFeedback } from "./telegram-feedback.mjs";
import { shortenTopicTitle } from "./topic-titles.mjs";
import { telegramCall, telegramSendFile } from "./routes/helpers.mjs";

const MAX_TG_TEXT_LEN = 3900;

function cleanTelegramLocalLinks(rawText, hasMedia = false) {
  const text = String(rawText || "");
  if (!text) return "";
  const localLinkRe = /\[([^\]]+)\]\(((?:(?:file|sandbox):\/\/|sandbox:)?(?:\/|~\/)[^)\n]+)\)/g;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  const out = [];
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (hasMedia && /^[ \t]*\[([^\]]+)\]\(((?:(?:file|sandbox):\/\/|sandbox:)?(?:\/|~\/)[^)\n]+)\)[ \t]*$/.test(line)) {
      continue;
    }
    out.push(line.replace(localLinkRe, "$1"));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function splitTelegramText(rawText, maxLen = MAX_TG_TEXT_LEN) {
  const text = String(rawText || "").trim();
  if (!text) return [];
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf("\n\n", maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf("\n", maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf(" ", maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function createTelegramBridge({
  db,
  authAccounts = null,
  getBotToken,
  mediaStore = null,
  fetchImpl = globalThis.fetch,
}) {
  function resolveChatId(owner) {
    const mapped = authAccounts?.getTelegramIdForUser?.(owner);
    if (mapped) return String(mapped);
    const raw = String(owner || "");
    if (authAccounts && raw.length >= 15) return "";
    return raw;
  }

  /** @type {Map<string, Promise<any>>} sessionKey -> sequential outbox promise */
  const sessionQueues = new Map();

  function enqueueForSession(sessionKey, fn) {
    const prev = sessionQueues.get(sessionKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    sessionQueues.set(
      sessionKey,
      next.finally(() => {
        if (sessionQueues.get(sessionKey) === next) {
          sessionQueues.delete(sessionKey);
        }
      })
    );
    return next;
  }

  async function callBotWithRetry(method, payload, maxAttempts = 3, signal) {
    const token = typeof getBotToken === "function" ? getBotToken() : getBotToken;
    if (!token) return { ok: false, error: "bot token missing" };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: signal || AbortSignal.timeout(15_000),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok) {
          return { ok: true, result: data.result };
        }
        const retryAfter = Number(data?.parameters?.retry_after || 0);
        if (res.status === 429 && retryAfter > 0 && retryAfter <= 30 && attempt < maxAttempts) {
          await sleep((retryAfter + 1) * 1000);
          continue;
        }
        return {
          ok: false,
          status: res.status,
          retryAfter,
          description: String(data?.description || `HTTP ${res.status}`),
        };
      } catch (err) {
        if (attempt < maxAttempts) {
          await sleep(600 * attempt);
          continue;
        }
        return { ok: false, error: err?.message || "network error" };
      }
    }
    return { ok: false, error: "exhausted retries" };
  }

  function isTgLinked(sess) {
    return Boolean(sess?.tgMirrorEnabled && sess.tgThreadId !== null && sess.tgThreadId !== undefined && Number(sess.tgThreadId) >= 0);
  }

  function startTurnFeedback(session, messageId) {
    const { key, owner, tgThreadId } = session;
    if (!isTgLinked(session)) return null;
    const chatId = resolveChatId(owner);
    if (!chatId) return null;
    const expectedTid = Number(tgThreadId);
    return createTurnFeedback({
      owner: chatId,
      threadId: expectedTid,
      messageId,
      async call(method, payload, signal) {
        try {
          const linked = db.getSession(key, owner);
          if (!isTgLinked(linked) || Number(linked.tgThreadId) !== expectedTid) {
            return { ok: false, status: 403 };
          }
          const deadline = AbortSignal.timeout(3000);
          return await callBotWithRetry(method, payload, 1, signal ? AbortSignal.any([signal, deadline]) : deadline);
        } catch {
          return { ok: false };
        }
      },
    });
  }

  async function ensureTopicForSession(sessionKey, owner) {
    const sess = db.getSession(sessionKey, owner);
    if (!sess) return null;
    const chatId = resolveChatId(owner);
    if (!chatId) return null;
    if (sess.tgThreadId && sess.tgThreadId > 0) {
      if (!sess.tgMirrorEnabled) {
        return db.patchSession(sessionKey, owner, {
          telegramMirrorEnabled: true,
          touchUpdatedAt: false,
        });
      }
      return sess;
    }

    const topicName = shortenTopicTitle(sess.title || "Amadeus", 56) || "Amadeus";
    const created = await callBotWithRetry("createForumTopic", {
      chat_id: chatId,
      name: topicName,
    });
    const tid = Number(created?.result?.message_thread_id || 0);
    if (!created.ok || !tid) {
      return null;
    }

    return db.patchSession(sessionKey, owner, {
      tgThreadId: tid,
      telegramMirrorEnabled: true,
      touchUpdatedAt: false,
    });
  }

  async function renameTopicIfLinked(session, newTitle) {
    if (!session?.tgThreadId || !newTitle) return false;
    const chatId = resolveChatId(session.owner);
    if (!chatId) return false;
    const topicName = shortenTopicTitle(newTitle, 56);
    if (!topicName) return false;
    const res = await callBotWithRetry("editForumTopic", {
      chat_id: chatId,
      message_thread_id: session.tgThreadId,
      name: topicName,
    });
    return Boolean(res.ok);
  }

  async function sendSingleEntryToTopic(session, message, { mediaEntries = [] } = {}) {
    if (session.tgThreadId === null || session.tgThreadId === undefined || !message?.entryId) return 0;
    const chatId = resolveChatId(session.owner);
    if (!chatId) return 0;
    const tid = Number(session.tgThreadId);
    if (!Number.isInteger(tid) || tid < 0) return 0;

    if (db.hasTgLinkForEntry(message.entryId, tid)) {
      return 0;
    }

    const prefix =
      message.role === "user"
        ? message.origin?.source === "agent"
          ? `🤖 @kurisu${message.origin.sessionTitle ? ` (из «${message.origin.sessionTitle}»)` : ""}:\n`
          : "💻 Из Amadeus:\n"
        : "";
    const hasMedia = Array.isArray(mediaEntries) && mediaEntries.length > 0;
    const displayText = message.role === "assistant"
      ? cleanTelegramLocalLinks(message.text, hasMedia)
      : String(message.text || "");
    const fullText = displayText ? `${prefix}${displayText}` : prefix.trim();
    const chunks = splitTelegramText(fullText);

    let sentCount = 0;
    let topicMissing = false;

    for (const chunk of chunks) {
      const sent = await callBotWithRetry("sendMessage", {
        chat_id: chatId,
        ...(tid > 0 ? { message_thread_id: tid } : {}),
        text: chunk,
      });
      if (!sent.ok) {
        if (tid > 0 && /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(String(sent.description || ""))) {
          topicMissing = true;
        }
        break;
      }
      const msgId = Number(sent.result?.message_id || 0);
      if (msgId > 0) {
        db.recordTgLink({
          entryId: message.entryId,
          sessionKey: session.key,
          owner: session.owner,
          tgThreadId: tid,
          tgMessageId: msgId,
          direction: "outbound",
        });
        sentCount += 1;
      }
    }

    if (topicMissing) {
      // Topic was deleted in Telegram by user — unlink cleanly so UI reflects reality
      db.patchSession(session.key, session.owner, {
        tgThreadId: null,
        telegramMirrorEnabled: false,
        touchUpdatedAt: false,
      });
      return 0;
    }

    const token = typeof getBotToken === "function" ? getBotToken() : getBotToken;
    if (token && Array.isArray(mediaEntries) && mediaEntries.length > 0) {
      for (const entry of mediaEntries) {
        const fileRes = await telegramSendFile(
          token,
          { chatId, threadId: tid, entry },
          fetchImpl
        );
        const fMsgId = Number(fileRes?.message_id || 0);
        if (fMsgId > 0) {
          db.recordTgLink({
            entryId: message.entryId,
            sessionKey: session.key,
            owner: session.owner,
            tgThreadId: tid,
            tgMessageId: fMsgId,
            direction: "outbound",
          });
          sentCount += 1;
        }
      }
    }

    return sentCount;
  }

  function mirrorMessageAsync(sessionKey, owner, message, { mediaEntries = [], draftSettled } = {}) {
    return enqueueForSession(sessionKey, async () => {
      // Keep an already-sent draft from arriving after the durable reply.
      if (draftSettled) await draftSettled;
      const sess = db.getSession(sessionKey, owner);
      if (!isTgLinked(sess)) return 0;
      return sendSingleEntryToTopic(sess, message, { mediaEntries });
    });
  }

  function syncSessionToTelegram(sessionKey, owner) {
    return enqueueForSession(sessionKey, async () => {
      const initial = db.getSession(sessionKey, owner);
      if (!initial) {
        throw Object.assign(new Error("Сессия не найдена"), { status: 404 });
      }
      const hadTopic = Boolean(initial.tgThreadId && initial.tgThreadId > 0);
      let sess = await ensureTopicForSession(sessionKey, owner);
      if (!sess || !sess.tgThreadId) {
        throw Object.assign(new Error("Не удалось создать топик в Telegram"), { status: 502 });
      }

      const resolveFile = mediaStore
        ? (absPath, opts) => mediaStore.registerFile(owner, "main", absPath, opts)
        : null;

      let unsynced = db.listUnsyncedMessagesForTg(sessionKey, sess.tgThreadId, { resolveFile });
      let syncedCount = 0;

      for (const msg of unsynced) {
        const mediaEntries = [];
        const seenTokens = new Set();
        if (mediaStore && Array.isArray(msg.files)) {
          for (const f of msg.files) {
            if (f?.token && !seenTokens.has(f.token)) {
              const e = mediaStore.getForOwner(f.token, owner);
              if (e) {
                seenTokens.add(f.token);
                mediaEntries.push(e);
              }
            }
          }
        }
        if (mediaStore && Array.isArray(msg.artifacts)) {
          for (const a of msg.artifacts) {
            if (a?.path) {
              const reg = mediaStore.registerFile(owner, "main", a.path, { filename: a.name || "" });
              if (reg?.token && !seenTokens.has(reg.token)) {
                const e = mediaStore.getForOwner(reg.token, owner);
                if (e) {
                  seenTokens.add(reg.token);
                  mediaEntries.push(e);
                }
              }
            }
          }
        }
        const n = await sendSingleEntryToTopic(sess, msg, { mediaEntries });
        // If old topic was deleted in TG, recreate once and re-sync
        const refreshed = db.getSession(sessionKey, owner);
        if (!refreshed?.tgThreadId && hadTopic) {
          sess = await ensureTopicForSession(sessionKey, owner);
          if (!sess?.tgThreadId) break;
          unsynced = db.listUnsyncedMessagesForTg(sessionKey, sess.tgThreadId, { resolveFile });
          for (const m2 of unsynced) {
            syncedCount += await sendSingleEntryToTopic(sess, m2);
          }
          return { mode: "rebuilt", syncedCount, threadId: sess.tgThreadId };
        }
        syncedCount += n;
      }

      return {
        mode: !hadTopic ? "created" : syncedCount > 0 ? "appended" : "up_to_date",
        syncedCount,
        threadId: sess.tgThreadId,
      };
    });
  }

  async function deleteRewoundMessages(owner, tgMessagesToDelete = []) {
    const token = typeof getBotToken === "function" ? getBotToken() : getBotToken;
    const chatId = resolveChatId(owner);
    if (!token || !chatId || !Array.isArray(tgMessagesToDelete) || !tgMessagesToDelete.length) return 0;
    let deleted = 0;
    for (const item of tgMessagesToDelete) {
      if (!item?.tgMessageId) continue;
      const res = await telegramCall(
        token,
        "deleteMessage",
        { chat_id: chatId, message_id: item.tgMessageId },
        fetchImpl
      ).catch(() => null);
      if (res) deleted += 1;
    }
    return deleted;
  }

  return {
    startTurnFeedback,
    ensureTopicForSession,
    renameTopicIfLinked,
    mirrorMessageAsync,
    syncSessionToTelegram,
    deleteRewoundMessages,
  };
}
