import fs from "node:fs";
import path from "node:path";
import {
  isEmailDeliveryConfigured,
  maskEmailConfig,
  normalizeEmailConfig,
} from "./email-sender.mjs";

export function createEmailSettingsStore({ filePath = null } = {}) {
  let current = normalizeEmailConfig({ mode: "disabled" });

  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      current = normalizeEmailConfig(raw);
    } catch {}
  }

  function persist(cfg) {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  function getConfig() {
    return { ...current };
  }

  function getMasked() {
    return maskEmailConfig(current);
  }

  function isConfigured() {
    return isEmailDeliveryConfigured(current);
  }

  function updateConfig(patch) {
    const next = normalizeEmailConfig(patch, current);
    current = next;
    persist(next);
    return maskEmailConfig(current);
  }

  return {
    getConfig,
    getMasked,
    isConfigured,
    updateConfig,
  };
}
