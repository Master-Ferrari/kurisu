import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";

export const EMAIL_MODES = Object.freeze(["disabled", "smtp", "http"]);

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 120_000;
const MAX_SMTP_LINE_BYTES = 64 * 1024;
const MAX_SMTP_RESPONSE_LINES = 128;

const HEADER_INJECTION_RE = /[\r\n\0]/;
const EMAIL_FORBIDDEN_CHARS_RE = /[\x00-\x20\x7f\s<>'"`\\]/;
const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&*+/=?^_{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[A-Za-z0-9-]+$/;
const ALPHA_TLD_RE = /^[A-Za-z]{2,63}$/;
const PUNYCODE_TLD_RE = /^xn--[A-Za-z0-9-]{2,59}$/i;

function createEmailError(message, { code = "EMAIL_ERROR", status = 400, ...extra } = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

function hasControlHeaderChars(value) {
  return typeof value === "string" && HEADER_INJECTION_RE.test(value);
}

function assertHeaderSafe(value, fieldName) {
  if (typeof value !== "string") {
    throw createEmailError(`Поле ${fieldName} должно быть строкой`, {
      code: "EMAIL_INVALID_FIELD",
      status: 400,
    });
  }
  if (HEADER_INJECTION_RE.test(value)) {
    throw createEmailError(`Недопустимые управляющие символы (CRLF/NUL) в поле ${fieldName}`, {
      code: "EMAIL_HEADER_INJECTION",
      status: 400,
    });
  }
}

export function normalizeEmailAddress(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toLowerCase();
}

export function isValidEmailAddress(raw) {
  if (typeof raw !== "string") return false;
  if (raw.length < 5 || raw.length > 254) return false;
  if (EMAIL_FORBIDDEN_CHARS_RE.test(raw)) return false;

  const atIndex = raw.indexOf("@");
  if (atIndex <= 0 || atIndex !== raw.lastIndexOf("@")) return false;

  const local = raw.slice(0, atIndex);
  const domain = raw.slice(atIndex + 1);

  if (local.length < 1 || local.length > 64) return false;
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!EMAIL_LOCAL_RE.test(local)) return false;

  return isValidEmailDomain(domain);
}

function isValidEmailDomain(domain) {
  if (typeof domain !== "string") return false;
  if (domain.length < 4 || domain.length > 253) return false;
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return false;
  }
  const labels = domain.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return false;
    if (label.startsWith("-") || label.endsWith("-")) return false;
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  return ALPHA_TLD_RE.test(tld) || PUNYCODE_TLD_RE.test(tld);
}

function stripIpv6Brackets(host) {
  return String(host || "").trim().replace(/^\[(.*)\]$/, "$1");
}

export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== "string") return false;
  const host = stripIpv6Brackets(rawHost).toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    return (
      Number(ipv4Match[1]) <= 255 &&
      Number(ipv4Match[2]) <= 255 &&
      Number(ipv4Match[3]) <= 255
    );
  }
  return false;
}

function isValidSmtpHost(rawHost) {
  if (typeof rawHost !== "string") return false;
  if (hasControlHeaderChars(rawHost)) return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.length > 255 || /\s/.test(trimmed)) return false;
  if (trimmed === "localhost") return true;

  const unbracketed = stripIpv6Brackets(trimmed);
  if (net.isIP(unbracketed) !== 0) {
    // Raw IPv6 must either be unbracketed or properly bracketed [::1]
    if (trimmed.startsWith("[") && !trimmed.endsWith("]")) return false;
    if (!trimmed.startsWith("[") && trimmed.endsWith("]")) return false;
    return true;
  }
  if (trimmed.includes("[") || trimmed.includes("]") || trimmed.includes(":")) return false;

  // Domain or single-label container/service hostname (e.g. mailpit, postfix, smtp.example.com)
  if (trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.includes("..")) return false;
  const labels = trimmed.split(".");
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return false;
    if (label.startsWith("-") || label.endsWith("-")) return false;
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }
  if (labels.length === 1) {
    return /[a-z]/i.test(labels[0]);
  }
  const tld = labels[labels.length - 1];
  return ALPHA_TLD_RE.test(tld) || PUNYCODE_TLD_RE.test(tld);
}

function parseAndValidateHttpApiUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw createEmailError("Не указан URL HTTP-провайдера почты", {
      code: "EMAIL_INVALID_URL",
      status: 400,
    });
  }
  assertHeaderSafe(rawUrl, "apiUrl");
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw createEmailError("Не указан URL HTTP-провайдера почты", {
      code: "EMAIL_INVALID_URL",
      status: 400,
    });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createEmailError("Некорректный URL HTTP-провайдера почты", {
      code: "EMAIL_INVALID_URL",
      status: 400,
    });
  }
  if (parsed.username || parsed.password) {
    throw createEmailError("URL почтового API не должен содержать логин или пароль", {
      code: "EMAIL_INVALID_URL",
      status: 400,
    });
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:") {
    if (isLoopbackHost(parsed.hostname)) {
      return parsed;
    }
    throw createEmailError("Для внешних HTTP-провайдеров почты обязателен HTTPS", {
      code: "EMAIL_HTTPS_REQUIRED",
      status: 400,
    });
  }
  throw createEmailError("Поддерживаются только протоколы https:// (и http:// для loopback)", {
    code: "EMAIL_INVALID_URL",
    status: 400,
  });
}

function maskSecretHint(secret, { keepPrefix = false } = {}) {
  const s = typeof secret === "string" ? secret : "";
  if (!s) return "";
  if (s.length <= 8) return "***";
  if (keepPrefix && s.length >= 12) {
    return `${s.slice(0, 3)}***${s.slice(-2)}`;
  }
  return `***${s.slice(-2)}`;
}

