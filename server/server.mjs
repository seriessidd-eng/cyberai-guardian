// CyberAI Guardian prototype — local dashboard server.
//
// Serves the Muse-style dashboard and bridges it to the running local
// OpenClaw CYBERAI Gateway over the documented v4 WebSocket protocol.
// No Gateway config changes, no restarts, no secrets in responses.

import http from "node:http";
import { readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GatewayClient } from "./gateway-client.mjs";
import { LiveKitTokens } from "./livekit-tokens.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PORT = Number(process.env.CYBERAI_GUARDIAN_PORT ?? 4180);
const HOST = process.env.CYBERAI_GUARDIAN_HOST ?? "127.0.0.1";
const MAIN_SESSION = process.env.CYBERAI_GUARDIAN_SESSION ?? "agent:main:dashboard:cyberai-guardian";
const FAST_SESSION = process.env.CYBERAI_GUARDIAN_FAST_SESSION ?? "agent:fast:dashboard:cyberai-guardian";
const ACCESS_TOKEN = process.env.CYBERAI_GUARDIAN_TOKEN ?? "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const gateway = new GatewayClient();
const sseClients = new Set();
const events = [];
const MAX_EVENTS = 400;
const RUN_DIR = path.join(__dirname, "..", ".run");
const MISSION_LOG = path.join(RUN_DIR, "missions.json");
const missions = [];
const runText = new Map();

// ------------------------------------------------------------------ circle room
// LiveKit backs the Circle Room: the Android client asks this server for a
// room-scoped access token, then joins over WebRTC. Keys stay server-side.
const LIVEKIT_URL = process.env.CYBERAI_LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const CIRCLE_ROOM = process.env.CYBERAI_CIRCLE_ROOM ?? "cyberai-circle";
let livekit = null;

// ---------------------------------------------------------------- access token
// The Android client reaches this server over the LAN, so every /api route
// (except /api/ping) requires a bearer token. The token is generated once and
// written to .run/access-token.txt (owner-only permissions), never into a
// response body, never into the frontend bundle.
let accessToken = ACCESS_TOKEN;
const TOKEN_FILE = path.join(RUN_DIR, "access-token.txt");

async function ensureAccessToken() {
  if (accessToken) return accessToken;
  try {
    const prev = (await readFile(TOKEN_FILE, "utf8")).trim();
    if (prev.length >= 16) {
      accessToken = prev;
      return accessToken;
    }
  } catch {
    /* no token yet */
  }
  accessToken = randomBytes(24).toString("base64url");
  await mkdir(RUN_DIR, { recursive: true });
  await writeFile(TOKEN_FILE, `${accessToken}\n`, { mode: 0o600 });
  console.log(`[guardian] access token generated: ${accessToken}`);
  console.log("[guardian] (also stored in .run/access-token.txt, mode 0600)");
  return accessToken;
}

// Build a LiveKit WebSocket URL that the calling client can reach.
//
// The Guardian API may be reached through any host name/IP the operator uses
// (localhost from the host itself, LAN IP from a phone). The media server
// listens on the same machine, so the safest advertised URL is the request's
// host with the LiveKit port swapped in. An explicit CYBERAI_LIVEKIT_URL
// override still wins for hosted/TLS setups.
// The LiveKit management API always lives on the Guardian host, never on the
// client-facing address: the server talks to it over the loopback interface.
function livekitAdminUrl() {
  const u = new URL(LIVEKIT_URL);
  u.hostname = "127.0.0.1";
  // LIVEKIT_URL is a websocket URL (ws://); the management API is plain HTTP.
  if (u.protocol === "ws:") u.protocol = "http:";
  else if (u.protocol === "wss:") u.protocol = "https:";
  return u.toString().replace(/\/$/, "");
}

