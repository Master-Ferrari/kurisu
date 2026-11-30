import crypto from "node:crypto";

/**
 * Persistent OpenClaw Gateway WebSocket RPC v4 client (Node 24 built-in WebSocket, 0 npm deps).
 */
export class GatewayClient {
  constructor({ url = "ws://127.0.0.1:18789", token, onEvent }) {
    this.url = url;
    this.token = token;
    this.onEvent = onEvent;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.pending = new Map();
    this.readyWaiters = [];
    this.reconnectTimer = null;
  }

  start() {
    this.closed = false;
    this.#connect();
  }

  stop() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.ready = false;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("Gateway client stopped"));
    }
    this.pending.clear();
  }

  #scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.#connect();
    }, 2000);
    this.reconnectTimer.unref?.();
  }

  #connect() {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    let connectSent = false;

    const sendConnect = () => {
      if (connectSent || ws.readyState !== WebSocket.OPEN) return;
      connectSent = true;
      const id = "connect-" + crypto.randomUUID();
      this.pending.set(id, {
        resolve: () => {
          this.ready = true;
          const waiters = this.readyWaiters.splice(0);
          for (const w of waiters) w.resolve();
          // Best-effort subscribe to session/chat events
          this.request("sessions.subscribe", {}).catch(() => {});
        },
        reject: (err) => {
          console.error("[gateway] connect failed:", err.message);
          try {
            ws.close();
          } catch {}
        },
        timer: setTimeout(() => {
          this.pending.delete(id);
          try {
            ws.close();
          } catch {}
        }, 10000),
      });
      ws.send(
        JSON.stringify({
          type: "req",
          id,
          method: "connect",
          params: {
            minProtocol: 4,
            maxProtocol: 4,
            client: {
              id: "gateway-client",
              displayName: "amadeus-chat-api",
              version: "1.0.0",
              platform: "linux",
              mode: "backend",
            },
            role: "operator",
            scopes: ["operator.admin", "operator.read", "operator.write"],
            caps: ["tool-events"],
            auth: { token: this.token },
          },
        })
      );
    };

    ws.addEventListener("open", () => {
      // Fallback if connect.challenge does not arrive quickly
      setTimeout(() => {
        if (!connectSent && this.ws === ws) sendConnect();
      }, 600).unref?.();
    });

    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "event") {
        if (msg.event === "connect.challenge") {
          sendConnect();
          return;
        }
        try {
          this.onEvent?.(msg);
        } catch (err) {
          console.error("[gateway] onEvent error:", err);
        }
        return;
      }
      if (msg.type === "res" && msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.payload);
        else entry.reject(new Error(msg.error?.message || "Gateway RPC error"));
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws === ws) {
        this.ws = null;
        this.ready = false;
      }
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("Gateway connection closed"));
      }
      this.pending.clear();
      this.#scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // close event handles cleanup & reconnect
    });
  }

  async waitReady(timeoutMs = 8000) {
    if (this.ready) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(entry);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new Error("OpenClaw Gateway is not ready yet"));
      }, timeoutMs);
      const entry = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this.readyWaiters.push(entry);
    });
  }

  async request(method, params = {}, timeoutMs = 30000) {
    await this.waitReady();
    const id = crypto.randomUUID();
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Gateway RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ type: "req", id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }
}
