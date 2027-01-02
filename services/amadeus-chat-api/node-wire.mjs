import { randomUUID } from "node:crypto";
import fs from "node:fs";

export const protocol = "amadeus/4";
export const callbacks = [
  "onThreadReady", "onPromptContext", "onDelta", "onStatus", "onSteps", "onSubagentEvent",
  "onTool", "onQuestion", "onContextBefore", "onTokenUsage", "onCompaction", "onCheckpoint", "onTitle",
];
export const droppableCallbacks = new Set([
  "onCheckpoint", "onDelta", "onStatus", "onSteps", "onSubagentEvent",
]);

export const WIRE_MAX_BYTES = 24 * 1024 * 1024;
export const PLUGIN_UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
export const PLUGIN_UPLOAD_CHUNK_BYTES = 1024 * 1024;
export const PLUGIN_UPLOAD_PATHS = Object.freeze([
  "/internal/plugin-asset-upload",
  "/internal/plugin-native-upload",
]);
export const WIRE_NOTIFY_HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const WIRE_DROPPABLE_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_EXEC_COMMAND_CHARS = 4096;
export const MAX_EXEC_OUTPUT_CHARS = 16_384;
export const MAX_EXEC_CWD_CHARS = 1024;
export const MAX_TURN_EXECS = 200;
export const MAX_TURN_EXECS_BYTES = 1_500_000;
export const CHECKPOINT_MIN_INTERVAL_MS = 1500;

const EXEC_CMD_TRUNC_SUFFIX =
  "\n… [обрезано Amadeus: команда > 4096 симв.; не передавай большие тексты/base64 в аргументах shell — пиши через скрипт или файловые инструменты]";
const EXEC_COMPACT_SUFFIX = "… [уплотнено Amadeus]";
const RECENT_UNCOMPACTED_EXECS = 20;
const COMPACT_EXEC_FIELD_CHARS = 512;

function clipWithSuffix(text, maxChars, suffix) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return { text: s, clipped: false, originalLen: s.length };
  const keep = Math.max(0, maxChars - suffix.length);
  return { text: s.slice(0, keep) + suffix, clipped: true, originalLen: s.length };
}

function execEntryChars(entry) {
  if (!entry || typeof entry !== "object") return 0;
  return (
    String(entry.command || "").length +
    String(entry.output || "").length +
    String(entry.cwd || "").length
  );
}

