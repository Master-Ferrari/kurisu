import { randomUUID } from "node:crypto";
import fs from "node:fs";

export const protocol = "amadeus/4";
export const callbacks = [
  "onThreadReady", "onPromptContext", "onDelta", "onStatus", "onSteps", "onSubagentEvent",
  "onTool", "onQuestion", "onContextBefore", "onTokenUsage", "onCompaction", "onCheckpoint", "onTitle",
];

export function credentials({ key, cert, ca }) {
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), ca: fs.readFileSync(ca),
    minVersion: "TLSv1.3", rejectUnauthorized: true, ALPNProtocols: [protocol] };
}

// Each direction owns its pending requests. A lost socket terminates them without replay.
export function channel(socket, handle, closed) {
  const pending = new Map();
  const max = 24 * 1024 * 1024;
  let buffer = "";
  socket.setEncoding("utf8");
  socket.setTimeout(45_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  function send(packet) {
    const line = JSON.stringify(packet) + "\n";
    if (socket.destroyed || Buffer.byteLength(line) > max || socket.writableLength > max) {
      socket.destroy();
      throw new Error("нода недоступна или превышен размер сообщения");
    }
    socket.write(line);
  }
  const heartbeat = setInterval(() => {
    if (!socket.destroyed) socket.write("\n");
  }, 12_000);
  socket.once("close", () => {
    clearInterval(heartbeat);
    for (const item of pending.values()) item.reject(new Error("соединение с нодой прервано"));
    pending.clear();
    closed?.();
  });
  function dispatch({ id, method, args, event, value, error }) {
    if (method) {
      Promise.resolve().then(() => handle(method, args, (event, value) => send({ id, event, value })))
        .then(value => send({ id, value }), err => send({ id, error: err.message || "ошибка ноды" }))
        .catch(() => socket.destroy());
      return;
    }
    const item = pending.get(id);
    if (!item) return;
    if (event) return item.notify?.(event, value);
    pending.delete(id);
    if (error) item.reject(new Error(String(error)));
    else item.resolve(value);
  }
  socket.on("data", chunk => {
    try {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.length > max) throw new Error("oversize");
        if (line) dispatch(JSON.parse(line));
      }
      if (buffer.length > max) socket.destroy();
    } catch { socket.destroy(); }
  });
  return {
    close: () => socket.destroy(),
    call(method, args, notify, timeout = 30_000) {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.get(id)?.reject(new Error("истекло время ожидания ноды"));
        pending.delete(id);
      }, timeout);
      return new Promise((resolve, reject) => {
        send({ id, method, args });
        pending.set(id, { resolve, reject, notify });
      }).finally(() => clearTimeout(timer));
    },
  };
}