function isMaskPlaceholder(rawVal, existingSecret = "", opts = {}) {
  if (rawVal === undefined || rawVal === null) return true;
  if (typeof rawVal !== "string") return false;
  const trimmed = rawVal.trim();
  if (trimmed === "" || trimmed === "***") return true;
  if (/^\*{3,}$/.test(trimmed) || /^•{3,}$/.test(trimmed)) return true;
  if (existingSecret) {
    const hint = maskSecretHint(existingSecret, opts);
    if (hint && trimmed === hint) return true;
  }
  return false;
}

function resolveConfigSecret(rawVal, existingVal, { keepSecret, clearSecret, fieldName, keepPrefix = false }) {
  if (rawVal !== undefined && rawVal !== null) {
    assertHeaderSafe(rawVal, fieldName);
  }
  const safeExisting =
    typeof existingVal === "string" && !hasControlHeaderChars(existingVal) ? existingVal : "";

  if (clearSecret) return "";

  if (isMaskPlaceholder(rawVal, safeExisting, { keepPrefix })) {
    return keepSecret ? safeExisting : "";
  }
  return keepPrefix ? rawVal.trim() : rawVal;
}

function normalizeTimeoutMs(rawTimeout, fallback = DEFAULT_TIMEOUT_MS, { strict = true } = {}) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === "") {
    return fallback;
  }
  const num = Number(rawTimeout);
  if (!Number.isFinite(num) || num < MIN_TIMEOUT_MS || num > MAX_TIMEOUT_MS) {
    if (!strict) return fallback;
    throw createEmailError(
      `Некорректный таймаут почты (допустимо от ${MIN_TIMEOUT_MS} до ${MAX_TIMEOUT_MS} мс)`,
      { code: "EMAIL_INVALID_TIMEOUT", status: 400 }
    );
  }
  return Math.round(num);
}

function normalizePort(rawPort, fallback, { strict = true } = {}) {
  if (rawPort === undefined || rawPort === null || rawPort === "") {
    return fallback;
  }
  const num = Number(rawPort);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    if (!strict) return fallback;
    throw createEmailError("Некорректный порт SMTP (допустимо 1–65535)", {
      code: "EMAIL_INVALID_PORT",
      status: 400,
    });
  }
  return num;
}

export function normalizeEmailConfig(raw, existingConfig = null) {
  const prev = existingConfig && typeof existingConfig === "object" ? existingConfig : {};
  const input = raw && typeof raw === "object" ? raw : {};

  let mode = prev.mode && EMAIL_MODES.includes(prev.mode) ? prev.mode : "disabled";
  if (input.mode !== undefined && input.mode !== null && String(input.mode).trim() !== "") {
    const candidateMode = String(input.mode).trim().toLowerCase();
    if (!EMAIL_MODES.includes(candidateMode)) {
      throw createEmailError(`Неизвестный режим отправки почты: ${candidateMode}`, {
        code: "EMAIL_INVALID_MODE",
        status: 400,
      });
    }
    mode = candidateMode;
  }

  const keepSecret = input.keepSecret !== false;
  const clearAllSecrets = input.clearSecret === true;

  const rawFrom = input.from !== undefined ? input.from : prev.from ?? "";
  if (rawFrom !== undefined && rawFrom !== null) {
    assertHeaderSafe(String(rawFrom), "from");
  }
  const from = normalizeEmailAddress(String(rawFrom ?? ""));

  const rawFromName = input.fromName !== undefined ? input.fromName : prev.fromName ?? "";
  if (rawFromName !== undefined && rawFromName !== null) {
    assertHeaderSafe(String(rawFromName), "fromName");
  }
  const fromName = String(rawFromName ?? "").trim();
  if (fromName.length > 128) {
    throw createEmailError("Имя отправителя слишком длинное (максимум 128 символов)", {
      code: "EMAIL_INVALID_FROM_NAME",
      status: 400,
    });
  }

  const prevTimeout = normalizeTimeoutMs(prev.timeoutMs, DEFAULT_TIMEOUT_MS, { strict: false });
  const timeoutMs = normalizeTimeoutMs(input.timeoutMs, prevTimeout, { strict: true });

  const rawHost = input.host !== undefined ? input.host : prev.host ?? "";
  if (rawHost !== undefined && rawHost !== null) {
    assertHeaderSafe(String(rawHost), "host");
  }
  const host = String(rawHost ?? "").trim().toLowerCase();

  const rawUser = input.user !== undefined ? input.user : prev.user ?? "";
  if (rawUser !== undefined && rawUser !== null) {
    assertHeaderSafe(String(rawUser), "user");
  }
  const user = String(rawUser ?? "").trim();

  const rawApiUrl = input.apiUrl !== undefined ? input.apiUrl : prev.apiUrl ?? "";
  if (rawApiUrl !== undefined && rawApiUrl !== null) {
    assertHeaderSafe(String(rawApiUrl), "apiUrl");
  }
  let apiUrl = String(rawApiUrl ?? "").trim();

  const pass = resolveConfigSecret(input.pass, prev.pass, {
    keepSecret,
    clearSecret: clearAllSecrets || input.clearPass === true,
    fieldName: "pass",
    keepPrefix: false,
  });

  const apiKey = resolveConfigSecret(input.apiKey, prev.apiKey, {
    keepSecret,
    clearSecret: clearAllSecrets || input.clearApiKey === true,
    fieldName: "apiKey",
    keepPrefix: true,
  });

  const prevPortGuess = normalizePort(prev.port, 587, { strict: false });
  let secure;
  if (typeof input.secure === "boolean") {
    secure = input.secure;
  } else if (input.port !== undefined && input.port !== null && input.port !== "" && typeof prev.secure !== "boolean") {
    secure = Number(input.port) === 465;
  } else if (typeof prev.secure === "boolean") {
    secure = prev.secure;
  } else {
    secure = prevPortGuess === 465;
  }

  const defaultPort = secure ? 465 : 587;
  const fallbackPort =
    input.secure !== undefined && input.port === undefined && prev.port === undefined
      ? defaultPort
      : normalizePort(prev.port, defaultPort, { strict: false });
  const port = normalizePort(input.port, fallbackPort, { strict: mode === "smtp" || input.port !== undefined });

  const allowPlainLocal =
    typeof input.allowPlainLocal === "boolean"
      ? input.allowPlainLocal
      : Boolean(prev.allowPlainLocal);

  let starttls;
  if (typeof input.starttls === "boolean") {
    starttls = input.starttls;
  } else if (secure) {
    starttls = false;
  } else if (host && !isLoopbackHost(host)) {
    starttls = true;
  } else if (typeof prev.starttls === "boolean" && !prev.secure) {
    starttls = prev.starttls;
  } else {
    starttls = true;
  }

  if (mode === "smtp") {
    if (!from || !isValidEmailAddress(from)) {
      throw createEmailError("Укажи корректный email отправителя (from)", {
        code: "EMAIL_INVALID_FROM",
        status: 400,
      });
    }
    if (!host || !isValidSmtpHost(host)) {
      throw createEmailError("Укажи корректный SMTP-хост (домен или IP без порта)", {
        code: "EMAIL_INVALID_HOST",
        status: 400,
      });
    }
    if (!secure && starttls === false && !(isLoopbackHost(host) && allowPlainLocal)) {
      throw createEmailError(
        "Отправка SMTP без TLS/STARTTLS запрещена для внешних хостов (и без allowPlainLocal на loopback)",
        { code: "EMAIL_TLS_REQUIRED", status: 400 }
      );
    }
  } else if (mode === "http") {
    if (!from || !isValidEmailAddress(from)) {
      throw createEmailError("Укажи корректный email отправителя (from)", {
        code: "EMAIL_INVALID_FROM",
        status: 400,
      });
    }
    const parsedUrl = parseAndValidateHttpApiUrl(apiUrl);
    apiUrl = parsedUrl.toString();
  } else if (from && !isValidEmailAddress(from) && input.from !== undefined && String(input.from).trim() !== "") {
    throw createEmailError("Укажи корректный email отправителя (from)", {
      code: "EMAIL_INVALID_FROM",
      status: 400,
    });
  }

  return {
    mode,
    from,
    fromName,
    timeoutMs,
    host,
    port,
    secure,
    starttls,
    allowPlainLocal,
    user,
    pass,
    apiUrl,
    apiKey,
  };
}

