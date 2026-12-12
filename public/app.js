// CyberAI Guardian dashboard — client logic.
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  gateway: null,
  health: null,
  agents: [],
  sessions: [],
  audit: [],
  approvals: [],
  missions: [],
  selectedAgent: "main",
};

const TEMPLATES = {
  "guarded-soc":
    "Triage the most recent Wazuh/SIEM alerts on this host, rank them by real risk, explain the top findings with evidence, and draft a containment plan that waits for my approval before any action.",
  concierge:
    "Explain my current OpenClaw CYBERAI posture like a friendly security concierge: what is running, what the fleet can do, and what needs attention today.",
  incident:
    "Open an incident room for a suspected compromise: build a timeline from available evidence, list confirmed vs suspected facts, and prepare reversible containment options for my approval.",
  briefing:
    "Produce a cinematic daily security briefing from the latest threat-intel and audit activity, with an executive summary, top risks, and next actions.",
  hypothesis:
    "Using multi-path hypothesis search, explore and rank the most plausible explanations for the current anomaly, showing evidence for and against each.",
};

const AMP = String.fromCharCode(38);

// ---------- guardian access token ----------
// The Guardian API requires X-Guardian-Token. The token lives in the server's
// .run/access-token.txt (mode 0600) and is never embedded in this bundle;
// the operator pastes it once and it is kept in localStorage for this browser.
function guardianToken() {
  return localStorage.getItem("guardianToken") ?? "";
}

function setGuardianToken(value) {
  const t = String(value ?? "").trim();
  if (t) localStorage.setItem("guardianToken", t);
  else localStorage.removeItem("guardianToken");
}

async function apiFetch(path, options = {}) {
  const opts = { ...options };
  opts.headers = { ...(options.headers ?? {}) };
  const token = guardianToken();
  if (token) opts.headers["X-Guardian-Token"] = token;
  if (opts.body && typeof opts.body === "string" && !opts.headers["content-type"]) {
    opts.headers["content-type"] = "application/json";
  }
  const res = await fetch(path, opts);
  if (res.status === 401) {
    const err = new Error("unauthorized — Guardian token required");
    err.unauthorized = true;
    throw err;
  }
  return res;
}

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => {
    if (c === "&") return AMP + "amp;";
    if (c === "<") return AMP + "lt;";
    if (c === ">") return AMP + "gt;";
    if (c === '"') return AMP + "quot;";
    return AMP + "#39;";
  });
}

