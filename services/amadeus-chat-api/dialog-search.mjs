import { isAgySessionKey } from "./agy-backend.mjs";
import { selfChatKeyForOwner } from "./self-chat.mjs";
import { isSubagentSessionKey } from "./subagents.mjs";
import { classifySession, formatHistoryMessages, isSessionOwnedBy, isValidOwner } from "./user-scope.mjs";

function makeSnippet(text, needleLower, maxLen = 220) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const idx = clean.toLowerCase().indexOf(needleLower);
  if (idx < 0) return clean.length > maxLen ? clean.slice(0, maxLen - 1) + "…" : clean;
  const half = Math.floor((maxLen - needleLower.length) / 2);
  const start = Math.max(0, idx - half);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return prefix + clean.slice(start, end) + suffix;
}

function matchesQuery(text, terms) {
  const low = String(text || "").toLowerCase();
  if (!low) return false;
  return terms.every((t) => low.includes(t));
}

export function createDialogSearchService({
  gateway,
  stateStore,
  agyBackend,
  selfChat,
  projectsStore,
  resolveTopicTitles = () => null,
}) {
  async function search({
    owner,
    query = "",
    scope = "all", // 'all' | 'project'
    currentSessionKey = "",
    projectId = "",
    projectName = "",
    includeCurrent = false,
    includeSelfChat = true,
    limit = 12,
    maxPerDialog = 3,
  }) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Invalid owner"), { status: 400 });
    }
    const cleanQuery = String(query || "").trim();
    if (!cleanQuery) {
      throw Object.assign(new Error("query is required"), { status: 400 });
    }
    const terms = cleanQuery
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 1)
      .slice(0, 6);
    const primaryNeedle = terms[0] || cleanQuery.toLowerCase();

    const ownerProjects = projectsStore ? projectsStore.listForOwner(ownerStr) : [];
    const projById = new Map(ownerProjects.map((p) => [p.id, p]));

    let targetProject = null;
    if (scope === "project") {
      if (projectId) {
        targetProject = projectsStore?.getForOwner(String(projectId).trim(), ownerStr) || null;
      } else if (projectName) {
        targetProject = projectsStore?.findByNameForOwner(String(projectName).trim(), ownerStr) || null;
      } else if (currentSessionKey) {
        const curMeta = stateStore?.getSession(currentSessionKey);
        const curAgy = isAgySessionKey(currentSessionKey) ? agyBackend?.getSession(currentSessionKey) : null;
        const curPid = curMeta?.projectId || curAgy?.projectId || "";
        if (curPid) targetProject = projectsStore?.getForOwner(curPid, ownerStr) || null;
      }
      if (!targetProject) {
        return {
          ok: false,
          scope: "project",
          error:
            projectId || projectName
              ? `Проект "${projectName || projectId}" не найден`
              : "Текущий диалог не принадлежит ни одному проекту. Укажи projectName или используй amadeus_search_dialogs.",
          availableProjects: ownerProjects.map((p) => ({ id: p.id, name: p.name })),
        };
      }
    }

    // Gather all owned sessions
    const listRes = await gateway.request("sessions.list", { limit: 250, includeLastMessage: true }).catch(() => ({ sessions: [] }));
    const rawAll = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
    const titleHints = resolveTopicTitles(ownerStr);
    const ownedMap = new Map();

    for (const s of rawAll) {
      const k = s.key || s.sessionKey;
      if (!k || isSubagentSessionKey(k, stateStore)) continue;
      if (isSessionOwnedBy(k, ownerStr, stateStore)) {
        ownedMap.set(k, classifySession(s, stateStore, titleHints));
      }
    }
    for (const k of stateStore?.listOwnedKeys?.(ownerStr) || []) {
      if (!k || isSubagentSessionKey(k, stateStore) || ownedMap.has(k) || isAgySessionKey(k)) continue;
      ownedMap.set(k, classifySession({ key: k }, stateStore, titleHints));
    }
    for (const agySess of agyBackend?.listSessionsForOwner?.(ownerStr, stateStore) || []) {
      ownedMap.set(agySess.key, agySess);
    }

    let candidates = [...ownedMap.values()];
    if (targetProject) {
      candidates = candidates.filter((s) => s.projectId === targetProject.id);
    }
    if (!includeCurrent && currentSessionKey) {
      candidates = candidates.filter((s) => s.key !== currentSessionKey);
    }
    candidates.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    // Cap history reads to 40 most recent dialogs to keep latency and RAM low
    const toScan = candidates.slice(0, 40);

    const maxDialogs = Math.max(1, Math.min(25, Number(limit || 12)));
    const perDialogCap = Math.max(1, Math.min(8, Number(maxPerDialog || 3)));
    const results = [];
    let totalMatches = 0;

    for (const sess of toScan) {
      const titleHit = matchesQuery(sess.title || "", terms);
      let msgs = [];
      if (isAgySessionKey(sess.key)) {
        msgs = agyBackend?.getHistory?.(sess.key) || [];
      } else {
        const hist = await gateway.request("chat.history", { sessionKey: sess.key, limit: 120 }).catch(() => null);
        msgs = formatHistoryMessages(hist?.messages);
      }

      const matchedMsgs = [];
      // Scan newest messages first so fresh context surfaces first
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        const txt = String(m?.text || "");
        if (!txt) continue;
        if (matchesQuery(txt, terms)) {
          matchedMsgs.push({
            role: m.role === "user" ? "user" : "assistant",
            timestamp: Number(m.timestamp || 0),
            snippet: makeSnippet(txt, primaryNeedle),
          });
          if (matchedMsgs.length >= perDialogCap) break;
        }
      }

      if (titleHit || matchedMsgs.length) {
        totalMatches += matchedMsgs.length || 1;
        const proj = sess.projectId ? projById.get(sess.projectId) : null;
        results.push({
          sessionKey: sess.key,
          title: sess.title || sess.key,
          source: sess.source || "amadeus",
          projectId: sess.projectId || "",
          projectName: proj?.name || "",
          updatedAt: Number(sess.updatedAt || 0),
          titleMatched: titleHit,
          matches: matchedMsgs,
        });
        if (results.length >= maxDialogs) break;
      }
    }

    // Also include Self-chat notes when searching all dialogs
    if (scope === "all" && includeSelfChat && selfChat && results.length < maxDialogs) {
      const scMsgs = selfChat.getHistory(ownerStr) || [];
      const scMatches = [];
      for (let i = scMsgs.length - 1; i >= 0; i--) {
        const m = scMsgs[i];
        const txt = String(m?.text || "");
        if (txt && matchesQuery(txt, terms)) {
          scMatches.push({
            role: "note",
            timestamp: Number(m.timestamp || 0),
            snippet: makeSnippet(txt, primaryNeedle),
          });
          if (scMatches.length >= perDialogCap) break;
        }
      }
      if (scMatches.length) {
        totalMatches += scMatches.length;
        results.push({
          sessionKey: selfChatKeyForOwner(ownerStr),
          title: "самочат",
          source: "selfchat",
          projectId: "",
          projectName: "",
          updatedAt: Number(scMsgs[scMsgs.length - 1]?.timestamp || 0),
          titleMatched: false,
          matches: scMatches,
        });
      }
    }

    return {
      ok: true,
      scope,
      project: targetProject ? { id: targetProject.id, name: targetProject.name } : null,
      query: cleanQuery,
      dialogsSearched: toScan.length,
      totalMatches,
      results,
    };
  }

  async function readParent(owner, sessionKey, { query = "", limit = 8 } = {}) {
    const side = stateStore.getSession(sessionKey);
    const key = side?.sideChatOf;
    if (!key || side.owner !== owner || !isSessionOwnedBy(key, owner, stateStore)) {
      throw Object.assign(new Error("No accessible parent dialog for this side chat"), { status: 403 });
    }
    const needle = String(query).trim().toLowerCase().slice(0, 256);
    const count = Math.min(16, Math.max(1, Math.trunc(Number(limit)) || 8));
    let history;
    if (isAgySessionKey(key)) {
      if (agyBackend.getSession(key)?.owner !== owner) {
        throw Object.assign(new Error("Parent dialog unavailable"), { status: 403 });
      }
      history = agyBackend.getHistory(key);
    } else {
      const result = await gateway.request("chat.history", { sessionKey: key, limit: 600 });
      history = formatHistoryMessages(result.messages);
    }
    const matches = history.filter((m) =>
      (m.role === "user" || m.role === "assistant") && m.kind !== "context" && m.text &&
      (!needle || m.text.toLowerCase().includes(needle))
    );
    const messages = matches.slice(-count).map(({ role, timestamp, text }) => ({
      role, timestamp, text: text.length > 2400 ? makeSnippet(text, needle, 2400) : text,
    }));
    return { ok: true, messages, moreMatches: matches.length > messages.length };
  }

  return { search, readParent };
}