function clientReachableLivekitUrl(req) {
  if (process.env.CYBERAI_LIVEKIT_URL) return process.env.CYBERAI_LIVEKIT_URL;
  const livekitPort = new URL(LIVEKIT_URL).port || "7880";
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
  const secure = forwardedProto === "https" || String(req.headers["x-forwarded-tls"] ?? "") === "1";
  const hostHeader = String(req.headers.host ?? "").split(",")[0].trim();
  const hostname = hostHeader.replace(/:\d+$/, "") || "127.0.0.1";
  // A wildcard/empty host means the client connected by IP; fall back to the
  // configured LiveKit host in that case.
  if (!hostname || hostname === "0.0.0.0" || hostname === "[::]") return LIVEKIT_URL;
  return `${secure ? "wss" : "ws"}://${hostname}:${livekitPort}`;
}

function tokenFingerprint(value) {  if (!value) return "none";
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function tokenOk(req) {
  if (!accessToken) return true;
  const header = req.headers["x-guardian-token"];
  if (typeof header === "string" && header === accessToken) return true;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth === `Bearer ${accessToken}`) return true;
  return false;
}

// ------------------------------------------------------------------- avatar TTS
// Renders the agent's reply as PCM WAV for the Android live-avatar view.
// Uses a local offline synthesizer (espeak, with pico2wave fallback) so the
// avatar needs no cloud credential and works on the owner's LAN.
const TTS_VOICE = process.env.CYBERAI_GUARDIAN_VOICE ?? "en-us+f3";
const TTS_RATE = process.env.CYBERAI_GUARDIAN_TTS_RATE ?? "158";

async function synthesizeSpeech(text) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 900);
  if (!clean) throw new Error("text required");
  const wav = path.join(RUN_DIR, `tts-${Date.now()}.wav`);
  await runTts(clean, wav);
  const buf = await readFile(wav);
  return { wav: buf, voice: TTS_VOICE };
}

function runTts(text, wav) {
  return new Promise((resolve, reject) => {
    const espeak = spawn("espeak", ["-v", TTS_VOICE, "-s", TTS_RATE, "-w", wav, text], {
      stdio: "ignore",
    });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolve();
    };
    espeak.on("error", () => {
      // espeak unavailable -> pico2wave reads the text from stdin
      const pico = spawn("pico2wave", ["-w", wav], { stdio: ["pipe", "ignore", "ignore"] });
      pico.on("error", (e) => done(e));
      pico.on("close", (code) =>
        done(code === 0 ? null : new Error(`pico2wave exited with code ${code}`)),
      );
      pico.stdin.end(`${text}\n`);
    });
    espeak.on("close", (code) =>
      done(code === 0 ? null : new Error(`espeak exited with code ${code}`)),
    );
  });
}

async function loadMissions() {
  try {
    const raw = await readFile(MISSION_LOG, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) missions.push(...parsed);
  } catch {
    /* no persisted log yet */
  }
}

async function persistMissions() {
  try {
    await mkdir(RUN_DIR, { recursive: true });
    await writeFile(MISSION_LOG, JSON.stringify(missions.slice(-100), null, 2));
  } catch (err) {
    console.warn(`[guardian] mission log persist failed: ${err.message}`);
  }
}

function recordMission(entry) {
  missions.push(entry);
  if (missions.length > 100) missions.shift();
  persistMissions();
}

function updateMission(runId, patch) {
  const found = [...missions].reverse().find((m) => m.runId === runId);
  if (!found) return;
  Object.assign(found, patch);
  persistMissions();
}

