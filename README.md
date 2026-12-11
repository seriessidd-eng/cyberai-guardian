# CYBERAI Guardian — Prototype

A Muse-style, consumer-friendly front end for the existing **OpenClaw CYBERAI** stack.
The dashboard is a thin client over the **live local Gateway** — the fleet, the agents, the tools
and the audit trail are all the real ones. Nothing is mocked except the parts explicitly called out
below.

```
projects/cyberai-guardian-prototype/
├── server/
│   ├── gateway-client.mjs   # dependency-free Gateway WS client (protocol v4, operator role)
│   └── server.mjs           # local HTTP + SSE server, mission ledger, RPC routes
├── public/                  # Muse-inspired dark UI (HTML/CSS/vanilla JS)
├── scripts/
│   ├── bridge-smoke.mjs     # handshake + RPC smoke test
│   ├── frame-probe.mjs      # capture raw chat event frames
│   ├── shot.mjs             # CDP screenshot + DOM probe (no puppeteer)
│   └── shot-views.mjs       # screenshot every dashboard view
├── research/
│   ├── muse-apk-analysis.md # static UX study of Meta Muse (com.facebook.aura)
│   ├── gateway-integration.md
│   └── apk/                 # APK + decompiled resources (never installed)
└── artifacts/               # verification screenshots
```

## Run

```bash
cd projects/cyberai-guardian-prototype
node server/server.mjs
# → dashboard: http://127.0.0.1:4180
```

Environment overrides:

| Variable | Default | Purpose |
|---|---|---|
| `CYBERAI_GUARDIAN_PORT` | `4180` | HTTP port |
| `CYBERAI_GUARDIAN_HOST` | `127.0.0.1` | bind address |
| `CYBERAI_GATEWAY_URL` | `ws://127.0.0.1:18789` | Gateway WebSocket |
| `CYBERAI_GUARDIAN_TRACE` | unset | `1` logs chat lifecycle frames |
| `OPENCLAW_GATEWAY_TOKEN` | — | Gateway token (else read from `~/.openclaw/gateway.systemd.env` / `~/.openclaw/.env`) |

The Gateway token is resolved **at runtime only** — never logged, never sent to the browser,
never written into the frontend bundle.

## What is live

- **Gateway bridge** — protocol v4 handshake, scopes `operator.read / operator.write /
  operator.approvals / operator.questions`. RPCs: `health`, `agents.list`, `sessions.list`,
  `audit.activity.list`, `exec.approval.list`, `chat.history`, `chat.send`, `chat.abort`,
  `exec.approval.resolve`.
- **Mission lane** — one-sentence goal → routed to the selected agent session → live phase
  progress from real `chat` frames → final result attached to the mission row.
- **Agent Fleet** — all 15 live agents with primary model, fallbacks, workspace path and a
  per-agent dispatch box (each agent keeps its own workspace and tool policy).
- **Evidence Trail** — live `audit.activity.list` metadata (no secrets).
- **Approval Gates** — pending approvals from `exec.approval.list`, approve/deny via
  `exec.approval.resolve`.
- **Mission persistence** — ledger in `.run/missions.json`, reloaded at boot.

## What is not wired yet (honest)

- **Circle Room** — the room shell (participants, screen share, avatar call, evidence record)
  renders as the target UX; real multi-party video + screen share needs LiveKit/Pipecat and a
  signaling service.
- **Avatar calling** — UI only; real-time avatar transport is phase 2.
- **Approve/deny path** — implemented but not exercised against a live pending approval
  (none existed during testing).
- **Local mock mode** — not implemented: if the Gateway is down the dashboard fails loudly
  instead of silently faking data.

## Verified

See `research/gateway-integration.md` §6 for the full verification log.