function timeAgo(ts) {
  if (!ts) return "—";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86400)}d ago`;
}

// ---------- boot ----------
async function boot() {
  wireUI();
  await refresh();
  connectStream();
  setInterval(refresh, 20000);
}

function wireUI() {
  $("#runBtn").addEventListener("click", runMission);
  $("#refreshBtn").addEventListener("click", refresh);
  $("#newMission").addEventListener("click", () => {
    switchView("missions");
    $("#goalInput").focus();
  });
  $$(".nav-item").forEach((btn) =>
    btn.addEventListener("click", () => switchView(btn.dataset.view)),
  );
  $$(".template").forEach((btn) =>
    btn.addEventListener("click", () => {
      switchView("missions");
      $("#goalInput").value = TEMPLATES[btn.dataset.template] ?? "";
      $("#goalInput").focus();
    }),
  );
  $$(".chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      state.selectedAgent = chip.dataset.agent;
      $("#agentSelect").value = state.selectedAgent;
      $$(".chip").forEach((c) => c.classList.toggle("on", c === chip));
    }),
  );
  $("#agentSelect").addEventListener("change", (e) => {
    state.selectedAgent = e.target.value;
    $$(".chip").forEach((c) => c.classList.toggle("on", c.dataset.agent === state.selectedAgent));
  });
  $("#goalInput").addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") runMission();
  });
}

function switchView(view) {
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach((v) => v.classList.toggle("hidden", v.id !== `view-${view}`));
  $("#viewTitle").textContent = {
    missions: "Mission Control",
    agents: "Agent Fleet",
    circle: "Circle Room",
    evidence: "Evidence Trail",
    approvals: "Approval Gates",
  }[view];
}

// ---------- data ----------
async function refresh() {
  try {
    const res = await apiFetch("/api/state");
    const data = await res.json();
    if (!data.ok) throw new Error(data.error ?? "state fetch failed");
    state.gateway = data.gateway;
    state.health = data.health;
    state.agents = data.agents;
    state.sessions = data.sessions;
    state.audit = data.audit;
    state.approvals = data.approvals;
    state.missions = data.missions ?? [];
    render();
  } catch (err) {
    setConn("bad", "error", err.message);
    if (err.unauthorized) showTokenGate();
  }
}

function render() {
  const g = state.gateway;
  if (g) {
    $("#brandSub").textContent = `v${g.version ?? "?"} · proto ${g.protocol ?? "?"}`;
    $("#statVersion").textContent = g.version ?? "—";
    $("#connSub").textContent = `${g.url ?? ""}`;
    setConn(g.state === "connected" ? "ok" : "bad", g.state, g.url ?? "");
  }
  $("#statPlugins").textContent = state.health?.plugins?.length ?? "—";
  $("#statAgents").textContent = state.agents.length;

  renderMissions();
  renderAgents();
  renderAudit();
  renderApprovals();
}

function setConn(kind, label, sub) {
  const dot = $("#connDot");
  dot.className = `conn-dot ${kind}`;
  $("#connLabel").textContent = label;
  $("#connSub").textContent = sub ?? "";
}

// ---------- missions ----------
async function runMission() {
  const message = $("#goalInput").value.trim();
  if (!message) {
    $("#runStatus").textContent = "Type a goal first.";
    $("#runStatus").className = "run-status err";
    return;
  }
  const btn = $("#runBtn");
  btn.disabled = true;
  $("#runStatus").className = "run-status";
  $("#runStatus").textContent = "Admitting mission to Gateway…";

  const agentId = state.selectedAgent;
  const endpoint = agentId === "main" || agentId === "fast" ? "/api/mission" : "/api/agents";
  try {
    const res = await apiFetch(endpoint, {
      method: "POST",
      body: JSON.stringify({ message, agentId }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error ?? "mission rejected");
    const runId = data.ack?.runId ?? "—";
    refresh();
    $("#runStatus").className = "run-status ok";
    $("#runStatus").textContent = `Mission admitted · run ${runId} · session ${data.sessionKey}`;
    pushFeed("mission", `▶ mission accepted by ${agentId} (run ${runId})`, "ok");
  } catch (err) {
    $("#runStatus").className = "run-status err";
    $("#runStatus").textContent = `Rejected: ${err.message}`;
    pushFeed("error", `✖ mission rejected: ${err.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

function renderMissions() {
  $("#missionCount").textContent = state.missions.length ? `${state.missions.length}` : "";
  const el = $("#missionList");
  if (!state.missions.length) {
    el.innerHTML = `<div class="empty-note">No missions yet. Pick a template or write a goal.</div>`;
    return;
  }
  el.innerHTML = state.missions
    .map(
      (m) => `<div class="row">
        <span class="pill run">${esc(m.agentId)}</span><span class="pill">${esc(m.status)}</span>
        <div class="txt">${esc(m.goal)}</div>
        <div class="meta">${esc(m.runId ?? "—")} · ${timeAgo(m.at)}</div>
        ${m.result ? `<div class="meta">↳ ${esc(m.result)}</div>` : ""}
      </div>`,
    )
    .join("");
}

// ---------- agents ----------
function renderAgents() {
  const el = $("#agentGrid");
  if (!state.agents.length) {
    el.innerHTML = `<div class="empty-note">No agents reported by the Gateway.</div>`;
    return;
  }
  el.innerHTML = state.agents
    .map(
      (a) => `<div class="agent-card">
        <h3>${esc(a.emoji ? `${a.emoji} ${a.id}` : a.id)}</h3>
        <div class="model">${esc(a.model ?? "model n/a")}</div>
        ${a.fallbacks?.length ? `<div class="ws">fallbacks: ${esc(a.fallbacks.join(", "))}</div>` : ""}
        <div class="ws">${esc(a.workspace ?? "")}</div>
        <textarea data-task="${esc(a.id)}" placeholder="Task for ${esc(a.id)}…"></textarea>
        <div class="actions">
          <span class="muted" style="font-size:11px">own workspace · own policy</span>
          <button class="ghost" data-run="${esc(a.id)}">Dispatch</button>
        </div>
      </div>`,
    )
    .join("");
  $$("[data-run]").forEach((btn) =>
    btn.addEventListener("click", () => delegate(btn.dataset.run)),
  );
}

async function delegate(agentId) {
  const input = document.querySelector(`[data-task="${CSS.escape(agentId)}"]`);
  const message = (input?.value ?? "").trim();
  if (!message) {
    input?.focus();
    return;
  }
  btnBusy(btnFor(agentId), true);
  try {
    const res = await apiFetch("/api/agents", {
      method: "POST",
      body: JSON.stringify({ agentId, message }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    pushFeed("mission", `▶ ${agentId} dispatched (run ${data.ack?.runId ?? "?"})`, "ok");
    input.value = "";
    switchView("missions");
  } catch (err) {
    pushFeed("error", `✖ ${agentId} dispatch failed: ${err.message}`, "err");
  } finally {
    btnBusy(btnFor(agentId), false);
  }
}

function btnFor(agentId) {
  return document.querySelector(`[data-run="${CSS.escape(agentId)}"]`);
}
function btnBusy(btn, busy) {
  if (!btn) return;
  btn.disabled = busy;
  btn.textContent = busy ? "Dispatching…" : "Dispatch";
}

// ---------- audit / evidence ----------
function renderAudit() {
  const el = $("#auditTable");
  if (!state.audit.length) {
    el.innerHTML = `<tbody><tr><td class="empty-note">No audit events returned.</td></tr></tbody>`;
    return;
  }
  const head = `<thead><tr><th>seq</th><th>when</th><th>kind</th><th>action</th><th>status</th><th>tool</th><th>agent</th><th>session</th></tr></thead>`;
  const body = state.audit
    .map(
      (e) => `<tr>
        <td>${esc(e.sequence)}</td>
        <td>${timeAgo(e.at)}</td>
        <td>${esc(e.kind)}</td>
        <td>${esc(e.action)}</td>
        <td>${esc(e.status ?? "")}</td>
        <td>${esc(e.toolName ?? "")}</td>
        <td>${esc(e.agentId ?? "")}</td>
        <td>${esc((e.sessionKey ?? "").slice(0, 44))}</td>
      </tr>`,
    )
    .join("");
  el.innerHTML = `${head}<tbody>${body}</tbody>`;

  const feed = $("#evidenceList");
  feed.innerHTML = state.audit
    .slice(0, 40)
    .map(
      (e) => `<div class="row">
        <span class="pill ${e.status === "started" ? "run" : e.status === "error" || e.status === "failed" ? "err" : "ok"}">${esc(e.status ?? "")}</span>
        <span class="pill">${esc(e.kind ?? "")}</span>
        <div class="txt">${esc(e.action ?? e.toolName ?? "event")}</div>
        <div class="meta">${esc(e.agentId ?? "")} · ${esc(e.toolName ?? "")} · ${timeAgo(e.at)}</div>
      </div>`,
    )
    .join("");
}

// ---------- approvals ----------
function renderApprovals() {
  $("#approvalBadge").textContent = state.approvals.length;
  const el = $("#approvalList");
  if (!state.approvals.length) {
    el.innerHTML = `<div class="empty-note">No pending approvals. Guardian is operating in observe/advise mode.</div>`;
    return;
  }
  el.innerHTML = state.approvals
    .map(
      (a) => `<div class="approval-card">
        <div>
          <div class="title">${esc(a.title)}</div>
          <div class="meta">${esc(a.kind)}${a.toolName ? " · " + esc(a.toolName) : ""}${a.risk ? " · risk " + esc(a.risk) : ""}${a.createdAt ? " · " + timeAgo(a.createdAt) : ""}</div>
        </div>
        <div class="acts">
          <button class="approve" data-approval="${esc(a.id)}" data-decision="approve">Approve</button>
          <button class="reject" data-approval="${esc(a.id)}" data-decision="deny">Deny</button>
        </div>
      </div>`,
    )
    .join("");
  $$("[data-approval]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await apiFetch("/api/approvals", {
          method: "POST",
          body: JSON.stringify({ id: btn.dataset.approval, decision: btn.dataset.decision }),
        });
        pushFeed("approval", `approval ${btn.dataset.decision}: ${btn.dataset.approval}`, "warn");
        refresh();
      } catch (err) {
        pushFeed("error", `approval failed: ${err.message}`, "err");
        btn.disabled = false;
      }
    }),
  );
}