function pushEvent(type, payload) {
  const record = { type, payload, at: Date.now() };
  events.push(record);
  if (events.length > MAX_EVENTS) events.shift();
  const frame = `event: ${type}\ndata: ${JSON.stringify(record)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

gateway.addEventListener("state", (ev) => {
  pushEvent("gateway-state", { state: ev.detail.state, detail: ev.detail?.detail ?? null });
});
gateway.addEventListener("event", (ev) => {
  const frame = ev.detail;
  if (!frame || typeof frame !== "object") return;
  // Forward chat + approval + session lifecycle events to the dashboard.
  const name = frame.event ?? "";
  if (
    name === "chat" ||
    name.startsWith("chat.") ||
    name.includes("approval") ||
    name === "sessions.changed"
  ) {
    pushEvent("gateway-event", frame);
  }
  // Mirror chat lifecycle to the server log for debugging without secrets.
  if (name === "chat" && process.env.CYBERAI_GUARDIAN_TRACE === "1") {
    const p = frame.payload ?? {};
    console.log(
      `[trace] chat run=${p.runId} session=${p.sessionKey} state=${p.state} phase=${p.phase ?? ""} text=${String(
        p.deltaText ?? "",
      ).slice(0, 80)}`,
    );
  }
  // Track mission lifecycle from live chat frames.
  if (name === "chat") {
    const p = frame.payload ?? {};
    if (p.runId) {
      if (p.state === "delta" && p.deltaText) {
        runText.set(p.runId, `${runText.get(p.runId) ?? ""}${p.deltaText}`);
      }
      if (p.state === "status") {
        updateMission(p.runId, { status: p.phase ?? "running" });
      } else if (p.state === "final") {
        const part =
          p.message?.content?.find?.((c) => c.type === "text") ?? {};
        const msgText = String(part.text ?? "");
        // The Gateway can emit more than one final frame: the real answer, then a
        // fallback/status notice. Never let the notice overwrite the answer.
        const isNotice =
          part.openclawStatusNotice === true ||
          part.openclawFallback === true ||
          /^\s*[\u21aa\u2794\u27a4\u2192]?\s*Model\s+Fallback/i.test(msgText);
        const delta = String(runText.get(p.runId) ?? "");
        let text = delta.trim() ? delta : msgText.trim();
        if (isNotice && text === msgText.trim() && msgText.trim()) {
          // keep whatever was already recorded; fall back to delta text
          text = delta.trim() || "";
        }
        const existing = missions.find((m) => m.runId === p.runId);
        if (!isNotice || !existing?.result) {
          runText.delete(p.runId);
          updateMission(p.runId, {
            status: "done",
            result: text.slice(0, 1200),
            stopReason: p.stopReason ?? null,
            finishedAt: Date.now(),
          });
          pushEvent("mission-done", {
            runId: p.runId,
            sessionKey: p.sessionKey ?? null,
            agentId: p.agentId ?? null,
            result: text.slice(0, 1200),
          });
        }
      } else if (p.state === "error") {
        updateMission(p.runId, { status: "failed", result: p.error?.message ?? "run failed" });
      }
    }
  }
});

await gateway.connect();
console.log(`[guardian] gateway connected: ${gateway.url}`);
await loadMissions();
await ensureAccessToken();
livekit = await LiveKitTokens.load();
console.log(livekit
  ? `[guardian] livekit tokens ready (${LIVEKIT_URL})`
  : "[guardian] livekit not configured — Circle Room token requests will 503");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
  try {
    // Lightweight request trace (method, path, status, peer) so LAN clients
    // can be diagnosed without guessing. No tokens or bodies are logged.
    const trace = { method: req.method, path: url.pathname, at: Date.now() };
    res.on("finish", () => {
      console.log(`[http] ${trace.method} ${trace.path} -> ${res.statusCode}`);
    });
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/ping" && !tokenOk(req)) {
      console.log(`[http] token mismatch: expected ${tokenFingerprint(accessToken)} got ${tokenFingerprint(req.headers["x-guardian-token"])} len=${String(req.headers["x-guardian-token"] ?? "").length}`);
      return json(res, { ok: false, error: "unauthorized" }, 401);
    }
    if (url.pathname === "/api/stream") return handleStream(req, res);
    if (url.pathname === "/api/ping") return json(res, { ok: true, name: "cyberai-guardian" });
    if (url.pathname === "/api/state") return json(res, await buildState());
    if (url.pathname === "/api/history") {
      const sessionKey = url.searchParams.get("sessionKey") ?? MAIN_SESSION;
      const limit = Number(url.searchParams.get("limit") ?? 40);
      const history = await gateway.chatHistory(sessionKey, limit);
      return json(res, history);
    }
    if (url.pathname === "/api/events") return json(res, { events: events.slice(-120) });
    if (url.pathname === "/api/mission" && req.method === "POST") return handleMission(req, res);
    if (url.pathname === "/api/agents" && req.method === "POST") return handleDelegate(req, res);
    if (url.pathname === "/api/abort" && req.method === "POST") return handleAbort(req, res);
    if (url.pathname === "/api/approvals" && req.method === "POST") return handleApproval(req, res);
    if (url.pathname === "/api/avatar/speak" && req.method === "POST") return handleSpeak(req, res);
    if (url.pathname === "/api/circle/token" && req.method === "POST") return handleCircleToken(req, res);
    if (url.pathname === "/api/circle/room" && req.method === "GET") {
      // Advertise the media server on an address the *client* can actually
      // reach: reuse the host the client used for the Guardian API, and keep
      // the LiveKit port. A phone hitting http://192.168.x.x:4180 must not be
      // handed ws://127.0.0.1:7880 (which would point at the phone itself).
      const clientWs = clientReachableLivekitUrl(req);
      return json(res, {
        ok: true,
        url: clientWs.replace(/^ws/, "http").replace(/^wss/, "https"),
        wsUrl: clientWs,
        room: CIRCLE_ROOM,
        configured: Boolean(livekit),
      });
    }
    if (url.pathname === "/api/circle/participants" && req.method === "GET") {
      // Real roster from the LiveKit server's management API, so the app
      // shows who is actually in the room instead of guessing.
      if (!livekit) return json(res, { ok: false, error: "livekit not configured", participants: [] });
      try {
        const admin = livekit.mintAdmin({ room: CIRCLE_ROOM, ttlSeconds: 60 });
        const r = await fetch(`${livekitAdminUrl()}/twirp/livekit.RoomService/ListParticipants`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
          body: JSON.stringify({ room: CIRCLE_ROOM }),
        });
        if (!r.ok) {
          return json(res, { ok: false, error: `livekit ${r.status}`, participants: [] });
        }
        const data = await r.json();
        const participants = (data.participants ?? []).map((p) => ({
          identity: p.identity,
          name: p.name || p.identity,
          state: p.state ?? "",
          // LiveKit reports each track's media kind in `type` (AUDIO/VIDEO)
          // and the origin in `source` (CAMERA/MICROPHONE/SCREEN_SHARE).
          tracks: (p.tracks ?? []).map((t) => {
            const kind = String(t.type ?? t.kind ?? "").toUpperCase();
            const source = String(t.source ?? "").toUpperCase();
            const label = source && source !== "UNKNOWN"
              ? `${kind}:${source.toLowerCase().replace("_", "-")}`
              : kind;
            return t.muted ? `${label} (muted)` : label;
          }).filter(Boolean),
          joinedAt: p.joined_at_ms ? Number(p.joined_at_ms) : (p.joined_at ? Number(p.joined_at) * 1000 : null),
        }));
        return json(res, { ok: true, room: CIRCLE_ROOM, participants });
      } catch (err) {
        return json(res, { ok: false, error: err.message, participants: [] });
      }
    }
    if (url.pathname === "/api/avatar/last" && req.method === "GET") {
      const last = [...missions].reverse().find((m) => m.result);
      return json(res, { ok: true, text: last?.result ?? null, runId: last?.runId ?? null });
    }
    if (url.pathname === "/download/app.apk") return serveApk(res);
    return serveStatic(url.pathname, res);
  } catch (err) {
    json(res, { ok: false, error: err.message, details: err.details ?? null }, 500);
  }
});

function json(res, body, status = 200) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(data);
}

function handleStream(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(`event: gateway-state\ndata: ${JSON.stringify({ state: gateway.state })}\n\n`);
  sseClients.add(res);
  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      /* ignore */
    }
  }, 20000);
  req.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
}

async function buildState() {
  const [health, agents, sessions, audit, approvals] = await Promise.all([
    gateway.health().catch((e) => ({ ok: false, error: e.message })),
    gateway.agentsList().catch((e) => ({ agents: [], error: e.message })),
    gateway.sessionsList({ limit: 30 }).catch((e) => ({ sessions: [], error: e.message })),
    gateway.auditActivity({ limit: 60 }).catch((e) => ({ events: [], error: e.message })),
    gateway.approvalList().catch((e) => ({ approvals: [], error: e.message })),
  ]);

  return {
    ok: true,
    gateway: {
      state: gateway.state,
      url: gateway.url,
      version: gateway.hello?.server?.version ?? null,
      scopes: gateway.hello?.auth?.scopes ?? [],
      protocol: gateway.hello?.protocol ?? null,
    },
    health: {
      ok: health?.ok ?? false,
      plugins: health?.plugins?.loaded ?? [],
      pluginErrors: health?.plugins?.errors ?? [],
      channels: Object.fromEntries(
        Object.entries(health?.channels ?? {}).map(([k, v]) => [k, { status: v?.statusState ?? v?.state ?? null, connected: v?.connected ?? null }]),
      ),
    },
    agents: (agents?.agents ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      model:
        typeof a.model === "string"
          ? a.model
          : (a.model?.primary ?? a.agentRuntime?.model ?? null),
      fallbacks: Array.isArray(a.model?.fallbacks) ? a.model.fallbacks.slice(0, 4) : [],
      utilityModel: a.utilityModel ?? null,
      thinkingDefault: a.thinkingDefault ?? null,
      emoji: a.identity?.emoji ?? null,
      workspace: a.workspace ?? null,
    })),
    sessions: (sessions?.sessions ?? []).map((s) => ({
      key: s.key ?? s.sessionKey,
      agentId: s.agentId,
      label: s.label ?? s.title ?? null,
      updatedAt: s.updatedAt ?? null,
      hasActiveRun: s.hasActiveRun ?? false,
    })),
    audit: (audit?.events ?? []).slice(0, 60).map((e) => ({
      sequence: e.sequence,
      at: e.occurredAt,
      kind: e.kind,
      action: e.action,
      status: e.status,
      toolName: e.toolName ?? null,
      agentId: e.agentId,
      sessionKey: e.sessionKey,
      runId: e.runId,
    })),
    approvals: normalizeApprovals(approvals),
    missions: missions.slice(-50).reverse(),
    sessionKeys: { main: MAIN_SESSION, fast: FAST_SESSION },
  };
}

function normalizeApprovals(raw) {
  const list = raw?.approvals ?? raw?.pending ?? (Array.isArray(raw) ? raw : []);
  return list.map((a) => ({
    id: a.id ?? a.approvalId,
    kind: a.kind ?? a.type ?? "exec",
    status: a.status ?? "pending",
    title: a.title ?? a.summary ?? a.command ?? "Pending approval",
    toolName: a.toolName ?? a.tool ?? null,
    createdAt: a.createdAt ?? a.createdAtMs ?? null,
    risk: a.risk ?? a.riskLevel ?? null,
  }));
}

async function handleMission(req, res) {
  const body = await readJson(req);
  const message = String(body?.message ?? "").trim();
  if (!message) return json(res, { ok: false, error: "message required" }, 400);
  const target = body?.agentId === "fast" ? FAST_SESSION : MAIN_SESSION;
  const ack = await gateway.chatSend(target, message, {
    idempotencyKey: body?.idempotencyKey ?? `guardian-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timeoutMs: body?.timeoutMs ?? 600000,
  });
  recordMission({
    runId: ack?.runId ?? null,
    sessionKey: target,
    agentId: body?.agentId ?? "main",
    goal: message.slice(0, 300),
    status: "admitted",
    at: Date.now(),
    result: null,
  });
  pushEvent("mission-ack", { sessionKey: target, ack });
  return json(res, { ok: true, sessionKey: target, ack });
}

