// CyberAI Guardian — minimal OpenClaw Gateway operator client (protocol v4).
// Speaks the documented Gateway WebSocket protocol directly:
//   connect.challenge -> connect frame -> hello-ok -> RPC req/res + event frames.
//
// Auth: shared gateway token, resolved at runtime from the local OpenClaw env
// files. The token value is never logged, never returned to the browser, and
// never written to disk by this module.

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const PROTOCOL = 4;

function resolveToken() {
  const envCandidates = [
    process.env.OPENCLAW_GATEWAY_TOKEN,
    path.join(homedir(), ".openclaw", "gateway.systemd.env"),
    path.join(homedir(), ".openclaw", ".env"),
  ];
  for (const source of envCandidates) {
    if (!source) continue;
    if (source.includes(path.sep)) {
      if (!existsSync(source)) continue;
      const text = readFileSync(source, "utf8");
      const match = text.match(/^\s*(?:export\s+)?OPENCLAW_GATEWAY_TOKEN\s*=\s*(.+)$/m);
      if (!match) continue;
      const value = match[1].trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    } else if (source.trim()) {
      return source.trim();
    }
  }
  throw new Error("Gateway token not found (checked env + ~/.openclaw/*.env)");
}

function resolveGatewayUrl() {
  const explicit = process.env.CYBERAI_GATEWAY_URL;
  if (explicit) return explicit;
  const cfgPath = path.join(homedir(), ".openclaw", "openclaw.json");
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      const port = cfg?.gateway?.port ?? 18789;
      const host = cfg?.gateway?.bind === "lan" ? "127.0.0.1" : "127.0.0.1";
      return `ws://${host}:${port}`;
    } catch {
      /* fall through to default */
    }
  }
  return "ws://127.0.0.1:18789";
}

export class GatewayClient extends EventTarget {
  constructor({ scopes = ["operator.read", "operator.write", "operator.approvals", "operator.questions"] } = {}) {
    super();
    this.scopes = scopes;
    this.url = resolveGatewayUrl();
    this.token = resolveToken();
    this.ws = null;
    this.connected = false;
    this.hello = null;
    this.challenge = null;
    this.seq = 0;
    this.pending = new Map();
    this.state = "idle";
  }

  setState(state, detail) {
    this.state = state;
    this.emit("state", { state, detail, at: Date.now() });
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async connect() {
    if (this.connected) return this.hello;
    this.setState("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;

    await new Promise((resolve, reject) => {
      const onError = () => reject(new Error(`Gateway socket error for ${this.url}`));
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("open", () => {
        ws.removeEventListener("error", onError);
        resolve();
      });
    });

    ws.addEventListener("message", (ev) => this.handleMessage(ev.data));
    ws.addEventListener("close", () => {
      this.connected = false;
      this.setState("disconnected");
      for (const [, entry] of this.pending) entry.reject(new Error("Gateway connection closed"));
      this.pending.clear();
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Gateway connect timeout")), 30000);
      const onHello = (ev) => {
        if (ev.detail?.ok === false) {
          clearTimeout(timer);
          reject(new Error(`Gateway rejected connect: ${ev.detail?.error?.message ?? "unknown"}`));
          return;
        }
        clearTimeout(timer);
        resolve();
      };
      this.addEventListener("hello", onHello, { once: true });
    });

    return this.hello;
  }

  handleMessage(raw) {
    let frame;
    try {
      frame = JSON.parse(typeof raw === "string" ? raw : String(raw));
    } catch {
      return;
    }
    if (frame.type === "event") {
      if (frame.event === "connect.challenge") {
        this.challenge = frame.payload;
        this.sendConnect();
        return;
      }
      this.emit("event", frame);
      return;
    }
    if (frame.type === "res") {
      const entry = this.pending.get(frame.id);
      if (!entry) {
        this.emit("hello", frame);
        return;
      }
      this.pending.delete(frame.id);
      if (frame.ok === false) {
        entry.reject(Object.assign(new Error(frame.error?.message ?? "Gateway RPC error"), { details: frame.error }));
      } else {
        entry.resolve(frame.payload ?? frame.result ?? {});
      }
      return;
    }
  }

  sendConnect() {
    // Client id/mode must come from the Gateway's allow-list
    // (see gateway/protocol/handshake.md and the connect schema).
    const client = {
      id: "gateway-client",
      version: "0.1.0",
      platform: "linux",
      mode: "backend",
    };
    this.request("connect", {
      minProtocol: PROTOCOL,
      maxProtocol: PROTOCOL,
      client,
      role: "operator",
      scopes: this.scopes,
      caps: [],
      commands: [],
      permissions: {},
      auth: { token: this.token },
      locale: "en-US",
      userAgent: "cyberai-guardian-prototype/0.1.0",
    })
      .then((payload) => {
        this.hello = payload;
        this.connected = true;
        this.setState("connected");
        this.emit("hello", { ok: true, payload });
      })
      .catch((err) => {
        this.setState("error", err.message);
        this.emit("hello", { ok: false, error: { message: err.message } });
      });
  }

  request(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error("Gateway socket not ready"));
    }
    const id = `cg-${++this.seq}-${Date.now()}`;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Gateway RPC ${method} timed out`));
        }
      }, 180000);
    });
    this.ws.send(JSON.stringify({ type: "req", id, method, params }));
    return promise;
  }

  // ---- convenience RPCs -------------------------------------------------
  health() {
    return this.request("health", {});
  }
  agentsList() {
    return this.request("agents.list", {});
  }
  sessionsList({ limit = 40 } = {}) {
    return this.request("sessions.list", { limit });
  }
  auditActivity({ limit = 40 } = {}) {
    return this.request("audit.activity.list", { limit });
  }
  approvalList() {
    return this.request("exec.approval.list", {});
  }
  chatHistory(sessionKey, limit = 40) {
    return this.request("chat.history", { sessionKey, limit });
  }
  chatSend(sessionKey, message, extra = {}) {
    return this.request("chat.send", {
      sessionKey,
      message,
      idempotencyKey: extra.idempotencyKey,
      timeoutMs: extra.timeoutMs,
    });
  }
  chatAbort(sessionKey, runId) {
    return this.request("chat.abort", { sessionKey, runId });
  }
  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}
