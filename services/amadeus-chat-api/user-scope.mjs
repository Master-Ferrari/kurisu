import crypto from "node:crypto";

export const OWNER_RE = /^[1-9]\d{0,18}$/;

export function isValidOwner(owner) {
  return typeof owner === "string" && OWNER_RE.test(owner);
}

/**
 * Strictly checks whether a sessionKey belongs to the given Telegram owner ID.
 * Allowed patterns:
 *   agent:<agentId>:telegram:direct:<owner>
 *   agent:<agentId>:telegram:direct:<owner>:thread:<owner>:<topicId>
 *   agent:<agentId>:amadeus:direct:<owner>:<projectSlug>
 */
export function isSessionOwnedBy(sessionKey, owner) {
  if (!isValidOwner(owner) || typeof sessionKey !== "string") return false;
  const re = new RegExp(`^agent:(?:main|admin):(?:telegram|amadeus):direct:${owner}(?::|$)`);
  return re.test(sessionKey);
}

export function resolveAgentForOwner(owner, openclawConfig) {
  const bindings = Array.isArray(openclawConfig?.bindings) ? openclawConfig.bindings : [];
  for (const b of bindings) {
    if (
      b?.match?.channel === "telegram" &&
      b?.match?.peer?.kind === "direct" &&
      String(b?.match?.peer?.id) === String(owner) &&
      typeof b.agentId === "string"
    ) {
      return b.agentId;
    }
  }
  return "main";
}

export function mintProjectSessionKey(agentId, owner, slug) {
  if (!["main", "admin"].includes(agentId)) throw new Error("Invalid agentId");
  if (!isValidOwner(owner)) throw new Error("Invalid owner");
  const clean =
    typeof slug === "string" && /^[a-z0-9-]{3,40}$/i.test(slug)
      ? slug.toLowerCase()
      : "proj-" + crypto.randomBytes(4).toString("hex");
  return `agent:${agentId}:amadeus:direct:${owner}:${clean}`;
}

export function classifySession(s) {
  const key = s.key || s.sessionKey || "";
  const isAmadeus = key.includes(":amadeus:direct:");
  const threadMatch = key.match(/:thread:\d+:(\d+)$/);
  const projMatch = key.match(/:amadeus:direct:\d+:([^:]+)$/);
  const defaultTitle = isAmadeus
    ? `Проект ${projMatch ? projMatch[1] : ""}`.trim()
    : threadMatch
      ? `Telegram #${threadMatch[1]}`
      : "Telegram (основной)";
  return {
    key,
    agentId: s.agentId || (key.startsWith("agent:admin:") ? "admin" : "main"),
    source: isAmadeus ? "amadeus" : "telegram",
    title: s.label || s.title || s.displayName || defaultTitle,
    updatedAt: s.updatedAt || s.createdAt || 0,
    createdAt: s.createdAt || 0,
  };
}

function extractTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function extractToolNames(content) {
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const block of content) {
    if (block && block.type === "toolCall" && typeof block.name === "string") {
      names.push(block.name);
    }
  }
  return names;
}

/**
 * Clean OpenClaw transcript history into user-friendly chat messages
 * (hides raw internal toolResult dumps, keeps user/assistant text & compact tool badges).
 */
export function formatHistoryMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  const out = [];
  let pendingTools = [];

  for (const m of rawMessages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      const text = extractTextBlocks(m.content);
      if (text) {
        out.push({
          role: "user",
          text,
          timestamp: m.timestamp || 0,
        });
      }
      pendingTools = [];
      continue;
    }
    if (m.role === "assistant") {
      const tools = extractToolNames(m.content);
      if (tools.length) pendingTools.push(...tools);
      const text = extractTextBlocks(m.content);
      if (text) {
        out.push({
          role: "assistant",
          text,
          tools: [...new Set(pendingTools)],
          timestamp: m.timestamp || 0,
        });
        pendingTools = [];
      }
      continue;
    }
    // Skip raw toolResult / system internal entries
  }
  return out;
}