export function createTurnLimitTracker({
  maxCommandChars = MAX_EXEC_COMMAND_CHARS,
  maxOutputChars = MAX_EXEC_OUTPUT_CHARS,
  maxCwdChars = MAX_EXEC_CWD_CHARS,
  maxExecs = MAX_TURN_EXECS,
  maxExecsBytes = MAX_TURN_EXECS_BYTES,
} = {}) {
  let oversizedCommandCount = 0;
  let maxCommandSeen = 0;
  let compactedExecs = false;
  let droppedExecs = 0;
  let droppedProgressCount = 0;
  let maxDroppedBytes = 0;
  const droppedReasons = new Set();

  function pushExec(execs, rawEntry) {
    if (!Array.isArray(execs) || !rawEntry || typeof rawEntry !== "object") return null;
    const rawCmd = String(rawEntry.command ?? "");
    const clippedCmd = clipWithSuffix(rawCmd, maxCommandChars, EXEC_CMD_TRUNC_SUFFIX);
    if (clippedCmd.clipped) {
      oversizedCommandCount++;
      if (clippedCmd.originalLen > maxCommandSeen) maxCommandSeen = clippedCmd.originalLen;
    }
    const rawCwd = String(rawEntry.cwd ?? "");
    const cwd = rawCwd.length > maxCwdChars ? rawCwd.slice(0, maxCwdChars) : rawCwd;
    const rawOut = String(rawEntry.output ?? "");
    const output = rawOut.length > maxOutputChars ? rawOut.slice(0, maxOutputChars) : rawOut;

    const normalized = {
      ...rawEntry,
      command: clippedCmd.text,
      cwd,
      output,
    };
    execs.push(normalized);

    let totalChars = 0;
    for (const item of execs) totalChars += execEntryChars(item);

    if (totalChars > maxExecsBytes) {
      const compactBefore = Math.max(0, execs.length - RECENT_UNCOMPACTED_EXECS);
      for (let i = 0; i < compactBefore && totalChars > maxExecsBytes; i++) {
        const item = execs[i];
        if (!item) continue;
        const before = execEntryChars(item);
        if (String(item.output || "").length > COMPACT_EXEC_FIELD_CHARS) {
          item.output = clipWithSuffix(item.output, COMPACT_EXEC_FIELD_CHARS, EXEC_COMPACT_SUFFIX).text;
          compactedExecs = true;
        }
        if (String(item.command || "").length > COMPACT_EXEC_FIELD_CHARS) {
          item.command = clipWithSuffix(item.command, COMPACT_EXEC_FIELD_CHARS, EXEC_COMPACT_SUFFIX).text;
          compactedExecs = true;
        }
        totalChars -= before - execEntryChars(item);
      }
      while (execs.length > 1 && totalChars > maxExecsBytes) {
        const removed = execs.shift();
        totalChars -= execEntryChars(removed);
        droppedExecs++;
      }
    }

    if (execs.length > maxExecs) {
      const excess = execs.length - maxExecs;
      execs.splice(0, excess);
      droppedExecs += excess;
    }

    return normalized;
  }

  function recordWireDrop(reason, _event, bytes = 0) {
    if (reason !== "backpressure" && reason !== "oversize") return;
    droppedProgressCount++;
    droppedReasons.add(reason);
    if (Number.isFinite(bytes) && bytes > maxDroppedBytes) maxDroppedBytes = bytes;
  }

  function getNotices() {
    const notices = [];
    if (oversizedCommandCount > 0) {
      notices.push(
        `Команды shell превысили лимит ${maxCommandChars} символов (${oversizedCommandCount} раз, макс. ${maxCommandSeen} симв.) и были обрезаны в журнале: не передавай большие тексты, base64 или бинарные чанки в аргументах bash/echo — создавай файлы напрямую через скрипт или файловые инструменты.`
      );
    }
    if (compactedExecs || droppedExecs > 0) {
      const detail = droppedExecs > 0
        ? `скрыто старых команд: ${droppedExecs}`
        : "уплотнён журнал старых команд";
      notices.push(
        `Журнал команд за ход превысил защитный бюджет (${detail}): не выполняй десятки мелких команд записи/вывода подряд — объединяй серийные операции в один скрипт.`
      );
    }
    if (droppedProgressCount > 0) {
      const sizePart = maxDroppedBytes >= 1024 * 1024
        ? `, пиковый размер ${(maxDroppedBytes / (1024 * 1024)).toFixed(1)} МБ`
        : "";
      const reasonPart = droppedReasons.has("oversize") && droppedReasons.has("backpressure")
        ? "большой объём пакетов и очередь отправки"
        : droppedReasons.has("oversize")
          ? "превышен размер промежуточного снимка"
          : "переполнение очереди отправки";
      notices.push(
        `Часть промежуточных обновлений хода была отброшена ограничителем канала ноды (${droppedProgressCount} раз: ${reasonPart}${sizePart}): уменьшай объём данных и частоту команд за один ход, чтобы не перегружать соединение.`
      );
    }
    return notices;
  }

  return { pushExec, recordWireDrop, getNotices };
}