export function isEmailDeliveryConfigured(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  const mode = typeof cfg.mode === "string" ? cfg.mode.trim().toLowerCase() : "";
  if (mode !== "smtp" && mode !== "http") return false;

  if (typeof cfg.from !== "string" || hasControlHeaderChars(cfg.from)) return false;
  const from = normalizeEmailAddress(cfg.from);
  if (!isValidEmailAddress(from)) return false;

  if (cfg.fromName !== undefined && cfg.fromName !== null) {
    if (typeof cfg.fromName !== "string" || hasControlHeaderChars(cfg.fromName) || cfg.fromName.trim().length > 128) {
      return false;
    }
  }

  if (mode === "smtp") {
    if (typeof cfg.host !== "string" || !isValidSmtpHost(cfg.host)) return false;
    const host = cfg.host.trim().toLowerCase();
    const secure = Boolean(cfg.secure);
    const port = cfg.port === undefined || cfg.port === null || cfg.port === "" ? (secure ? 465 : 587) : Number(cfg.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (cfg.user !== undefined && cfg.user !== null && (typeof cfg.user !== "string" || hasControlHeaderChars(cfg.user))) {
      return false;
    }
    if (cfg.pass !== undefined && cfg.pass !== null && (typeof cfg.pass !== "string" || hasControlHeaderChars(cfg.pass))) {
      return false;
    }
    const starttls = cfg.starttls !== false;
    const allowPlainLocal = Boolean(cfg.allowPlainLocal);
    if (!secure && !starttls && !(isLoopbackHost(host) && allowPlainLocal)) {
      return false;
    }
    return true;
  }

  if (mode === "http") {
    try {
      parseAndValidateHttpApiUrl(cfg.apiUrl);
    } catch {
      return false;
    }
    if (
      cfg.apiKey !== undefined &&
      cfg.apiKey !== null &&
      (typeof cfg.apiKey !== "string" || hasControlHeaderChars(cfg.apiKey))
    ) {
      return false;
    }
    return true;
  }

  return false;
}

export function maskEmailConfig(cfg) {
  const src = cfg && typeof cfg === "object" ? cfg : {};
  const mode = typeof src.mode === "string" && EMAIL_MODES.includes(src.mode) ? src.mode : "disabled";
  const secure = Boolean(src.secure);
  const host = typeof src.host === "string" ? src.host.trim().toLowerCase() : "";
  const port = normalizePort(src.port, secure ? 465 : 587, { strict: false });
  const starttls = secure
    ? Boolean(src.starttls)
    : host && !isLoopbackHost(host)
      ? src.starttls !== false
      : src.starttls !== false;
  const pass = typeof src.pass === "string" ? src.pass : "";
  const apiKey = typeof src.apiKey === "string" ? src.apiKey : "";

  return {
    mode,
    configured: isEmailDeliveryConfigured(src),
    from: typeof src.from === "string" ? normalizeEmailAddress(src.from) : "",
    fromName: typeof src.fromName === "string" ? src.fromName.trim() : "",
    timeoutMs: normalizeTimeoutMs(src.timeoutMs, DEFAULT_TIMEOUT_MS, { strict: false }),
    host,
    port,
    secure,
    starttls,
    allowPlainLocal: Boolean(src.allowPlainLocal),
    user: typeof src.user === "string" ? src.user.trim() : "",
    hasPass: Boolean(pass),
    passMasked: maskSecretHint(pass, { keepPrefix: false }),
    apiUrl: typeof src.apiUrl === "string" ? src.apiUrl.trim() : "",
    hasApiKey: Boolean(apiKey),
    apiKeyMasked: maskSecretHint(apiKey, { keepPrefix: true }),
  };
}

export function encodeMimeHeaderUtf8(value) {
  assertHeaderSafe(value, "header");
  if (!value) return "";
  // Split into chunks <= 45 UTF-8 bytes on code-point boundaries so each RFC 2047 word stays <= 75 chars
  const chunks = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (current && currentBytes + chBytes > 45) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) chunks.push(current);
  return chunks
    .map((chunk) => `=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`)
    .join("\r\n ");
}

