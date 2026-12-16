/* Amadeus Alternative Client Host Runtime (auto-injected into /app/clients/*) */
(function () {
  if (window.AmadeusClientHost) return;

  const ACTIVE_KEY = "amadeus.activeClient.v1";
  const INSTALLED_KEY = "amadeus.installedClients.v1";
  const meta = Object.freeze({ ...(window.__AMADEUS_CLIENT_META__ || {}) });

  const CLIENT_AGENT_PROMPT =
    "для создания и обновления альтернативных клиентов Amadeus запроси MCP `clients` (через `request_mcp`, если ещё не подключён) и вызови `read_client_guide`.";

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function compareSemver(a, b) {
    const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  }

  function compareCoreVersion(a, b) {
    const sa = String(a ?? "").trim().replace(/^[v/]+/i, "");
    const sb = String(b ?? "").trim().replace(/^[v/]+/i, "");
    const aInt = /^\d+$/.test(sa);
    const bInt = /^\d+$/.test(sb);
    if (aInt && bInt) return Number(sa) - Number(sb);
    if (aInt !== bInt) return aInt ? 1 : -1;
    return compareSemver(sa, sb);
  }

  async function detectShellVersion() {
    try {
      const fn = window.go?.main?.App?.GetAppVersion;
      if (typeof fn === "function") {
        const v = String((await fn()) || "").trim().replace(/^v/i, "");
        if (v) return v;
      }
    } catch {}
    if (typeof navigator !== "undefined") {
      const m = /\bAmadeus(?:Android|IOS)\/([\w.+-]+)/i.exec(navigator.userAgent || "");
      if (m?.[1]) return m[1];
    }
    return "";
  }

  function clientUrl(id, source) {
    if (!id || id === "default") return "/app/?client=default";
    return source === "draft"
      ? `/app/clients/draft/${encodeURIComponent(id)}/`
      : `/app/clients/${encodeURIComponent(id)}/`;
  }

  function recordInstalled(entry) {
    if (!entry?.id || entry.id === "default") return;
    const map = readJson(INSTALLED_KEY, {});
    map[entry.id] = {
      id: entry.id,
      name: entry.name || entry.id,
      version: entry.version || "0.0.0",
      targetCoreVersion: entry.targetCoreVersion || "",
      sha256: entry.sha256 || "",
      source: entry.source || "catalog",
      installedAt: Date.now(),
    };
    writeJson(INSTALLED_KEY, map);
  }

  function removeInstalled(id) {
    const map = readJson(INSTALLED_KEY, {});
    delete map[id];
    writeJson(INSTALLED_KEY, map);
  }

  function switchToOfficial() {
    writeJson(ACTIVE_KEY, null);
    window.location.assign("/app/?client=default");
  }

  function switchClient(id, source = "catalog", entry = null) {
    if (!id || id === "default") return switchToOfficial();
    const next = {
      id,
      source: source === "draft" ? "draft" : "catalog",
      version: entry?.version || "",
      sha256: entry?.sha256 || "",
    };
    if (entry) recordInstalled({ ...entry, id, source: next.source });
    writeJson(ACTIVE_KEY, next);
    window.location.assign(clientUrl(id, next.source));
  }

  // Pin current running client version if it isn't recorded yet so update detection works.
  if (meta.id && meta.id !== "default") {
    const installed = readJson(INSTALLED_KEY, {});
    if (!installed[meta.id]) {
      recordInstalled(meta);
    }
  }

  let isReady = false;
  let badgeHidden = false;
  let hostRoot = null;
  let shadow = null;
  let badgeEl = null;
  let recoveryEl = null;
  let modalEl = null;
  let latestCatalogData = null;

  function ensureShadow() {
    if (shadow) return shadow;
    hostRoot = document.createElement("div");
    hostRoot.id = "amadeus-client-host-root";
    hostRoot.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483640;";
    shadow = hostRoot.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      * { box-sizing: border-box; font-family: 'IBM Plex Mono', 'PT Mono', Consolas, monospace; }
      .badge {
        position: fixed; bottom: 10px; right: 12px; pointer-events: auto;
        background: #130e20ee; color: #9b83ad; border: 1px solid #452e5c;
        padding: 4px 10px; font-size: 12px; cursor: pointer; display: inline-flex; gap: 6px; align-items: center;
      }
      .badge:hover { color: #eee2ee; border-color: #9b83ad; }
      .badge .up { color: #8be9a8; }
      .recovery {
        position: fixed; top: 12px; left: 50%; transform: translateX(-50%); pointer-events: auto;
        background: #1a1026; color: #eee2ee; border: 1px solid #ff6b98;
        padding: 10px 14px; font-size: 12px; max-width: min(92vw, 560px);
        display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
      }
      .recovery .err { color: #ff6b98; width: 100%; word-break: break-word; }
      .backdrop {
        position: fixed; inset: 0; pointer-events: auto; background: rgba(10, 6, 18, 0.78);
        display: flex; align-items: center; justify-content: center; padding: 16px;
      }
      .panel {
        width: min(760px, 100%); max-height: min(86vh, 760px); display: flex; flex-direction: column;
        background: #130e20; color: #eee2ee; border: 1px solid #5c4375; font-size: 13px;
      }
      .hdr {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px; border-bottom: 1px solid #452e5c;
      }
      .hdr-title { font-weight: 600; color: #eee2ee; }
      .hdr-actions { display: flex; gap: 8px; flex-wrap: wrap; }
      .body { padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
      .section-lbl { color: #9b83ad; font-size: 12px; margin-top: 6px; }
      .card { border: 1px solid #452e5c; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
      .card-head { display: flex; gap: 10px; align-items: flex-start; }
      .thumb { width: 96px; height: 46px; object-fit: cover; border: 1px solid #452e5c; flex-shrink: 0; background: #1b112e; }
      .card-head-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .card-top { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; align-items: baseline; }
      .name { color: #eee2ee; font-weight: 600; }
      .meta { color: #9b83ad; font-size: 12px; }
      .upd { color: #8be9a8; font-size: 12px; }
      .lag { color: #ff6b98; }
      .desc { color: #d5c5e0; font-size: 12px; white-space: pre-wrap; line-height: 1.45; }
      .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 2px; }
      button.btn {
        background: transparent; border: none; padding: 2px 0; cursor: pointer;
        color: #9b83ad; font-size: 12px;
      }
      button.btn:hover { color: #eee2ee; }
      button.btn.pos { color: #8be9a8; }
      button.btn.pos:hover { color: #b8f7cc; }
      button.btn:disabled { opacity: 0.45; cursor: default; }
      .notice { color: #8be9a8; font-size: 12px; padding: 0 14px 8px; }
    `;
    shadow.appendChild(style);
    const mount = () => {
      if (!hostRoot.isConnected && document.documentElement) {
        document.documentElement.appendChild(hostRoot);
      }
    };
    if (document.body || document.documentElement) mount();
    else document.addEventListener("DOMContentLoaded", mount, { once: true });
    return shadow;
  }

  function btn(label, onClick, { positive = false, disabled = false } = {}) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "btn" + (positive ? " pos" : "");
    el.textContent = `(${label})`;
    el.disabled = disabled;
    el.addEventListener("click", onClick);
    return el;
  }

  function renderBadge(hasUpdate = false) {
    if (badgeHidden) {
      if (badgeEl) badgeEl.style.display = "none";
      return;
    }
    const root = ensureShadow();
    if (!badgeEl) {
      badgeEl = document.createElement("button");
      badgeEl.type = "button";
      badgeEl.className = "badge";
      badgeEl.title = "клиент Amadeus: Ctrl+Shift+Alt+0 · откат в официальный: Ctrl+Shift+Alt+Backspace";
      badgeEl.addEventListener("click", () => void openClientsModal());
      root.appendChild(badgeEl);
    }
    badgeEl.style.display = "inline-flex";
    const name = meta.name || meta.id || "клиент";
    const ver = meta.version ? `v${meta.version}` : "";
    badgeEl.innerHTML = "";
    const txt = document.createElement("span");
    txt.textContent = ver ? `${name} · ${ver}` : name;
    badgeEl.appendChild(txt);
    if (hasUpdate) {
      const up = document.createElement("span");
      up.className = "up";
      up.textContent = "↑";
      badgeEl.appendChild(up);
    }
  }

  function showRecovery(reason) {
    const root = ensureShadow();
    if (recoveryEl) recoveryEl.remove();
    recoveryEl = document.createElement("div");
    recoveryEl.className = "recovery";
    const msg = document.createElement("div");
    msg.className = "err";
    msg.textContent = `ошибка клиента «${meta.name || meta.id || "?"}»: ${String(reason || "не удалось запуститься")}`;
    recoveryEl.appendChild(msg);
    recoveryEl.appendChild(btn("открыть витрину", () => void openClientsModal(), { positive: true }));
    recoveryEl.appendChild(btn("вернуться в Amadeus", switchToOfficial, { positive: true }));
    recoveryEl.appendChild(btn("скрыть", () => recoveryEl?.remove()));
    root.appendChild(recoveryEl);
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function fetchClientsCatalog() {
    latestCatalogData = await apiJson("/app/api/clients", { cache: "no-store" });
    const installed = readJson(INSTALLED_KEY, {});
    const cur = meta.id && latestCatalogData.catalog?.find((c) => c.id === meta.id);
    const hasUpd = Boolean(
      cur &&
        ((installed[meta.id]?.sha256 && installed[meta.id].sha256 !== cur.sha256) ||
          (meta.sha256 && meta.sha256 !== cur.sha256) ||
          compareSemver(cur.version, meta.version) > 0)
    );
    renderBadge(hasUpd);
    return latestCatalogData;
  }

  async function openClientsModal() {
    const root = ensureShadow();
    if (modalEl) modalEl.remove();

    const backdrop = document.createElement("div");
    backdrop.className = "backdrop";
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal();
    });

    const panel = document.createElement("div");
    panel.className = "panel";

    const hdr = document.createElement("div");
    hdr.className = "hdr";
    const title = document.createElement("div");
    title.className = "hdr-title";
    title.textContent = "клиент Amadeus";
    const hdrActions = document.createElement("div");
    hdrActions.className = "hdr-actions";

    const notice = document.createElement("div");
    notice.className = "notice";
    notice.style.display = "none";
    const setNotice = (txt) => {
      notice.textContent = txt || "";
      notice.style.display = txt ? "block" : "none";
    };

    hdrActions.appendChild(
      btn("копировать промпт", async () => {
        try {
          await navigator.clipboard.writeText(CLIENT_AGENT_PROMPT);
          setNotice("промпт для MCP clients скопирован");
        } catch {
          setNotice("не удалось скопировать промпт");
        }
      })
    );
    hdrActions.appendChild(btn("перезапуск UI", () => window.location.reload()));
    hdrActions.appendChild(btn("обновить список", () => void renderBody()));
    hdrActions.appendChild(btn("×", closeModal));
    hdr.append(title, hdrActions);

    const body = document.createElement("div");
    body.className = "body";

    panel.append(hdr, notice, body);
    backdrop.appendChild(panel);
    root.appendChild(backdrop);
    modalEl = backdrop;

    function closeModal() {
      if (modalEl) {
        modalEl.remove();
        modalEl = null;
      }
    }

    async function renderBody() {
      body.innerHTML = `<div class="meta">загрузка…</div>`;
      let data;
      try {
        data = await fetchClientsCatalog();
      } catch (err) {
        body.innerHTML = `<div class="meta">ошибка загрузки: ${String(err.message || err)}</div>`;
        return;
      }
      body.innerHTML = "";
      const installed = readJson(INSTALLED_KEY, {});
      const officialWebVer = String(data.official?.webVersion ?? data.official?.version ?? meta.webVersion ?? meta.officialVersion ?? "425");
      const installedClientVer = await detectShellVersion();
      const officialClientVer = installedClientVer || data.official?.clientVersion || meta.clientVersion || "3.9.6";
      const officialDisplayVer = `${officialClientVer}/${officialWebVer}`;

      // 1. Official Amadeus card
      const offMetaBits = ["официальный клиент", `веб ${officialWebVer}`, `sdk v${data.official?.sdkVersion || "1.0.0"}`];
      const offCard = document.createElement("div");
      offCard.className = "card";
      const offTop = document.createElement("div");
      offTop.className = "card-top";
      offTop.innerHTML = `<span class="name">Amadeus · v${officialDisplayVer}</span><span class="meta">${offMetaBits.join(" · ")}</span>`;
      const offActions = document.createElement("div");
      offActions.className = "actions";
      offActions.appendChild(btn("переключиться на официальный", switchToOfficial, { positive: true }));
      const hkHint = document.createElement("span");
      hkHint.className = "meta";
      hkHint.style.alignSelf = "center";
      hkHint.textContent = "хоткей отката: Ctrl+Shift+Alt+Backspace";
      offActions.appendChild(hkHint);
      offCard.append(offTop, offActions);
      body.appendChild(offCard);

      const renderClientCard = (item, source) => {
        const card = document.createElement("div");
        card.className = "card";
        const isCurrent = meta.id === item.id && (meta.source || "catalog") === source;
        const inst = installed[item.id];
        const hasUpdate =
          source === "catalog" &&
          Boolean(
            (inst && inst.sha256 && inst.sha256 !== item.sha256) ||
              (isCurrent && meta.sha256 && meta.sha256 !== item.sha256)
          );
        const behindOfficial = Boolean(
          item.targetCoreVersion && compareCoreVersion(officialWebVer, item.targetCoreVersion) > 0
        );
        const head = document.createElement("div");
        head.className = "card-head";
        if (item.icon && /^data:image\/(png|jpeg|webp);base64,/i.test(item.icon)) {
          const img = document.createElement("img");
          img.className = "thumb";
          img.src = item.icon;
          img.alt = item.name || item.id;
          head.appendChild(img);
        }
        const headBody = document.createElement("div");
        headBody.className = "card-head-body";
        const top = document.createElement("div");
        top.className = "card-top";
        const nameSpan = document.createElement("span");
        nameSpan.className = "name";
        nameSpan.textContent = `${item.name} · v${item.version}`;
        const metaSpan = document.createElement("span");
        metaSpan.className = "meta";
        const statusParts = [];
        if (isCurrent) statusParts.push("активен");
        if (source === "draft") statusParts.push("черновик");
        if (item.authorName) statusParts.push(item.authorName);
        if (statusParts.length) {
          metaSpan.appendChild(document.createTextNode(`${statusParts.join(" · ")} · `));
        }
        const baseSpan = document.createElement("span");
        if (behindOfficial) baseSpan.className = "lag";
        const baseVal = String(item.targetCoreVersion || officialWebVer).trim();
        baseSpan.textContent = /^\d+$/.test(baseVal) ? `база /${baseVal}` : `база v${baseVal}`;
        metaSpan.appendChild(baseSpan);
        top.append(nameSpan, metaSpan);
        headBody.appendChild(top);
        const kindEl = document.createElement("div");
        kindEl.className = "meta";
        kindEl.textContent = item.kind === "standalone" ? "вид: глобальный реворк" : "вид: на базе официального";
        headBody.appendChild(kindEl);
        head.appendChild(headBody);
        card.appendChild(head);

        if (hasUpdate) {
          const curVer = isCurrent ? meta.version : inst?.version || "?";
          const updLine = document.createElement("div");
          updLine.className = "upd";
          updLine.textContent = `текущая: v${curVer} → новая: v${item.version}`;
          card.appendChild(updLine);
        }

        if (item.description) {
          const desc = document.createElement("div");
          desc.className = "desc";
          desc.textContent = item.description;
          card.appendChild(desc);
        }
        if (item.changelog) {
          const ch = document.createElement("div");
          ch.className = "meta";
          ch.textContent = `изменения: ${item.changelog}`;
          card.appendChild(ch);
        }

        const actions = document.createElement("div");
        actions.className = "actions";
        if (hasUpdate) {
          actions.appendChild(
            btn("↑ обновить", () => {
              recordInstalled({ ...item, source });
              switchClient(item.id, source, item);
            }, { positive: true })
          );
        }
        if (!isCurrent && item.hasWebBundle !== false) {
          actions.appendChild(
            btn(inst ? "выбрать" : "установить и открыть", () => switchClient(item.id, source, item), { positive: true })
          );
        }
        const buildOrder = [
          ["windows", "windows .exe"],
          ["darwin-arm64", "macos apple silicon .dmg"],
          ["darwin-x64", "macos intel .dmg"],
          ["android", "android .apk"],
          ["ios", "ios .ipa"],
        ];
        const itemBuilds = buildOrder.filter(([t]) => item.builds && item.builds[t]);
        if (itemBuilds.length) {
          const buildsBox = document.createElement("div");
          buildsBox.style.cssText = "display:flex;flex-direction:column;gap:4px;border-top:1px solid #452e5c;padding-top:6px;margin-top:4px;";
          const bLbl = document.createElement("div");
          bLbl.className = "meta";
          bLbl.textContent = "ручная загрузка";
          buildsBox.appendChild(bLbl);
          for (const [target, label] of itemBuilds) {
            const url = `/app/api/clients/build?id=${encodeURIComponent(item.id)}&target=${encodeURIComponent(target)}&source=${encodeURIComponent(source)}`;
            buildsBox.appendChild(btn(`↓ ${label}`, () => window.location.assign(url)));
          }
          card.appendChild(buildsBox);
        }
        if (inst && !isCurrent) {
          actions.appendChild(
            btn("удалить с устройства", () => {
              removeInstalled(item.id);
              void renderBody();
            })
          );
        }
        if (source === "draft") {
          actions.appendChild(
            btn("опубликовать", async () => {
              try {
                await apiJson("/app/api/clients/publish", {
                  method: "POST",
                  body: JSON.stringify({ id: item.id, fromDraft: true, expectedSha256: item.sha256 }),
                });
                setNotice(`клиент «${item.name}» опубликован`);
                void renderBody();
              } catch (err) {
                setNotice(`ошибка: ${err.message}`);
              }
            }, { positive: true })
          );
          actions.appendChild(
            btn("удалить черновик", async () => {
              try {
                await apiJson("/app/api/clients/draft/delete", {
                  method: "POST",
                  body: JSON.stringify({ id: item.id }),
                });
                removeInstalled(item.id);
                if (isCurrent) switchToOfficial();
                else void renderBody();
              } catch (err) {
                setNotice(`ошибка: ${err.message}`);
              }
            })
          );
        } else if (item.canUnpublish) {
          actions.appendChild(
            btn("удалить из каталога", async () => {
              try {
                await apiJson("/app/api/clients/unpublish", {
                  method: "POST",
                  body: JSON.stringify({ id: item.id, version: item.versionKey }),
                });
                if (isCurrent) switchToOfficial();
                else void renderBody();
              } catch (err) {
                setNotice(`ошибка: ${err.message}`);
              }
            })
          );
        }
        card.appendChild(actions);
        body.appendChild(card);
      };

      const catalog = Array.isArray(data.catalog) ? data.catalog : [];
      const drafts = Array.isArray(data.drafts) ? data.drafts : [];
      if (catalog.length) {
        const lbl = document.createElement("div");
        lbl.className = "section-lbl";
        lbl.textContent = "витрина клиентов";
        body.appendChild(lbl);
        for (const item of catalog) renderClientCard(item, "catalog");
      }
      if (drafts.length) {
        const lbl = document.createElement("div");
        lbl.className = "section-lbl";
        lbl.textContent = "локальные черновики";
        body.appendChild(lbl);
        for (const item of drafts) renderClientCard(item, "draft");
      }
      if (!catalog.length && !drafts.length) {
        const empty = document.createElement("div");
        empty.className = "meta";
        empty.textContent = "альтернативных клиентов пока нет — подключи MCP clients и создай первый";
        body.appendChild(empty);
      }
    }

    void renderBody();
  }

  window.addEventListener("error", (ev) => {
    if (!isReady) showRecovery(ev?.message || "runtime error");
  });
  window.addEventListener("unhandledrejection", (ev) => {
    if (!isReady) showRecovery(ev?.reason?.message || ev?.reason || "unhandled rejection");
  });
  window.addEventListener(
    "keydown",
    (ev) => {
      if (!(ev.ctrlKey || ev.metaKey) || !ev.shiftKey || !ev.altKey) return;
      if (ev.code === "Backspace") {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        switchToOfficial();
        return;
      }
      if (ev.code === "Digit0") {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        void openClientsModal();
      }
    },
    true
  );

  window.AmadeusClientHost = Object.freeze({
    client: meta,
    prompt: CLIENT_AGENT_PROMPT,
    hotkeys: Object.freeze({
      openClientsModal: "Ctrl+Shift+Alt+0",
      switchToOfficial: "Ctrl+Shift+Alt+Backspace",
    }),
    ready() {
      isReady = true;
      if (recoveryEl) {
        recoveryEl.remove();
        recoveryEl = null;
      }
    },
    openClientsModal,
    switchToOfficial,
    switchClient,
    hideFloatingBadge() {
      badgeHidden = true;
      renderBadge(false);
    },
    showFloatingBadge() {
      badgeHidden = false;
      renderBadge(false);
    },
  });

  // Render subtle badge and check for updates in background once DOM is ready.
  const initHost = () => {
    renderBadge(false);
    fetchClientsCatalog().catch(() => {});
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHost, { once: true });
  } else {
    initHost();
  }
})();
