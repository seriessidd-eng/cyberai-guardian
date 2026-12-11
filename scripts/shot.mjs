#!/usr/bin/env node
// Minimal CDP screenshot helper (no puppeteer). Launches chromium headless with
// remote debugging, navigates, waits, captures a PNG and dumps DOM stats.
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.argv[2] ?? "http://127.0.0.1:4180/";
const out = process.argv[3] ?? "artifacts/dashboard-verify.png";
const waitMs = Number(process.argv[4] ?? 4000);
const profile = mkdtempSync(join(tmpdir(), "cyberai-shot-"));
const port = 9222 + Math.floor(Math.random() * 500);

const chrome = spawn("chromium", [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--no-first-run",
  "--no-default-browser-check",
  "--hide-scrollbars",
  "--window-size=1600,1100",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });

let stderr = "";
chrome.stderr.on("data", (d) => { stderr += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await res.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error(`chromium devtools endpoint never came up\n${stderr.slice(-800)}`);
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

const wsUrl = await getWsUrl();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.addEventListener("open", res, { once: true });
  ws.addEventListener("error", rej, { once: true });
});
const cdp = new CDP(ws);

const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

await cdp.send("Page.enable", {}, sessionId);
await cdp.send("Runtime.enable", {}, sessionId);
await cdp.send("Emulation.setDeviceMetricsOverride",
  { width: 1600, height: 1100, deviceScaleFactor: 1, mobile: false }, sessionId);
await cdp.send("Page.navigate", { url }, sessionId);
await sleep(waitMs);

const probe = await cdp.send("Runtime.evaluate", {
  expression: `JSON.stringify({
    title: document.title,
    conn: document.querySelector('#connSub')?.textContent,
    connState: document.querySelector('#connState')?.textContent,
    brandSub: document.querySelector('#brandSub')?.textContent,
    statPlugins: document.querySelector('#statPlugins')?.textContent,
    statAgents: document.querySelector('#statAgents')?.textContent,
    statVersion: document.querySelector('#statVersion')?.textContent,
    agentChips: document.querySelectorAll('.agent-chip').length,
    auditRows: document.querySelectorAll('#auditBody tr, #auditTable tr, table tr').length,
    text: document.body.innerText.slice(0, 900)
  })`,
  returnByValue: true,
}, sessionId);

const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
writeFileSync(out, Buffer.from(shot.data, "base64"));

console.log("PROBE " + probe.result.value);
console.log("SCREENSHOT " + out);

ws.close();
chrome.kill("SIGTERM");
await sleep(300);
process.exit(0);
