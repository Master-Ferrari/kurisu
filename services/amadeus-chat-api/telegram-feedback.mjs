import { randomInt } from "node:crypto";
import { stripMediaDirectives } from "./media-store.mjs";

const DEFAULT_STALL_SOFT_MS = 10_000;
const DEFAULT_STALL_HARD_MS = 30_000;

export function emojiForTool(toolName = "") {
  const n = String(toolName || "").trim().toLowerCase();
  if (!n) return "👨‍💻";
  if (/(?:web|search_web|web_search|web_fetch|fetch|browser|url|http|curl)/i.test(n)) {
    return "⚡";
  }
  if (/(?:exec|bash|shell|command|read|write|edit|patch|file|list|search|grep|find|code|diff|pc_|amadeus_(?:list|read|edit|write|search|exec))/i.test(n)) {
    return "👨‍💻";
  }
  return "🔥";
}

// Send only the newest pending value, with one request in flight per method.
function latestUpdate(send, interval) {
  let wanted;
  let delivered;
  let pending;
  let closed = false;
  let final = false;
  let nextAt = 0;
  let timer;

  function schedule() {
    if (closed || pending || timer || wanted === delivered) return;
    const delay = nextAt - Date.now();
    if (delay > 0) {
      timer = setTimeout(() => { timer = null; schedule(); }, delay);
      timer.unref();
      return;
    }
    pending = flush();
  }

  async function flush() {
    const value = wanted;
    nextAt = Date.now() + interval;
    const result = await send(value);
    pending = null;
    if (result.ok) delivered = value;
    else if ([400, 401, 403, 404].includes(result.status) || result.retryAfter > 60) closed = true;
    else nextAt = Math.max(nextAt, Date.now() + (result.retryAfter || 3) * 1000);
    if (final && value === wanted) closed = true;
    schedule();
  }

  return {
    set(value, isFinal = false) {
      if (closed || final) return;
      wanted = value;
      final = isFinal;
      schedule();
    },
    stop() {
      closed = true;
      clearTimeout(timer);
      return pending;
    },
  };
}

// A turn's Telegram presence is transient and independent of the message outbox.
export function createTurnFeedback({
  call,
  owner,
  threadId = 0,
  messageId = 0,
  stallSoftMs = DEFAULT_STALL_SOFT_MS,
  stallHardMs = DEFAULT_STALL_HARD_MS,
}) {
  const tid = Number(threadId || 0);
  const topic = tid > 0
    ? { chat_id: Number(owner), message_thread_id: tid }
    : { chat_id: Number(owner) };
  const controller = new AbortController();
  const reactions = Number.isSafeInteger(messageId) && messageId > 0
    ? latestUpdate((emoji) => call("setMessageReaction", {
        chat_id: topic.chat_id,
        message_id: messageId,
        reaction: [{ type: "emoji", emoji }],
      }), 1100)
    : null;
  reactions?.set("👀");
  let reacted = false;
  let stallSoftTimer = null;
  let stallHardTimer = null;

  function clearStallTimers() {
    if (stallSoftTimer) { clearTimeout(stallSoftTimer); stallSoftTimer = null; }
    if (stallHardTimer) { clearTimeout(stallHardTimer); stallHardTimer = null; }
  }

  function resetStallTimers() {
    clearStallTimers();
    if (!reactions || controller.signal.aborted) return;
    if (stallSoftMs > 0) {
      stallSoftTimer = setTimeout(() => {
        stallSoftTimer = null;
        if (!controller.signal.aborted) reactions.set("🥱");
      }, stallSoftMs);
      stallSoftTimer.unref();
    }
    if (stallHardMs > 0) {
      stallHardTimer = setTimeout(() => {
        stallHardTimer = null;
        if (!controller.signal.aborted) reactions.set("😨");
      }, stallHardMs);
      stallHardTimer.unref();
    }
  }
  resetStallTimers();

  function react(emoji) {
    reacted = true;
    resetStallTimers();
    reactions?.set(emoji);
  }

  const draftId = randomInt(1, 0x7fffffff);
  const drafts = latestUpdate(async (rawText) => {
    if (rawText === "") {
      const result = await call("sendMessageDraft", { ...topic, draft_id: draftId, text: "" });
      // Older Bot API versions accept text drafts but reject the thinking placeholder.
      return result.status === 400 ? { ok: true } : result;
    }
    const { cleanText } = stripMediaDirectives(rawText);
    if (!cleanText) return { ok: true };
    let text = cleanText;
    if (text.length > 4096) {
      // Keep the newest text visible without cutting a UTF-16 surrogate pair.
      let start = text.length - 4095;
      if (/[\uDC00-\uDFFF]/u.test(text[start])) start++;
      text = "…" + text.slice(start);
    }
    return call("sendMessageDraft", { ...topic, draft_id: draftId, text });
  }, 1000);

  const thinkingTimer = setTimeout(() => {
    if (!reacted) reactions?.set("🤔");
    drafts.set("");
  }, 1600);
  thinkingTimer.unref();

  let typingInFlight = false;
  let nextTypingAt = 0;

  async function sendTyping() {
    if (typingInFlight || Date.now() < nextTypingAt) return;
    typingInFlight = true;
    try {
      const res = await call("sendChatAction", { ...topic, action: "typing" }, controller.signal);
      if (res.retryAfter) nextTypingAt = Date.now() + res.retryAfter * 1000;
      if ([400, 401, 403, 404].includes(res.status)) clearInterval(typingTimer);
    } finally {
      typingInFlight = false;
    }
  }

  const typingTimer = setInterval(sendTyping, 4000);
  typingTimer.unref();
  void sendTyping();

  return {
    tool(toolName = "") {
      react(emojiForTool(toolName));
    },
    writing(text) {
      react("✍");
      if (text) {
        clearTimeout(thinkingTimer);
        drafts.set(text);
      }
    },
    question() { react("🤔"); },
    finish(status) {
      if (controller.signal.aborted) return;
      clearTimeout(thinkingTimer);
      clearStallTimers();
      reactions?.set(status === "error" ? "😱" : status === "aborted" ? "😴" : "👍", true);
      clearInterval(typingTimer);
      controller.abort();
      return drafts.stop();
    },
  };
}
