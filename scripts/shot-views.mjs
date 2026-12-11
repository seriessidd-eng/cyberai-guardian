// Capture screenshots of each dashboard view via CDP.
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://127.0.0.1:4180/";
const outDir = process.argv[3] ?? "artifacts/views";
const profile = mkdtempSync(join(tmpdir(), "cyberai-views-"));
const port = 9600 + Math.floor(Math.random() * 300);

const chrome = spawn("chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--no-first-run", "--no-default-browser-check", "--hide-scrollbars",
  "--window-size=1600,1100", `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("devtools endpoint unavailable");
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

const ws = new WebSocket(await wsUrl());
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
await cdp.send("Page.navigate", { url: base }, sessionId);
await sleep(5000);

const views = ["missions", "agents", "circle", "evidence", "approvals"];
for (const v of views) {
  await cdp.send("Runtime.evaluate", {
    expression: `document.querySelector('.nav-item[data-view="${v}"]').click();`,
  }, sessionId);
  await sleep(1200);
  const probe = await cdp.send("Runtime.evaluate", {
    expression: `JSON.stringify({view:"${v}", title:document.querySelector('#viewTitle')?.textContent,
      visible:[...document.querySelectorAll('.view')].filter(x=>!x.classList.contains('hidden')).map(x=>x.id),
      text:document.querySelector('#view-${v}')?.innerText.slice(0,700)})`,
    returnByValue: true,
  }, sessionId);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
  const path = `${outDir}/${v}.png`;
  writeFileSync(path, Buffer.from(shot.data, "base64"));
  console.log(path, "PROBE", probe.result.value);
}

ws.close();
chrome.kill("SIGTERM");
await sleep(300);
process.exit(0);