function formatMimeFromHeader(from, fromName) {
  if (!fromName) return `<${from}>`;
  if (/^[A-Za-z0-9 _.-]+$/.test(fromName) && !fromName.includes("..")) {
    return `${fromName} <${from}>`;
  }
  return `${encodeMimeHeaderUtf8(fromName)} <${from}>`;
}

function formatHttpFromField(from, fromName) {
  if (!fromName) return from;
  if (/["<>()[\]:;,\\@]/.test(fromName)) {
    const escaped = fromName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}" <${from}>`;
  }
  return `${fromName} <${from}>`;
}

function formatRfc5322Date(date = new Date()) {
  return date.toUTCString().replace(/GMT$/, "+0000");
}

function wrapBase64Lines(buf) {
  const b64 = buf.toString("base64");
  if (!b64) return "";
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function normalizeCrLf(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n/g, "\r\n");
}

export function dotStuffSmtpData(rawMessage) {
  const normalized = normalizeCrLf(rawMessage).replace(/\r\n$/, "");
  const lines = normalized.split("\r\n");
  const stuffed = lines.map((line) => (line.startsWith(".") ? `.${line}` : line));
  return `${stuffed.join("\r\n")}\r\n.\r\n`;
}

export function buildMimeEmail({
  from,
  fromName = "",
  to,
  subject,
  text,
  date = new Date(),
  messageId = "",
  bodyEncoding = "base64",
}) {
  assertHeaderSafe(from, "from");
  assertHeaderSafe(fromName, "fromName");
  assertHeaderSafe(to, "to");
  assertHeaderSafe(subject, "subject");

  const cleanFrom = normalizeEmailAddress(from);
  const cleanTo = normalizeEmailAddress(to);
  if (!isValidEmailAddress(cleanFrom)) {
    throw createEmailError("Некорректный email отправителя (from)", {
      code: "EMAIL_INVALID_FROM",
      status: 400,
    });
  }
  if (!isValidEmailAddress(cleanTo)) {
    throw createEmailError("Некорректный email получателя (to)", {
      code: "EMAIL_INVALID_TO",
      status: 400,
    });
  }

  const cleanFromName = fromName.trim();
  const domain = cleanFrom.split("@")[1] || "localhost";
  const msgId = messageId || `<${crypto.randomUUID()}@${domain}>`;
  assertHeaderSafe(msgId, "Message-ID");

  const normalizedBody = normalizeCrLf(text);
  const use8Bit = bodyEncoding === "8bit";
  const encodedBody = use8Bit
    ? normalizedBody
    : wrapBase64Lines(Buffer.from(normalizedBody, "utf8"));

  const headers = [
    `From: ${formatMimeFromHeader(cleanFrom, cleanFromName)}`,
    `To: <${cleanTo}>`,
    `Subject: ${encodeMimeHeaderUtf8(subject.trim())}`,
    `Date: ${formatRfc5322Date(date)}`,
    `Message-ID: ${msgId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Transfer-Encoding: ${use8Bit ? "8bit" : "base64"}`,
  ];

  return {
    messageId: msgId,
    raw: `${headers.join("\r\n")}\r\n\r\n${encodedBody}`,
  };
}