async function handleDelegate(req, res) {
  const body = await readJson(req);
  const agentId = String(body?.agentId ?? "").trim();
  const message = String(body?.message ?? "").trim();
  if (!agentId || !message) return json(res, { ok: false, error: "agentId and message required" }, 400);
  const sessionKey = `agent:${agentId}:dashboard:cyberai-guardian`;
  const ack = await gateway.chatSend(sessionKey, message, {
    idempotencyKey: body?.idempotencyKey ?? `guardian-${agentId}-${Date.now()}`,
    timeoutMs: body?.timeoutMs ?? 600000,
  });
  recordMission({
    runId: ack?.runId ?? null,
    sessionKey,
    agentId,
    goal: message.slice(0, 300),
    status: "admitted",
    at: Date.now(),
    result: null,
  });
  pushEvent("mission-ack", { sessionKey, ack });
  return json(res, { ok: true, sessionKey, ack });
}

async function handleCircleToken(req, res) {
  if (!livekit) {
    return json(res, {
      ok: false,
      error: "livekit not configured",
      hint: "run scripts/run-livekit.sh start on the Guardian host",
    }, 503);
  }
  const body = await readJson(req);
  const identity = String(body?.identity ?? "").trim();
  if (!identity) return json(res, { ok: false, error: "identity required" }, 400);
  const room = String(body?.room ?? CIRCLE_ROOM).trim() || CIRCLE_ROOM;
  const token = livekit.mint(room, identity, {
    ttlSeconds: Number(body?.ttlSeconds ?? 3600),
    canPublish: body?.canPublish !== false,
    canSubscribe: body?.canSubscribe !== false,
    metadata: String(body?.metadata ?? "cyberai-guardian"),
  });
  return json(res, {
    ok: true,
    token,
    url: LIVEKIT_URL,
    room,
    identity,
  });
}

