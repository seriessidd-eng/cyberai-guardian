// Open the real Guardian Circle Room page (/circle.html) in headless Chromium,
// unlock it with the Guardian token, click "Join room", then report the live
// room state through window.__circle. Two instances can run concurrently to
// prove multi-party behaviour end-to-end through the actual product page.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const token = process.argv[2];
const label = process.argv[3] ?? "peer";
const origin = process.argv[4] ?? "http://127.0.0.1:4180";
const holdMs = Number(process.argv[5] ?? 25000);

const profile = mkdtempSync(join(tmpdir(), `cyberai-circle-${label}-`));
const port = 10400 + Math.floor(Math.random() * 300);
const chrome = spawn("chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--no-first-run", "--no-default-browser-check",
  "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
  "--disable-extensions",
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let stderr = "";
chrome.stderr.on("data", (d) => { stderr += d.toString(); });
const cleanup = () => { try { chrome.kill("SIGKILL"); } catch {} };
process.on("exit", cleanup);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wsUrlFor() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await res.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("devtools never came up\n" + stderr.slice(-600));
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

const ws = new WebSocket(await wsUrlFor());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
const cdp = new CDP(ws);
const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
await cdp.send("Page.enable", {}, sessionId);
await cdp.send("Runtime.enable", {}, sessionId);

async function evaluate(expression) {
  const r = await cdp.send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (r?.exceptionDetails) return { error: r.exceptionDetails.text };
  return r?.result?.value;
}

await cdp.send("Page.navigate", { url: `${origin}/circle.html` }, sessionId);
await sleep(2500);

// Seed the token the same way the dashboard token gate does, then reload so
// the page picks it up on boot.
await evaluate(`localStorage.setItem("guardianToken", ${JSON.stringify(token)}); localStorage.setItem("circleIdentity", ${JSON.stringify(`human-${label}`)});`);
await cdp.send("Page.reload", {}, sessionId);
await sleep(2500);

const gateVisible = await evaluate(`!document.querySelector("#tokenGate").classList.contains("hidden")`);
if (gateVisible) {
  await evaluate(`document.querySelector("#tokenSubmit").click()`);
  await sleep(1500);
}

// Click "Join room" and wait for the room to report joined.
await evaluate(`document.querySelector("#joinBtn").click()`);

let joined = false;
for (let i = 0; i < 45; i++) {
  await sleep(1000);
  joined = await evaluate(`window.__circle?.joined === true`);
  if (joined) break;
}

if (!joined) {
  const err = await evaluate(`document.querySelector("#stageError")?.textContent || ""`);
  const status = await evaluate(`document.querySelector("#roomStatus")?.textContent || ""`);
  console.log(`RESULT:fail:${label} joined=false status=${status} error=${err}`);
  cleanup();
  process.exit(1);
}

// Hold the connection so a concurrent peer can join and be observed.
const deadline = Date.now() + holdMs;
let snapshot = null;
while (Date.now() < deadline) {
  await sleep(2000);
  snapshot = await evaluate(`JSON.stringify({
    status: window.__circle.status,
    participants: window.__circle.participants,
    tracks: window.__circle.tracks,
    tiles: document.querySelectorAll(".circle-tile").length
  })`);
  const s = JSON.parse(snapshot);
  // CIRCLE_HOLD_ALWAYS=1 keeps the peer in the room for the whole holdMs so a
  // concurrent observer (e.g. the Android app) can sample it while present.
  if (process.env.CIRCLE_HOLD_ALWAYS !== "1" && s.participants.length > 0 && s.tracks > 0) break;
}

console.log(`RESULT:ok:${label} ${snapshot}`);
cleanup();
process.exit(0);