function createSmtpLineReader(socket) {
  let buffer = Buffer.alloc(0);
  let closed = false;
  let socketError = null;
  let pendingResolve = null;
  let pendingReject = null;
  let responseLines = [];
  let expectedCode = null;

  function cleanupPending() {
    pendingResolve = null;
    pendingReject = null;
  }

  function failPending(err) {
    if (pendingReject) {
      const rej = pendingReject;
      cleanupPending();
      rej(err);
    }
  }

  function tryDrainResponse() {
    while (pendingResolve) {
      const nlIndex = buffer.indexOf(0x0a); // '\n'
      if (nlIndex === -1) {
        if (buffer.length > MAX_SMTP_LINE_BYTES) {
          failPending(
            createEmailError("Превышен максимальный размер строки ответа SMTP", {
              code: "EMAIL_SMTP_PROTOCOL",
              status: 502,
            })
          );
        }
        return;
      }

      const rawLineBuf = buffer.subarray(0, nlIndex);
      buffer = buffer.subarray(nlIndex + 1);
      if (rawLineBuf.length > MAX_SMTP_LINE_BYTES) {
        failPending(
          createEmailError("Превышен максимальный размер строки ответа SMTP", {
            code: "EMAIL_SMTP_PROTOCOL",
            status: 502,
          })
        );
        return;
      }

      const line = rawLineBuf.toString("utf8").replace(/\r$/, "");
      const match = /^(\d{3})([ -])(.*)$/.exec(line) || /^(\d{3})()$/.exec(line);
      if (!match) {
        failPending(
          createEmailError(`Некорректный ответ SMTP-сервера: ${line.slice(0, 120)}`, {
            code: "EMAIL_SMTP_PROTOCOL",
            status: 502,
          })
        );
        return;
      }

      const code = Number(match[1]);
      const sep = match[2];
      const text = match[3] || "";

      if (expectedCode !== null && code !== expectedCode) {
        failPending(
          createEmailError(`Несогласованный код многострочного ответа SMTP (${expectedCode} vs ${code})`, {
            code: "EMAIL_SMTP_PROTOCOL",
            status: 502,
          })
        );
        return;
      }

      expectedCode = code;
      responseLines.push(text);
      if (responseLines.length > MAX_SMTP_RESPONSE_LINES) {
        failPending(
          createEmailError("Слишком много строк в ответе SMTP-сервера", {
            code: "EMAIL_SMTP_PROTOCOL",
            status: 502,
          })
        );
        return;
      }

      if (sep !== "-") {
        const res = {
          code,
          lines: responseLines,
          message: responseLines.join("\n"),
        };
        responseLines = [];
        expectedCode = null;
        const resolve = pendingResolve;
        cleanupPending();
        resolve(res);
      }
    }
  }

  function onData(chunk) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    tryDrainResponse();
  }

  function onError(err) {
    socketError = err;
    failPending(
      createEmailError(`Ошибка соединения SMTP: ${err.message}`, {
        code: err.code || "EMAIL_SMTP_CONNECTION",
        status: 502,
        cause: err,
      })
    );
  }

  function onClose() {
    closed = true;
    failPending(
      createEmailError("SMTP-сервер преждевременно закрыл соединение", {
        code: "EMAIL_SMTP_CLOSED",
        status: 502,
      })
    );
  }

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  return {
    readResponse(deadlineMs) {
      if (socketError) {
        return Promise.reject(
          createEmailError(`Ошибка соединения SMTP: ${socketError.message}`, {
            code: socketError.code || "EMAIL_SMTP_CONNECTION",
            status: 502,
            cause: socketError,
          })
        );
      }
      if (closed) {
        return Promise.reject(
          createEmailError("SMTP-сервер закрыл соединение", {
            code: "EMAIL_SMTP_CLOSED",
            status: 502,
          })
        );
      }
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        return Promise.reject(
          createEmailError("Таймаут ожидания ответа SMTP-сервера", {
            code: "ETIMEDOUT",
            status: 504,
          })
        );
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pendingReject) {
            cleanupPending();
            reject(
              createEmailError("Таймаут ожидания ответа SMTP-сервера", {
                code: "ETIMEDOUT",
                status: 504,
              })
            );
          }
        }, remaining);

        pendingResolve = (val) => {
          clearTimeout(timer);
          resolve(val);
        };
        pendingReject = (err) => {
          clearTimeout(timer);
          reject(err);
        };
        tryDrainResponse();
      });
    },
    hasBufferedBytes() {
      return buffer.length > 0;
    },
    detach() {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      cleanupPending();
    },
  };
}

function writeSocketChunk(socket, data, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(
      createEmailError("Таймаут отправки данных SMTP-серверу", {
        code: "ETIMEDOUT",
        status: 504,
      })
    );
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(
          createEmailError("Таймаут отправки данных SMTP-серверу", {
            code: "ETIMEDOUT",
            status: 504,
          })
        );
      }
    }, remaining);

    socket.write(data, (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(
          createEmailError(`Ошибка записи в SMTP-сокет: ${err.message}`, {
            code: err.code || "EMAIL_SMTP_WRITE",
            status: 502,
            cause: err,
          })
        );
      } else {
        resolve();
      }
    });
  });
}

function parseEhloCapabilities(lines) {
  const capabilities = new Set();
  const authMechanisms = new Set();

  // First line of EHLO response is greeting ("smtp.example.com Hello ..."), rest are extensions
  for (let i = 1; i < lines.length; i++) {
    const raw = String(lines[i] || "").trim();
    if (!raw) continue;
    const upper = raw.toUpperCase();
    const firstToken = upper.split(/[\s=]+/)[0];
    if (firstToken) capabilities.add(firstToken);

    const authMatch = /^AUTH(?:=|\s+)(.+)$/i.exec(raw);
    if (authMatch) {
      capabilities.add("AUTH");
      for (const mech of authMatch[1].trim().split(/\s+/)) {
        if (mech) authMechanisms.add(mech.toUpperCase());
      }
    }
  }
  return { capabilities, authMechanisms };
}

function expectSmtpCode(resp, allowedValidator, stepLabel) {
  const ok =
    typeof allowedValidator === "function"
      ? allowedValidator(resp.code)
      : Array.isArray(allowedValidator)
        ? allowedValidator.includes(resp.code)
        : resp.code === allowedValidator;
  if (!ok) {
    const code = resp.code === 535 ? "EMAIL_SMTP_AUTH_FAILED" : "EMAIL_SMTP_REJECTED";
    throw createEmailError(
      `Ошибка SMTP на шаге ${stepLabel} (${resp.code}): ${resp.message || "отклонено сервером"}`,
      {
        code,
        smtpCode: resp.code,
        smtpResponse: resp.message,
        status: 502,
      }
    );
  }
}

