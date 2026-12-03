export const OWNER_RE = /^[1-9]\d{0,18}$/;

export function isValidOwner(owner) {
  return typeof owner === "string" && OWNER_RE.test(owner);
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
