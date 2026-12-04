import { open } from "node:fs/promises";

// Codex stores its own context counter in the thread rollout. Scan backwards so
// reopening settings usually reads just the last block, even in long chats.
export async function readRolloutUsage(filePath) {
  const file = await open(filePath, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let position = (await file.stat()).size;
    let carry = "";
    while (position > 0) {
      const size = Math.min(position, chunk.length);
      position -= size;
      const { bytesRead } = await file.read(chunk, 0, size, position);
      if (bytesRead !== size) return null;
      // Only ASCII protocol fields are needed. latin1 also preserves split byte boundaries.
      const lines = chunk.toString("latin1", 0, size).split("\n");
      lines[lines.length - 1] += carry;
      for (let i = lines.length - 1; i >= (position ? 1 : 0); i--) {
        const line = lines[i];
        const header = line.slice(0, 256).split('"payload"')[0];
        if (/"type"\s*:\s*"compacted"/.test(header)) return null;
        if (!/"type"\s*:\s*"event_msg"/.test(header)) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const event = record.payload;
        if (["task_started", "turn_started", "thread_rolled_back"].includes(event?.type)) return null;
        if (event?.type !== "token_count" || !event.info) continue;
        const used = event.info.last_token_usage?.total_tokens;
        return Number.isSafeInteger(used) && used >= 0
          ? { contextUsed: used, contextLimit: event.info.model_context_window || 0,
              reportedAt: Date.parse(record.timestamp) || 0 }
          : null;
      }
      // Tool output and image records can span many blocks. Their bodies are irrelevant.
      carry = lines[0].slice(0, chunk.length);
    }
    return null;
  } finally {
    await file.close();
  }
}

// ACP may send restored usage immediately before or after its session/load reply.
export async function readUsageOnLoad(client, threadId, load) {
  const report = Promise.withResolvers();
  client.usageReaders.set(threadId, report.resolve);
  let timer;
  try {
    await load();
    timer = setTimeout(() => report.resolve(null), 1500);
    return await report.promise;
  } finally {
    clearTimeout(timer);
    client.usageReaders.delete(threadId);
  }
}