function connectSocketWithDeadline(createSocketFn, readyEvent, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(
      createEmailError("Таймаут подключения к SMTP-серверу", {
        code: "ETIMEDOUT",
        status: 504,
      })
    );
  }
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          socket?.destroy();
        } catch {}
        reject(
          createEmailError("Таймаут подключения к SMTP-серверу", {
            code: "ETIMEDOUT",
            status: 504,
          })
        );
      }
    }, remaining);

    const onReady = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("error", onError);
      resolve(socket);
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {}
      reject(
        createEmailError(`Не удалось подключиться к SMTP-серверу: ${err.message}`, {
          code: err.code || "EMAIL_SMTP_CONNECT",
          status: 502,
          cause: err,
        })
      );
    };

    try {
      socket = createSocketFn();
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    socket.once(readyEvent, onReady);
    socket.once("error", onError);
  });
}

async function sendViaSmtp(cfg, { from, fromName, to, subject, text }, { tlsOptions = null, bodyEncoding = "base64" } = {}) {
  assertHeaderSafe(String(cfg.host ?? ""), "host");
  const rawHost = String(cfg.host ?? "").trim().toLowerCase();
  if (!isValidSmtpHost(rawHost)) {
    throw createEmailError("Некорректный SMTP-хост", {
      code: "EMAIL_INVALID_HOST",
      status: 400,
    });
  }

  const connectHost = stripIpv6Brackets(rawHost);
  const secure = Boolean(cfg.secure);
  const port = normalizePort(cfg.port, secure ? 465 : 587, { strict: true });
  const isLoopback = isLoopbackHost(rawHost);
  const allowPlainLocal = isLoopback && Boolean(cfg.allowPlainLocal);
  const wantStartTls = !secure && cfg.starttls !== false;

  if (!secure && !wantStartTls && !allowPlainLocal) {
    throw createEmailError(
      "Отправка SMTP без TLS/STARTTLS запрещена для внешних хостов (и без allowPlainLocal на loopback)",
      { code: "EMAIL_TLS_REQUIRED", status: 400 }
    );
  }

  const rawUser = cfg.user !== undefined && cfg.user !== null ? String(cfg.user) : "";
  const pass = cfg.pass !== undefined && cfg.pass !== null ? String(cfg.pass) : "";
  assertHeaderSafe(rawUser, "user");
  assertHeaderSafe(pass, "pass");
  const user = rawUser.trim();

  const mime = buildMimeEmail({ from, fromName, to, subject, text, bodyEncoding });
  const ehloHost = from.split("@")[1] || "localhost";
  const timeoutMs =
    Number.isFinite(Number(cfg.timeoutMs)) && Number(cfg.timeoutMs) > 0
      ? Math.min(MAX_TIMEOUT_MS, Math.max(10, Math.round(Number(cfg.timeoutMs))))
      : DEFAULT_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;

  const sniOpts = net.isIP(connectHost) ? {} : { servername: connectHost };
  let activeSocket = null;
  let reader = null;

  const sendCommand = async (cmdLine) => {
    assertHeaderSafe(cmdLine, "SMTP command");
    await writeSocketChunk(activeSocket, `${cmdLine}\r\n`, deadlineMs);
    return reader.readResponse(deadlineMs);
  };

  try {
    if (secure) {
      activeSocket = await connectSocketWithDeadline(
        () =>
          tls.connect({
            host: connectHost,
            port,
            ...sniOpts,
            rejectUnauthorized: true,
            ...(tlsOptions || {}),
          }),
        "secureConnect",
        deadlineMs
      );
    } else {
      activeSocket = await connectSocketWithDeadline(
        () => net.connect({ host: connectHost, port }),
        "connect",
        deadlineMs
      );
    }

    reader = createSmtpLineReader(activeSocket);

    const greeting = await reader.readResponse(deadlineMs);
    expectSmtpCode(greeting, 220, "GREETING");

    let ehloResp = await sendCommand(`EHLO ${ehloHost}`);
    expectSmtpCode(ehloResp, 250, "EHLO");
    let { capabilities, authMechanisms } = parseEhloCapabilities(ehloResp.lines);

    if (!secure) {
      if (wantStartTls && capabilities.has("STARTTLS")) {
        const startTlsResp = await sendCommand("STARTTLS");
        expectSmtpCode(startTlsResp, 220, "STARTTLS");
        if (reader.hasBufferedBytes()) {
          throw createEmailError("Обнаружены лишние данные после ответа STARTTLS 220", {
            code: "EMAIL_SMTP_STARTTLS_INJECTION",
            status: 502,
          });
        }
        const plainSocket = activeSocket;
        reader.detach();
        reader = null;

        activeSocket = await connectSocketWithDeadline(
          () =>
            tls.connect({
              socket: plainSocket,
              ...sniOpts,
              rejectUnauthorized: true,
              ...(tlsOptions || {}),
            }),
          "secureConnect",
          deadlineMs
        );
        reader = createSmtpLineReader(activeSocket);

        ehloResp = await sendCommand(`EHLO ${ehloHost}`);
        expectSmtpCode(ehloResp, 250, "EHLO (post-STARTTLS)");
        ({ capabilities, authMechanisms } = parseEhloCapabilities(ehloResp.lines));
      } else if (!allowPlainLocal) {
        throw createEmailError("SMTP-сервер не поддерживает STARTTLS, отправка в открытом виде запрещена", {
          code: "EMAIL_TLS_REQUIRED",
          status: 502,
        });
      }
    }

    if (user) {
      if (authMechanisms.has("PLAIN") || authMechanisms.size === 0) {
        const plainToken = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
        const authResp = await sendCommand(`AUTH PLAIN ${plainToken}`);
        expectSmtpCode(authResp, 235, "AUTH PLAIN");
      } else if (authMechanisms.has("LOGIN")) {
        const step1 = await sendCommand("AUTH LOGIN");
        expectSmtpCode(step1, 334, "AUTH LOGIN");
        const step2 = await sendCommand(Buffer.from(user, "utf8").toString("base64"));
        expectSmtpCode(step2, 334, "AUTH LOGIN (username)");
        const step3 = await sendCommand(Buffer.from(pass, "utf8").toString("base64"));
        expectSmtpCode(step3, 235, "AUTH LOGIN (password)");
      } else {
        throw createEmailError(
          `SMTP-сервер не поддерживает AUTH PLAIN или AUTH LOGIN (доступно: ${[...authMechanisms].join(", ")})`,
          { code: "EMAIL_SMTP_AUTH_UNSUPPORTED", status: 502 }
        );
      }
    }

    const mailResp = await sendCommand(`MAIL FROM:<${from}>`);
    expectSmtpCode(mailResp, (c) => c >= 200 && c < 300, "MAIL FROM");

    const rcptResp = await sendCommand(`RCPT TO:<${to}>`);
    expectSmtpCode(rcptResp, (c) => c >= 200 && c < 300, "RCPT TO");

    const dataInitResp = await sendCommand("DATA");
    expectSmtpCode(dataInitResp, 354, "DATA");

    const stuffedPayload = dotStuffSmtpData(mime.raw);
    await writeSocketChunk(activeSocket, stuffedPayload, deadlineMs);
    const dataDoneResp = await reader.readResponse(deadlineMs);
    expectSmtpCode(dataDoneResp, (c) => c >= 200 && c < 300, "DATA (end)");

    // Best-effort QUIT
    try {
      const quitDeadline = Math.min(deadlineMs, Date.now() + 1000);
      if (quitDeadline > Date.now()) {
        await writeSocketChunk(activeSocket, "QUIT\r\n", quitDeadline);
        await reader.readResponse(quitDeadline);
      }
    } catch {}

    return {
      ok: true,
      mode: "smtp",
      to,
      messageId: mime.messageId,
      response: dataDoneResp.message,
    };
  } finally {
    try {
      reader?.detach();
    } catch {}
    try {
      activeSocket?.destroy();
    } catch {}
  }
}

