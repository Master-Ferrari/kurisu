// A turn's Telegram presence is transient and independent of the message outbox.
export function createTurnFeedback({ call, owner, threadId }) {
  const topic = { chat_id: Number(owner), message_thread_id: threadId };
  const controller = new AbortController();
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
    finish() {
      clearInterval(typingTimer);
      controller.abort();
    },
  };
}