// ---------- live feed ----------
function pushFeed(kind, text, tone = "") {
  const feed = $("#liveFeed");
  const row = document.createElement("div");
  row.className = "row";
  row.innerHTML = `<span class="pill ${tone}">${esc(kind)}</span><div class="txt">${esc(text)}</div><div class="meta">${new Date().toLocaleTimeString()}</div>`;
  feed.prepend(row);
  while (feed.children.length > 120) feed.lastChild.remove();
}

// ---------- SSE ----------
function connectStream() {
  const es = new EventSource("/api/stream");
  es.addEventListener("gateway-state", (ev) => {
    const data = JSON.parse(ev.data);
    const s = data.payload?.state ?? data.state;
    setConn(s === "connected" ? "ok" : s === "error" ? "bad" : "", s, state.gateway?.url ?? "");
    $("#liveDot").classList.toggle("on", s === "connected");
  });
  es.addEventListener("mission-ack", (ev) => {
    const d = JSON.parse(ev.data).payload;
    pushFeed("gateway", `ack · run ${d?.ack?.runId ?? "?"} · ${d?.ack?.status ?? "?"}`, "run");
  });
  es.addEventListener("gateway-event", (ev) => {
    const frame = JSON.parse(ev.data).payload;
    const name = frame.event ?? "";
    if (name === "chat") {
      const p = frame.payload ?? {};
      if (p.state === "status") {
        pushFeed("run", `${p.agentId ?? "agent"} · ${p.phase ?? "working"}`, "run");
      } else if (p.state === "final") {
        const text =
          p.message?.content?.find?.((c) => c.type === "text")?.text ??
          p.deltaText ??
          "";
        pushFeed("chat", String(text || "run finished").slice(0, 260), "ok");
        refresh();
      } else if (p.state === "error") {
        pushFeed("error", `✖ ${p.error?.message ?? "run error"}`, "err");
        refresh();
      }
    } else if (name.includes("approval")) {
      pushFeed("approval", name, "warn");
      refresh();
    } else if (name === "sessions.changed") {
      refresh();
    }
  });
  es.addEventListener("mission-done", (ev) => {
    const d = JSON.parse(ev.data).payload;
    pushFeed("mission", `✔ ${d.agentId ?? "agent"} finished · ${String(d.result ?? "").slice(0, 160)}`, "ok");
    refresh();
  });
  es.onerror = () => setConn("", "reconnecting…", "");
}

// ---------- token gate ----------
function showTokenGate() {
  const gate = $("#tokenGate");
  if (!gate) return;
  gate.classList.remove("hidden");
  const input = $("#tokenInput");
  if (input && !input.value) input.value = guardianToken();
  input?.focus();
}

function hideTokenGate() {
  $("#tokenGate")?.classList.add("hidden");
}

function wireTokenGate() {
  $("#tokenGate")?.addEventListener("click", (e) => {
    if (e.target.id === "tokenGate") hideTokenGate();
  });
  $("#tokenSubmit")?.addEventListener("click", async () => {
    const value = $("#tokenInput")?.value ?? "";
    setGuardianToken(value);
    hideTokenGate();
    await refresh();
    connectStream();
  });
  $("#tokenInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#tokenSubmit")?.click();
  });
  if (!guardianToken()) showTokenGate();
}

wireTokenGate();
boot();