export function createCheckpointThrottle(emit, { minIntervalMs = CHECKPOINT_MIN_INTERVAL_MS } = {}) {
  let lastAt = 0;
  let timer = null;
  let disposed = false;

  function fire() {
    if (disposed) return;
    lastAt = Date.now();
    emit();
  }

  return {
    trigger() {
      if (disposed) return;
      const now = Date.now();
      const elapsed = now - lastAt;
      if (lastAt === 0 || elapsed >= minIntervalMs) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        fire();
        return;
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          fire();
        }, Math.max(1, minIntervalMs - elapsed));
        timer.unref?.();
      }
    },
    cancel() {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function formatLimitFeedbackForAgent(notices) {
  const list = Array.isArray(notices)
    ? [...new Set(notices.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 4)
    : [];
  if (!list.length) return "";
  return [
    "[Amadeus — обратная связь по защитным ограничителям с прошлого хода:",
    ...list.map((line) => `- ${line}`),
    "Учти это в дальнейших действиях, чтобы не перегружать канал ноды и не терять прогресс.]",
  ].join("\n");
}

export function credentials({ key, cert, ca }) {
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), ca: fs.readFileSync(ca),
    minVersion: "TLSv1.3", rejectUnauthorized: true, ALPNProtocols: [protocol] };
}

// Each direction owns its pending requests. A lost socket terminates them without replay.
export function channel(socket, handle, closed, opts = {}) {
  const pending = new Map();
  const max = Number(opts.max) > 0 ? Number(opts.max) : WIRE_MAX_BYTES;
  const notifyHighWater = Number(opts.notifyHighWater) > 0 ? Number(opts.notifyHighWater) : WIRE_NOTIFY_HIGH_WATER_BYTES;
  const droppableMaxBytes = Number(opts.droppableMaxBytes) > 0 ? Number(opts.droppableMaxBytes) : WIRE_DROPPABLE_MAX_BYTES;
  let buffer = "";
  socket.setEncoding("utf8");
  socket.setTimeout(45_000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  function send(packet) {
    if (socket.destroyed) {
      throw new Error("нода недоступна");
    }
    const line = JSON.stringify(packet) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > max) {
      throw Object.assign(
        new Error(`превышен лимит размера сообщения ноды (${Math.max(1, Math.round(max / (1024 * 1024)))} МБ)`),
        { code: "WIRE_OVERSIZE" }
      );
    }
    if (socket.writableLength > max) {
      socket.destroy();
      throw new Error("переполнен буфер отправки канала ноды");
    }
    socket.write(line);
  }
  function sendNotify(id, event, value, notifyOpts = {}) {
    if (notifyOpts?.droppable) {
      if (socket.destroyed) return { ok: false, dropped: true, reason: "closed", bytes: 0 };
      if (socket.writableLength > notifyHighWater) {
        return { ok: false, dropped: true, reason: "backpressure", bytes: socket.writableLength };
      }
      const line = JSON.stringify({ id, event, value }) + "\n";
      const bytes = Buffer.byteLength(line);
      if (bytes > droppableMaxBytes || socket.writableLength + bytes > max) {
        return { ok: false, dropped: true, reason: "oversize", bytes };
      }
      socket.write(line);
      return { ok: true, dropped: false, reason: "", bytes };
    }
    send({ id, event, value });
    return { ok: true, dropped: false, reason: "", bytes: 0 };
  }
  const heartbeat = setInterval(() => {
    if (!socket.destroyed) socket.write("\n");
  }, 12_000);
  heartbeat.unref?.();
  socket.once("close", () => {
    clearInterval(heartbeat);
    for (const item of pending.values()) item.reject(new Error("соединение с нодой прервано"));
    pending.clear();
    closed?.();
  });
  function dispatch({ id, method, args, event, value, error }) {
    if (method) {
      Promise.resolve().then(() => handle(method, args, (event, value, notifyOpts) => sendNotify(id, event, value, notifyOpts)))
        .then(
          value => {
            try {
              send({ id, value });
            } catch (err) {
              if (err?.code === "WIRE_OVERSIZE" && !socket.destroyed) {
                send({ id, error: err.message });
                return;
              }
              throw err;
            }
          },
          err => send({ id, error: String(err?.message || "ошибка ноды").slice(0, 4096) })
        )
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
