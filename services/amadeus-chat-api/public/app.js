(() => {
  const AMADEUS_ASCII = [
    "                     /@|",
    "                   /%@#|   AMADEUS // SYSTEM",
    "                 /%@@/|@@|",
    "               /%@@/  |@@|   Steins;Gate Research Lab",
    "             /%@@/ /%#|@@|",
    "           /%@@/ /%@@@|@@|   [ KurisuConnect v2 ]",
    "         /%@@/________|@@|___  ____  __  __  _____",
    "       /%@@/ |@@@\\ |@@@\\ |@@@|/@@@@\\|@@||@@|/@@@@/",
    "     /%@@/   |@|@|  --|@||@|@||@||@||@@||@@||@|--+",
    "   /%@@/_____|@|@| ___|@||@|@||@@@@||@@||@@|\\@@@@\\",
    " /%@@@@@@@@@@|@|@||@@@@@||@@@||@|---+\\@@@@@|/@@@@/",
    "+------------+---+-------+----+------+-----+-----+",
    "  MIDI: Hacking to the Gate (@estoulsmidistudio)",
  ].join("\n");

  const state = {
    me: null,
    sessions: [],
    activeKey: null,
    messages: [],
    streamingText: "",
    streamingRunId: null,
    activeTools: [],
    es: null,
    pendingApprovalId: null,
    pcMount: { connected: false, name: "", localPath: "" },
    vmBrowse: { rootId: "", relPath: ".", roots: [], dirs: [] },
    stopHeroKas: null,
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderMarkdown(raw) {
    const text = String(raw || "");
    const blocks = [];
    let idx = 0;
    const withTokens = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const token = `\x00CODEBLOCK_${idx++}\x00`;
      blocks.push({ lang, code });
      return token;
    });

    let html = escapeHtml(withTokens)
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|\n)### ([^\n]+)/g, "$1<h4>$2</h4>")
      .replace(/(^|\n)## ([^\n]+)/g, "$1<h3>$2</h3>")
      .replace(/(^|\n)# ([^\n]+)/g, "$1<h2>$2</h2>")
      .replace(/\n/g, "<br/>");

    blocks.forEach((b, i) => {
      const safe = escapeHtml(b.code);
      const blockHtml = `<pre><button class="copy-btn" data-copy="${i}">COPY</button><code>${safe}</code></pre>`;
      html = html.replace(`\x00CODEBLOCK_${i}\x00`, blockHtml);
    });
    return { html, blocks };
  }

  function formatTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function activeSession() {
    return state.sessions.find((x) => x.key === state.activeKey) || null;
  }

  function updatePcBar(info) {
    state.pcMount = info || { connected: false };
    const dot = $("pcDot");
    const txt = $("pcStatusText");
    if (info && info.connected) {
      dot.className = "status-dot on";
      txt.textContent = `SSHFS: ${info.name || info.localPath || "ON"}`;
    } else if (info && info.status) {
      dot.className = "status-dot off";
      txt.textContent = info.status;
    } else {
      dot.className = "status-dot off";
      txt.textContent = "SSHFS: не подключён";
    }
    updateChatWorkspacePill();
  }

  function updateChatWorkspacePill() {
    const s = activeSession();
    const btn = $("chatWorkspaceBtn");
    if (!s) {
      btn.classList.add("hidden");
      return;
    }
    btn.classList.remove("hidden");
    const ws = s.workspace || { mode: "none" };
    const dot = $("wsDot");
    const lbl = $("wsLabel");
    if (ws.mode === "pc") {
      const matched = state.pcMount.connected && (!ws.localPath || !state.pcMount.localPath || state.pcMount.localPath === ws.localPath);
      dot.className = matched ? "status-dot on" : "status-dot off";
      lbl.textContent = `💻 ПК: ${ws.name || "папка"}`;
    } else if (ws.mode === "vm") {
      dot.className = "status-dot on";
      lbl.textContent = `🖥 ВМ: ${ws.name || ws.relPath || "папка"}`;
    } else {
      dot.className = "status-dot off";
      lbl.textContent = "📁 Выбрать папку";
    }
  }

  async function syncDesktopFolderForSession(session) {
    if (!session || state.streamingRunId) return; // Never interrupt an active run
    const ws = session.workspace || { mode: "none" };
    if (ws.mode === "pc" && ws.localPath && window.amadeusNative?.connectFolder) {
      if (!state.pcMount.connected || state.pcMount.localPath !== ws.localPath) {
        try {
          const st = await window.amadeusNative.connectFolder(ws.localPath);
          if (st) updatePcBar(st);
        } catch {}
      }
    }
  }

  function renderSessions() {
    const projEl = $("projectList");
    const tgEl = $("telegramList");
    projEl.innerHTML = "";
    tgEl.innerHTML = "";

    const makeItem = (s) => {
      const btn = document.createElement("button");
      btn.className = "session-item" + (s.key === state.activeKey ? " active" : "");
      const ws = s.workspace || { mode: "none" };
      const wsTag = ws.mode === "pc" ? "💻" : ws.mode === "vm" ? "🖥" : "";
      const forkTag = s.forkedFrom ? "⑂ " : "";
      btn.innerHTML = `<div class="session-item-row"><span class="session-item-title">${forkTag}${escapeHtml(s.title)}</span><span class="session-item-ws">${wsTag}</span></div><span class="session-item-time">${formatTime(s.updatedAt)}</span>`;
      btn.onclick = () => selectSession(s.key);
      return btn;
    };

    const projects = state.sessions.filter((s) => s.source === "amadeus");
    const tg = state.sessions.filter((s) => s.source === "telegram");

    projEl.innerHTML = projects.length ? "" : `<div class="session-item-time" style="padding:4px 8px">Пока нет проектов</div>`;
    projects.forEach((s) => projEl.appendChild(makeItem(s)));
    tgEl.innerHTML = tg.length ? "" : `<div class="session-item-time" style="padding:4px 8px">Нет диалогов</div>`;
    tg.forEach((s) => tgEl.appendChild(makeItem(s)));
  }

  function renderWelcome(container) {
    if (state.stopHeroKas) {
      state.stopHeroKas();
      state.stopHeroKas = null;
    }
    container.innerHTML = `
      <div class="welcome-scene">
        <div class="welcome-hero">
          <canvas id="heroKasCanvas" class="hero-kas" width="180" height="180"></canvas>
          <pre class="ascii-banner">${escapeHtml(AMADEUS_ASCII)}</pre>
        </div>
        <div class="welcome-sub">Выбери диалог слева или создай новый проект. Для каждого чата можно привязать папку ПК или сервера (ВМ).</div>
      </div>`;
    const hero = $("heroKasCanvas");
    if (hero && window.AmadeusKAS1) {
      state.stopHeroKas = window.AmadeusKAS1.attach(hero, { fps: 20 });
    }
  }

  function renderMessages() {
    const container = $("messages");
    if (!state.activeKey || (!state.messages.length && !state.streamingRunId)) {
      renderWelcome(container);
      return;
    }
    if (state.stopHeroKas) {
      state.stopHeroKas();
      state.stopHeroKas = null;
    }
    container.innerHTML = "";

    const list = [...state.messages];
    if (state.streamingRunId) {
      list.push({
        role: "assistant",
        text: state.streamingText || "…",
        tools: [...state.activeTools],
        streaming: true,
      });
    }

    for (let idx = 0; idx < list.length; idx++) {
      const m = list[idx];
      const wrap = document.createElement("div");
      wrap.className = `msg-wrap ${m.role}`;

      const el = document.createElement("div");
      el.className = `msg ${m.role}`;
      if (m.role === "user") {
        el.textContent = m.text;
      } else {
        let toolsHtml = "";
        if (m.tools && m.tools.length) {
          toolsHtml = `<div class="msg-tools">${m.tools.map((t) => `<span class="tool-badge">${escapeHtml(t)}</span>`).join("")}</div>`;
        }
        const { html, blocks } = renderMarkdown(m.text);
        el.innerHTML = toolsHtml + html;
        el.querySelectorAll(".copy-btn").forEach((btn) => {
          btn.onclick = () => {
            const bIdx = Number(btn.getAttribute("data-copy"));
            navigator.clipboard?.writeText(blocks[bIdx]?.code || "");
            btn.textContent = "OK";
            setTimeout(() => (btn.textContent = "COPY"), 1400);
          };
        });
      }
      wrap.appendChild(el);

      // Fork button: on any user message (with entryId), or on assistant message followed by a user message with entryId
      let forkEntryId = null;
      let forkLabel = "⑂ Форк отсюда";
      if (!m.streaming && m.role === "user" && m.entryId) {
        forkEntryId = m.entryId;
        forkLabel = "⑂ Форк с этого шага";
      } else if (!m.streaming && m.role === "assistant") {
        const nextUser = list.slice(idx + 1).find((x) => x.role === "user" && x.entryId);
        if (nextUser) {
          forkEntryId = nextUser.entryId;
          forkLabel = "⑂ Форк после ответа";
        }
      }
      if (forkEntryId) {
        const footer = document.createElement("div");
        footer.className = "msg-footer";
        const fbtn = document.createElement("button");
        fbtn.className = "fork-btn";
        fbtn.textContent = forkLabel;
        fbtn.onclick = () => forkAtEntry(forkEntryId);
        footer.appendChild(fbtn);
        wrap.appendChild(footer);
      }

      container.appendChild(wrap);
    }
    container.scrollTop = container.scrollHeight;
  }

  function setBusy(busy) {
    $("sendBtn").classList.toggle("hidden", busy);
    $("stopBtn").classList.toggle("hidden", !busy);
    $("toolBar").classList.toggle("hidden", !busy || !state.activeTools.length);
    if (state.activeTools.length) {
      $("toolBar").textContent = "▶ TOOLS: " + state.activeTools.join(" → ");
    }
  }

  async function selectSession(key) {
    state.activeKey = key;
    state.streamingText = "";
    state.streamingRunId = null;
    state.activeTools = [];
    setBusy(false);

    const s = activeSession();
    $("chatTitle").textContent = s ? s.title : key;
    const pill = $("chatSource");
    pill.textContent = s?.forkedFrom ? "⑂ Форк" : s?.source === "amadeus" ? "Проект" : "Telegram";
    pill.classList.remove("hidden");

    const isTg = s?.source === "telegram";
    $("deliverWrap").classList.toggle("hidden", !isTg);
    // Default ON for Telegram threads so user's messages + replies mirror cleanly to TG
    $("deliverCheckbox").checked = isTg;

    updateChatWorkspacePill();
    renderSessions();

    try {
      const data = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}`);
      state.messages = data.messages || [];
      if (s && data.workspace) {
        s.workspace = data.workspace;
        updateChatWorkspacePill();
      }
      renderMessages();
      await syncDesktopFolderForSession(s);
    } catch (err) {
      state.messages = [{ role: "assistant", text: `Ошибка загрузки истории: ${err.message}` }];
      renderMessages();
    }
  }

  async function forkAtEntry(entryId) {
    const s = activeSession();
    if (!s) return;
    const title = window.prompt("Название форкнутой ветки:", `Форк: ${s.title}`);
    if (title === null) return;
    try {
      const res = await api("/app/api/sessions/fork", {
        method: "POST",
        body: JSON.stringify({ sessionKey: s.key, entryId, title: title.trim() || undefined }),
      });
      state.sessions.unshift(res.session);
      await selectSession(res.session.key);
      if (res.editorText) {
        const input = $("input");
        input.value = res.editorText;
        input.focus();
      }
    } catch (err) {
      alert("Не удалось форкнуть диалог: " + err.message);
    }
  }

  async function createProject() {
    const title = window.prompt("Название проекта / диалога:", "Новый проект");
    if (title === null) return;
    try {
      const { session } = await api("/app/api/sessions", {
        method: "POST",
        body: JSON.stringify({ title: title.trim() || "Новый проект" }),
      });
      state.sessions.unshift(session);
      await selectSession(session.key);
    } catch (err) {
      alert("Не удалось создать проект: " + err.message);
    }
  }

  async function sendMessage() {
    const input = $("input");
    const text = input.value.trim();
    if (!text) return;
    if (!state.activeKey) {
      const { session } = await api("/app/api/sessions", {
        method: "POST",
        body: JSON.stringify({ title: text.slice(0, 42) }),
      });
      state.sessions.unshift(session);
      await selectSession(session.key);
    }

    input.value = "";
    input.style.height = "auto";
    state.messages.push({ role: "user", text, timestamp: Date.now() });
    state.streamingText = "";
    state.activeTools = [];
    state.streamingRunId = "pending";
    setBusy(true);
    renderMessages();

    try {
      const res = await api("/app/api/sessions/send", {
        method: "POST",
        body: JSON.stringify({
          sessionKey: state.activeKey,
          message: text,
          thinking: $("thinkingSelect").value,
          deliver: $("deliverCheckbox").checked,
        }),
      });
      state.streamingRunId = res.runId || "active";
    } catch (err) {
      state.streamingRunId = null;
      setBusy(false);
      state.messages.push({ role: "assistant", text: `Ошибка отправки: ${err.message}` });
      renderMessages();
    }
  }

  async function abortRun() {
    if (!state.activeKey) return;
    try {
      await api("/app/api/sessions/abort", {
        method: "POST",
        body: JSON.stringify({ sessionKey: state.activeKey, runId: state.streamingRunId }),
      });
    } catch {}
    state.streamingRunId = null;
    setBusy(false);
  }

  // --- Workspace Picker Modal (PC + VM + None) ---
  function switchWsTab(tab) {
    $("tabPcBtn").classList.toggle("active", tab === "pc");
    $("tabVmBtn").classList.toggle("active", tab === "vm");
    $("tabNoneBtn").classList.toggle("active", tab === "none");
    $("panelPc").classList.toggle("hidden", tab !== "pc");
    $("panelVm").classList.toggle("hidden", tab !== "vm");
    $("panelNone").classList.toggle("hidden", tab !== "none");
    if (tab === "vm") loadVmDirs(state.vmBrowse.rootId, state.vmBrowse.relPath);
  }

  async function openWorkspaceModal() {
    const s = activeSession();
    if (!s) return;
    const ws = s.workspace || { mode: "none" };
    $("pcCurrentInfo").textContent = ws.mode === "pc" ? `${ws.localPath || ws.name}` : "Не выбрана для этого чата";
    state.vmBrowse.rootId = ws.mode === "vm" ? ws.rootId || "" : "";
    state.vmBrowse.relPath = ws.mode === "vm" ? ws.relPath || "." : ".";
    switchWsTab(ws.mode === "vm" ? "vm" : "pc");
    $("workspaceModal").classList.remove("hidden");
  }

  async function loadVmDirs(rootId, relPath) {
    const listEl = $("vmDirList");
    listEl.innerHTML = `<div class="vm-dir-item">Загрузка…</div>`;
    try {
      const q = new URLSearchParams({ root: rootId || "", path: relPath || "." });
      const data = await api(`/app/api/vm/dirs?${q}`);
      state.vmBrowse = { rootId: data.activeRoot, relPath: data.currentRel, roots: data.roots, dirs: data.dirs };

      const sel = $("vmRootSelect");
      sel.innerHTML = data.roots.map((r) => `<option value="${escapeHtml(r.id)}" ${r.id === data.activeRoot ? "selected" : ""}>${escapeHtml(r.label)}</option>`).join("");
      $("vmBreadcrumb").textContent = data.currentAbs;

      listEl.innerHTML = "";
      if (!data.dirs.length) {
        listEl.innerHTML = `<div class="vm-dir-item" style="color:var(--muted)">(подпапок нет)</div>`;
      } else {
        for (const d of data.dirs) {
          const b = document.createElement("button");
          b.className = "vm-dir-item";
          b.textContent = `📁 ${d.name}/`;
          b.onclick = () => loadVmDirs(data.activeRoot, d.relPath);
          listEl.appendChild(b);
        }
      }
    } catch (err) {
      listEl.innerHTML = `<div class="vm-dir-item" style="color:var(--danger)">Ошибка: ${escapeHtml(err.message)}</div>`;
    }
  }

  async function saveChatWorkspace(payload) {
    const s = activeSession();
    if (!s) return;
    const res = await api("/app/api/sessions/workspace", {
      method: "POST",
      body: JSON.stringify({ sessionKey: s.key, ...payload }),
    });
    s.workspace = res.workspace;
    updateChatWorkspacePill();
    renderSessions();
    $("workspaceModal").classList.add("hidden");
  }

  function extractEventText(message) {
    if (!message) return "";
    if (typeof message === "string") return message;
    if (typeof message.text === "string") return message.text;
    if (Array.isArray(message.content)) {
      return message.content
        .filter((b) => b && b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
    }
    return "";
  }

  function connectEvents() {
    if (state.es) state.es.close();
    const es = new EventSource("/app/api/events", { withCredentials: true });
    state.es = es;

    es.addEventListener("chat", (ev) => {
      const data = JSON.parse(ev.data);
      if (data.sessionKey !== state.activeKey) {
        refreshSessions().catch(() => {});
        return;
      }
      const msgText = extractEventText(data.message);
      if (data.state === "delta") {
        if (msgText) state.streamingText = msgText;
        if (!state.streamingRunId) state.streamingRunId = data.runId || "active";
        setBusy(true);
        renderMessages();
      } else if (data.state === "final") {
        state.streamingRunId = null;
        state.streamingText = "";
        state.activeTools = [];
        setBusy(false);
        // Reload history cleanly so entryIds for forking are up to date
        api(`/app/api/sessions/history?key=${encodeURIComponent(state.activeKey)}`)
          .then((h) => {
            state.messages = h.messages || [];
            renderMessages();
          })
          .catch(() => renderMessages());
        refreshSessions().catch(() => {});
      } else if (data.state === "error" || data.state === "aborted") {
        state.streamingRunId = null;
        state.streamingText = "";
        setBusy(false);
        if (data.errorMessage) {
          state.messages.push({ role: "assistant", text: `Ошибка: ${data.errorMessage}` });
        }
        renderMessages();
      }
    });

    es.addEventListener("tool", (ev) => {
      const data = JSON.parse(ev.data);
      if (data.sessionKey !== state.activeKey) return;
      const name = data?.data?.name || data?.data?.toolName;
      if (name && !state.activeTools.includes(name)) {
        state.activeTools.push(name);
        setBusy(true);
        renderMessages();
      }
    });
  }

  async function refreshSessions() {
    const data = await api("/app/api/sessions");
    state.sessions = data.sessions || [];
    renderSessions();
    updateChatWorkspacePill();
  }

  async function refreshMe() {
    const me = await api("/app/api/me");
    state.me = me;
    $("userMeta").textContent = `TG:${me.owner} [${me.role}]`;
    if (me.thinkingDefault) $("thinkingSelect").value = me.thinkingDefault;
    if (me.folder?.connected && !state.pcMount.connected) {
      updatePcBar(me.folder);
    }
  }

  window.amadeusUI = {
    setFolderStatus(info) {
      updatePcBar(info);
    },
    requestApproval(req) {
      state.pendingApprovalId = req.id;
      $("approvalFolder").textContent = `Папка: ${req.root || ""}`;
      $("approvalCmd").textContent = req.command || "";
      $("approvalModal").classList.remove("hidden");
    },
  };

  function resolveApproval(decision) {
    $("approvalModal").classList.add("hidden");
    const id = state.pendingApprovalId;
    state.pendingApprovalId = null;
    if (id && window.amadeusNative?.respondApproval) {
      window.amadeusNative.respondApproval(id, decision);
    }
  }

  // Auto-wire Wails v2 Go bindings when running inside Amadeus Desktop
  if (!window.amadeusNative && window.go?.main?.App) {
    const goApp = window.go.main.App;
    window.amadeusNative = {
      ensureAuth: () => goApp.EnsureAuth(),
      pickFolder: () => goApp.PickFolder(),
      connectFolder: (p) => (goApp.ConnectFolder ? goApp.ConnectFolder(p) : null),
      disconnectFolder: () => goApp.DisconnectFolder(),
      getFolderStatus: () => goApp.GetFolderStatus(),
      respondApproval: (id, decision) => goApp.RespondApproval(id, decision),
    };
    window.runtime?.EventsOn?.("amadeus:folder", (info) => window.amadeusUI.setFolderStatus(info));
    window.runtime?.EventsOn?.("amadeus:approval", (req) => window.amadeusUI.requestApproval(req));
  }

  async function boot() {
    if (window.AmadeusKAS1) {
      window.AmadeusKAS1.attach($("miniKasCanvas"), { fps: 18 });
    }

    $("midiBtn").onclick = async () => {
      try {
        const on = await window.AmadeusMIDI.toggle();
        $("midiBtn").textContent = on ? "♪ MIDI: ON" : "♪ MIDI: OFF";
        $("midiBtn").classList.toggle("on", on);
      } catch (e) {
        alert("MIDI недоступен: " + e.message);
      }
    };

    $("newProjectBtn").onclick = createProject;
    $("sendBtn").onclick = sendMessage;
    $("stopBtn").onclick = abortRun;
    $("approveOnceBtn").onclick = () => resolveApproval("once");
    $("approveSessionBtn").onclick = () => resolveApproval("session");
    $("denyCmdBtn").onclick = () => resolveApproval("deny");

    // Workspace modal controls
    $("chatWorkspaceBtn").onclick = openWorkspaceModal;
    $("closeWsModalBtn").onclick = () => $("workspaceModal").classList.add("hidden");
    $("tabPcBtn").onclick = () => switchWsTab("pc");
    $("tabVmBtn").onclick = () => switchWsTab("vm");
    $("tabNoneBtn").onclick = () => switchWsTab("none");

    $("modalPickPcBtn").onclick = async () => {
      if (!window.amadeusNative?.pickFolder) {
        alert("Выбор локальной папки ПК доступен внутри десктопного приложения Amadeus.");
        return;
      }
      const st = await window.amadeusNative.pickFolder();
      if (st && st.localPath) {
        updatePcBar(st);
        await saveChatWorkspace({ mode: "pc", localPath: st.localPath, name: st.name });
      }
    };
    $("vmRootSelect").onchange = (e) => loadVmDirs(e.target.value, ".");
    $("vmUpBtn").onclick = () => {
      const cur = state.vmBrowse.relPath;
      if (!cur || cur === ".") return;
      const parts = cur.split("/");
      parts.pop();
      loadVmDirs(state.vmBrowse.rootId, parts.join("/") || ".");
    };
    $("vmNewDirBtn").onclick = async () => {
      const name = window.prompt("Имя новой папки на сервере (латиница/цифры/._-):");
      if (!name || !name.trim()) return;
      try {
        const res = await api("/app/api/vm/mkdir", {
          method: "POST",
          body: JSON.stringify({ rootId: state.vmBrowse.rootId, parentRel: state.vmBrowse.relPath, name: name.trim() }),
        });
        await loadVmDirs(state.vmBrowse.rootId, res.created.relPath);
      } catch (err) {
        alert("Ошибка: " + err.message);
      }
    };
    $("vmSelectCurrentBtn").onclick = () =>
      saveChatWorkspace({ mode: "vm", rootId: state.vmBrowse.rootId, relPath: state.vmBrowse.relPath });
    $("wsClearBtn").onclick = () => saveChatWorkspace({ mode: "none" });

    const input = $("input");
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 180) + "px";
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    renderMessages();

    try {
      if (window.amadeusNative?.ensureAuth) {
        await window.amadeusNative.ensureAuth();
      }
      await refreshMe();
      await refreshSessions();
      connectEvents();
    } catch (err) {
      $("userMeta").textContent = "AUTH ERROR";
      $("messages").innerHTML = `<div class="welcome-scene"><div class="welcome-sub">Нет авторизации: ${escapeHtml(err.message)}</div></div>`;
    }
  }

  boot();
})();
