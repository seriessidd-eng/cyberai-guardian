// Capture a PNG of the live Circle Room with two real participants joined.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const token = process.argv[2];
const label = process.argv[3] ?? "cam";
const outPath = process.argv[4] ?? "artifacts/circle-live.png";
const origin = process.argv[5] ?? "http://127.0.0.1:4180";
const holdMs = Number(process.argv[6] ?? 30000);

const profile = mkdtempSync(join(tmpdir(), `cyberai-shot-${label}-`));
const port = 10900 + Math.floor(Math.random() * 200);
const chrome = spawn("chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--no-first-run", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  "--autoplay-policy=no-user-gesture-required", "--hide-scrollbars",
  "--window-size=1280,800",
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const cleanup = () => { try { chrome.kill("SIGKILL"); } catch {} };
process.on("exit", cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wsUrlFor() {
  for (let i = 0; i < 60; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("no devtools");
}

const ws = new WebSocket(await wsUrlFor());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
});
function send(method, params = {}, sessionId) {
  const mid = ++id;
  const p = { id: mid, method, params };
  if (sessionId) p.sessionId = sessionId;
  ws.send(JSON.stringify(p));
  return new Promise((resolve, reject) => pending.set(mid, { resolve, reject }));
}

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Page.enable", {}, sessionId);
await send("Runtime.enable", {}, sessionId);
await send("Emulation.setDeviceMetricsOverride", {
  width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
}, sessionId);

async function evaluate(expression) {
  const r = await send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  return r?.result?.value;
}

await send("Page.navigate", { url: `${origin}/circle.html` }, sessionId);
await sleep(2500);
await evaluate(`localStorage.setItem("guardianToken", ${JSON.stringify(token)}); localStorage.setItem("circleIdentity", ${JSON.stringify(`human-${label}`)});`);
await send("Page.reload", {}, sessionId);
await sleep(2500);
await evaluate(`document.querySelector("#joinBtn").click()`);

for (let i = 0; i < 40; i++) {
  await sleep(1000);
  if (await evaluate(`window.__circle?.joined === true`)) break;
}
await sleep(holdMs);

const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
writeFileSync(outPath, Buffer.from(data, "base64"));
console.log(`saved ${outPath}`);
console.log("state:", await evaluate(`JSON.stringify({participants: window.__circle.participants, tracks: window.__circle.tracks, tiles: document.querySelectorAll(".circle-tile").length, status: window.__circle.status})`));
cleanup();
process.exit(0);