async function sendViaHttp(cfg, { from, fromName, to, subject, text }, { fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw createEmailError("fetchImpl не предоставлен для HTTP-отправки почты", {
      code: "EMAIL_FETCH_UNAVAILABLE",
      status: 500,
    });
  }

  const parsedUrl = parseAndValidateHttpApiUrl(cfg.apiUrl);
  const rawApiKey = cfg.apiKey !== undefined && cfg.apiKey !== null ? String(cfg.apiKey) : "";
  assertHeaderSafe(rawApiKey, "apiKey");
  const apiKey = rawApiKey.trim();

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const payload = {
    from: formatHttpFromField(from, fromName),
    to: [to],
    subject,
    text: String(text ?? ""),
  };

  const timeoutMs =
    Number.isFinite(Number(cfg.timeoutMs)) && Number(cfg.timeoutMs) > 0
      ? Math.min(MAX_TIMEOUT_MS, Math.max(10, Math.round(Number(cfg.timeoutMs))))
      : DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetchImpl(parsedUrl.toString(), {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (controller.signal.aborted || err?.name === "AbortError" || err?.name === "TimeoutError") {
      throw createEmailError(`Таймаут запроса к HTTP-провайдеру почты (${timeoutMs} мс)`, {
        code: "ETIMEDOUT",
        status: 504,
        cause: err,
      });
    }
    throw createEmailError(`Ошибка запроса к HTTP-провайдеру почты: ${err.message}`, {
      code: "EMAIL_HTTP_NETWORK",
      status: 502,
      cause: err,
    });
  } finally {
    clearTimeout(timer);
  }

  let rawBody = "";
  try {
    rawBody = await res.text();
  } catch {}

  let jsonBody = null;
  if (rawBody) {
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {}
  }

  if (!res.ok) {
    const detail =
      (typeof jsonBody?.message === "string" && jsonBody.message) ||
      (typeof jsonBody?.error?.message === "string" && jsonBody.error.message) ||
      (typeof jsonBody?.error === "string" && jsonBody.error) ||
      rawBody.trim().slice(0, 240) ||
      `HTTP ${res.status}`;
    throw createEmailError(`HTTP-провайдер почты вернул ошибку (${res.status}): ${detail}`, {
      code: "EMAIL_HTTP_UPSTREAM",
      upstreamStatus: res.status,
      status: 502,
    });
  }

  return {
    ok: true,
    mode: "http",
    to,
    status: res.status,
    id: typeof jsonBody?.id === "string" ? jsonBody.id : null,
  };
}

export async function sendEmailMessage(
  cfg,
  { to, subject, text } = {},
  { fetchImpl = globalThis.fetch, tlsOptions = null, bodyEncoding = "base64" } = {}
) {
  if (!cfg || typeof cfg !== "object") {
    throw createEmailError("Отправка почты не настроена", {
      code: "EMAIL_NOT_CONFIGURED",
      status: 503,
    });
  }

  const mode = typeof cfg.mode === "string" ? cfg.mode.trim().toLowerCase() : "disabled";
  if (mode === "disabled") {
    throw createEmailError("Отправка почты отключена", {
      code: "EMAIL_DISABLED",
      status: 503,
    });
  }
  if (mode !== "smtp" && mode !== "http") {
    throw createEmailError(`Неподдерживаемый режим отправки почты: ${mode}`, {
      code: "EMAIL_INVALID_MODE",
      status: 400,
    });
  }

  assertHeaderSafe(String(cfg.from ?? ""), "from");
  const from = normalizeEmailAddress(String(cfg.from ?? ""));
  if (!isValidEmailAddress(from)) {
    throw createEmailError("Некорректный email отправителя (from)", {
      code: "EMAIL_INVALID_FROM",
      status: 400,
    });
  }

  const rawFromName = cfg.fromName !== undefined && cfg.fromName !== null ? String(cfg.fromName) : "";
  assertHeaderSafe(rawFromName, "fromName");
  const fromName = rawFromName.trim();
  if (fromName.length > 128) {
    throw createEmailError("Имя отправителя слишком длинное (максимум 128 символов)", {
      code: "EMAIL_INVALID_FROM_NAME",
      status: 400,
    });
  }

  if (typeof to !== "string") {
    throw createEmailError("Укажи корректный email получателя (to)", {
      code: "EMAIL_INVALID_TO",
      status: 400,
    });
  }
  assertHeaderSafe(to, "to");
  const normalizedTo = normalizeEmailAddress(to);
  if (!isValidEmailAddress(normalizedTo)) {
    throw createEmailError("Укажи корректный email получателя (to)", {
      code: "EMAIL_INVALID_TO",
      status: 400,
    });
  }

  if (typeof subject !== "string") {
    throw createEmailError("Тема письма должна быть строкой", {
      code: "EMAIL_INVALID_SUBJECT",
      status: 400,
    });
  }
  assertHeaderSafe(subject, "subject");
  const cleanSubject = subject.trim();
  if (!cleanSubject) {
    throw createEmailError("Тема письма не может быть пустой", {
      code: "EMAIL_INVALID_SUBJECT",
      status: 400,
    });
  }

  const bodyText = String(text ?? "");

  if (mode === "smtp") {
    return sendViaSmtp(
      cfg,
      { from, fromName, to: normalizedTo, subject: cleanSubject, text: bodyText },
      { tlsOptions, bodyEncoding }
    );
  }

  return sendViaHttp(
    cfg,
    { from, fromName, to: normalizedTo, subject: cleanSubject, text: bodyText },
    { fetchImpl }
  );
}

function cleanSingleLineMeta(raw) {
  return String(raw ?? "")
    .replace(/[\r\n\0]+/g, " ")
    .trim();
}

export async function sendLoginCodeEmail(
  cfg,
  { to, code, handle = "", coreOrigin = "", ttlMinutes = 10 } = {},
  opts = {}
) {
  const cleanCode = cleanSingleLineMeta(code);
  if (!cleanCode) {
    throw createEmailError("Код входа не указан", {
      code: "EMAIL_INVALID_CODE",
      status: 400,
    });
  }

  const cleanHandle = cleanSingleLineMeta(handle);
  const cleanOrigin = cleanSingleLineMeta(coreOrigin);
  const ttlNum = Number(ttlMinutes);
  const validTtl = Number.isFinite(ttlNum) && ttlNum > 0 ? Math.round(ttlNum) : 0;

  const metaLines = [];
  if (cleanHandle) metaLines.push(`аккаунт: ${cleanHandle}`);
  if (cleanOrigin) metaLines.push(`сервер: ${cleanOrigin}`);
  if (validTtl > 0) metaLines.push(`срок действия: ${validTtl} мин.`);

  const sections = [
    "код для входа в Amadeus:",
    cleanCode,
  ];
  if (metaLines.length > 0) {
    sections.push(metaLines.join("\n"));
  }
  sections.push("если запрос отправлен не тобой, просто проигнорируй это письмо.");

  return sendEmailMessage(
    cfg,
    {
      to,
      subject: "код входа в Amadeus",
      text: sections.join("\n\n"),
    },
    opts
  );
}

export async function sendTestEmail(cfg, { to, coreOrigin = "" } = {}, opts = {}) {
  const cleanOrigin = cleanSingleLineMeta(coreOrigin);
  const mode = typeof cfg?.mode === "string" ? cfg.mode.trim().toLowerCase() : "";

  const metaLines = [];
  if (cleanOrigin) metaLines.push(`сервер: ${cleanOrigin}`);
  if (mode) metaLines.push(`режим: ${mode}`);

  const sections = [
    "тестовое письмо Amadeus.\nдоставка почты настроена и работает корректно.",
  ];
  if (metaLines.length > 0) {
    sections.push(metaLines.join("\n"));
  }

  return sendEmailMessage(
    cfg,
    {
      to,
      subject: "проверка почты Amadeus",
      text: sections.join("\n\n"),
    },
    opts
  );
}

export async function sendAuthNoticeEmail(
  cfg,
  { to, handle = "", notice = "", coreOrigin = "" } = {},
  opts = {}
) {
  const cleanNotice = String(notice ?? "").replace(/\0/g, "").trim();
  if (!cleanNotice) {
    throw createEmailError("Текст уведомления не может быть пустым", {
      code: "EMAIL_INVALID_NOTICE",
      status: 400,
    });
  }

  const cleanHandle = cleanSingleLineMeta(handle);
  const cleanOrigin = cleanSingleLineMeta(coreOrigin);

  const metaLines = [];
  if (cleanHandle) metaLines.push(`аккаунт: ${cleanHandle}`);
  if (cleanOrigin) metaLines.push(`сервер: ${cleanOrigin}`);

  const sections = [
    "Amadeus — уведомление безопасности.",
    cleanNotice,
  ];
  if (metaLines.length > 0) {
    sections.push(metaLines.join("\n"));
  }

  return sendEmailMessage(
    cfg,
    {
      to,
      subject: "уведомление Amadeus",
      text: sections.join("\n\n"),
    },
    opts
  );
}