async function handleAbort(req, res) {
  const body = await readJson(req);
  const result = await gateway.chatAbort(body?.sessionKey ?? MAIN_SESSION, body?.runId);
  return json(res, { ok: true, result });
}

async function handleApproval(req, res) {
  const body = await readJson(req);
  const result = await gateway.request("exec.approval.resolve", {
    id: body?.id,
    decision: body?.decision ?? "approve",
  });
  return json(res, { ok: true, result });
}

async function handleSpeak(req, res) {
  const body = await readJson(req);
  let text = String(body?.text ?? "").trim();
  if (!text && body?.speakLast) {
    const last = [...missions].reverse().find((m) => m.result);
    text = last?.result ?? "";
  }
  if (!text) return json(res, { ok: false, error: "text required" }, 400);
  const { wav, voice } = await synthesizeSpeech(text);
  return json(res, {
    ok: true,
    text,
    voice,
    mime: "audio/wav",
    sampleRate: 22050,
    channels: 1,
    bits: 16,
    audio: wav.toString("base64"),
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

async function serveApk(res) {
  // The APK lives in the sibling Android project on a dev host. Point
  // CYBERAI_APK_PATH at it when the two are deployed apart.
  const candidates = [
    process.env.CYBERAI_APK_PATH,
    path.join(__dirname, "..", "..", "cyberai-guardian-android", "CYBERAI-Guardian.apk"),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": "application/vnd.android.package-archive",
        "content-length": String(body.length),
        "content-disposition": 'attachment; filename="CYBERAI-Guardian.apk"',
        "cache-control": "no-store",
      });
      res.end(body);
      return;
    } catch {
      // try the next candidate
    }
  }
  res.writeHead(404, { "content-type": "text/plain" }).end("apk not found");
}

async function serveStatic(pathname, res) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = path.join(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(target);
    res.writeHead(200, {
      "content-type": MIME[path.extname(target)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  }
}

server.listen(PORT, HOST, () => {
  console.log(`[guardian] dashboard: http://${HOST}:${PORT}`);
  console.log(`[guardian] main session: ${MAIN_SESSION}`);
  if (accessToken) console.log("[guardian] api auth: X-Guardian-Token required");
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    gateway.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
  });
}
