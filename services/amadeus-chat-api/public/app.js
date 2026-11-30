(() => {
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
      const blockHtml = `<pre><button class="copy-btn" data-copy="${i}">Копировать</button><code>${safe}</code></pre>`;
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

  function updateFolderUi(folder) {
    const dot = $("folderDot");
    const title = $("folderTitle");
    const pathEl = $("folderPath");
    const discBtn = $("disconnectFolderBtn");
    if (folder && folder.connected) {
      dot.className = "status-dot on";
      title.textContent = folder.name || "Подключена папка";
      pathEl.textContent = folder.localPath || "SSHFS активен";
      discBtn.classList.remove("hidden");
    } else {
      dot.className = "status-dot off";
      title.textContent = "Папка не выбрана";
      pathEl.textContent = "Только чат (без доступа к ПК)";
      discBtn.classList.add("hidden");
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
      btn.innerHTML = `<span class="session-item-title">${escapeHtml(s.title)}</span><span class="session-item-time">${formatTime(s.updatedAt)}</span>`;
      btn.onclick = () => selectSession(s.key);
      return btn;
    };

    const projects = state.sessions.filter((s) => s.source === "amadeus");
    const tg = state.sessions.filter((s) => s.source === "telegram");

    if (!projects.length) {
      projEl.innerHTML = `<div class="session-item-time" style="padding:4px 8px">Пока нет проектов</div>`;
    } else {
      projects.forEach((s) => projEl.appendChild(makeItem(s)));
    }
    if (!tg.length) {
      tgEl.innerHTML = `<div class="session-item-time" style="padding:4px 8px">Нет диалогов</div>`;
    } else {
      tg.forEach((s) => tgEl.appendChild(makeItem(s)));
    }
  }

  function renderMessages() {
    const container = $("messages");
    container.innerHTML = "";
    if (!state.activeKey) {
      container.innerHTML = `<div class="empty-state"><div class="empty-title">Amadeus готов к работе</div><div class="empty-sub">Выбери переписку из Telegram слева или создай новую проектную сессию.</div></div>`;
      return;
    }

    const list = [...state.messages];
    if (state.streamingRunId) {
      list.push({
        role: "assistant",
        text: state.streamingText || "…",
        tools: [...state.activeTools],
        streaming: true,
      });
    }

    for (const m of list) {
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
            const idx = Number(btn.getAttribute("data-copy"));
            navigator.clipboard?.writeText(blocks[idx]?.code || "");
            btn.textContent = "Скопировано";
            setTimeout(() => (btn.textContent = "Копировать"), 1500);
          };
        });
      }
      container.appendChild(el);
    }
    container.scrollTop = container.scrollHeight;
  }

  function setBusy(busy) {
    $("sendBtn").classList.toggle("hidden", busy);
    $("stopBtn").classList.toggle("hidden", !busy);
    $("toolBar").classList.toggle("hidden", !busy || !state.activeTools.length);
    if (state.activeTools.length) {
      $("toolBar").textContent = "Инструменты: " + state.activeTools.join(" → ");
    }
  }

  async function selectSession(key) {
    state.activeKey = key;
    state.streamingText = "";
    state.streamingRunId = null;
    state.activeTools = [];
    setBusy(false);

    const s = state.sessions.find((x) => x.key === key);
    $("chatTitle").textContent = s ? s.title : key;
    const pill = $("chatSource");
    pill.textContent = s?.source === "amadeus" ? "Проект" : "Telegram";
    pill.classList.remove("hidden");
    $("deliverWrap").classList.toggle("hidden", s?.source !== "telegram");
    renderSessions();

    try {
      const data = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}`);
      state.messages = data.messages || [];
      renderMessages();
    } catch (err) {
      state.messages = [{ role: "assistant", text: `Ошибка загрузки истории: ${err.message}` }];
      renderMessages();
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
      state.activeKey = session.key;
      renderSessions();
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
        const finalText = msgText || state.streamingText;
        state.streamingRunId = null;
        state.streamingText = "";
        if (finalText) {
          state.messages.push({
            role: "assistant",
            text: finalText,
            tools: [...new Set(state.activeTools)],
            timestamp: Date.now(),
          });
        }
        state.activeTools = [];
        setBusy(false);
        renderMessages();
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

  async function refreshSessions() {
    const data = await api("/app/api/sessions");
    state.sessions = data.sessions || [];
    renderSessions();
  }

  async function refreshMe() {
    const me = await api("/app/api/me");
    state.me = me;
    $("userMeta").textContent = `TG ${me.owner} · ${me.role}`;
    if (me.thinkingDefault) $("thinkingSelect").value = me.thinkingDefault;
    updateFolderUi(me.folder);
  }

  // Native desktop bridge hooks (populated by Wails wrapper)
  window.amadeusUI = {
    setFolderStatus(info) {
      updateFolderUi(info);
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

  async function boot() {
    $("newProjectBtn").onclick = createProject;
    $("sendBtn").onclick = sendMessage;
    $("stopBtn").onclick = abortRun;
    $("approveOnceBtn").onclick = () => resolveApproval("once");
    $("approveSessionBtn").onclick = () => resolveApproval("session");
    $("denyCmdBtn").onclick = () => resolveApproval("deny");

    $("pickFolderBtn").onclick = async () => {
      if (window.amadeusNative?.pickFolder) {
        const res = await window.amadeusNative.pickFolder();
        if (res) updateFolderUi(res);
      } else {
        alert("Выбор папки доступен внутри десктопного приложения Amadeus.");
      }
    };
    $("disconnectFolderBtn").onclick = async () => {
      if (window.amadeusNative?.disconnectFolder) {
        await window.amadeusNative.disconnectFolder();
        updateFolderUi({ connected: false });
      }
    };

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

    try {
      // If running inside Amadeus desktop, let native shell establish the session cookie first
      if (window.amadeusNative?.ensureAuth) {
        await window.amadeusNative.ensureAuth();
      }
      await refreshMe();
      await refreshSessions();
      connectEvents();
      if (state.sessions.length && !state.activeKey) {
        await selectSession(state.sessions[0].key);
      }
    } catch (err) {
      $("userMeta").textContent = "Не авторизован";
      $("messages").innerHTML = `<div class="empty-state"><div class="empty-title">Нет авторизации</div><div class="empty-sub">${escapeHtml(err.message)}</div></div>`;
    }
  }

  // Auto-wire Wails v2 Go bindings when running inside Amadeus Desktop
  if (!window.amadeusNative && window.go?.main?.App) {
    const goApp = window.go.main.App;
    window.amadeusNative = {
      ensureAuth: () => goApp.EnsureAuth(),
      pickFolder: () => goApp.PickFolder(),
      disconnectFolder: () => goApp.DisconnectFolder(),
      getFolderStatus: () => goApp.GetFolderStatus(),
      respondApproval: (id, decision) => goApp.RespondApproval(id, decision),
    };
    window.runtime?.EventsOn?.("amadeus:folder", (info) => window.amadeusUI.setFolderStatus(info));
    window.runtime?.EventsOn?.("amadeus:approval", (req) => window.amadeusUI.requestApproval(req));
  }

  boot();
})();
