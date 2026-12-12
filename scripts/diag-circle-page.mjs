// Diagnostic: load /circle.html, capture console + page errors, and report
// whether the LiveKit module imported and whether the join handler is bound.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const token = process.argv[2];
const origin = process.argv[3] ?? "http://127.0.0.1:4180";
const profile = mkdtempSync(join(tmpdir(), "cyberai-diag-"));
const port = 10800 + Math.floor(Math.random() * 200);

const chrome = spawn("chromium", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
  "--no-first-run", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  "--autoplay-policy=no-user-gesture-required",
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
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error("no devtools\n" + stderr.slice(-600));
}

const ws = new WebSocket(await wsUrlFor());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
const events = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  } else if (m.method === "Runtime.consoleAPICalled") {
    events.push("console." + m.params.type + ": " +
      m.params.args.map((a) => a.value ?? a.description ?? a.type).join(" "));
  } else if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    events.push("EXCEPTION: " + (d.exception?.description ?? d.text));
  } else if (m.method === "Log.entryAdded") {
    events.push("log." + m.params.entry.level + ": " + m.params.entry.text +
      (m.params.entry.url ? ` @ ${m.params.entry.url}` : ""));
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
await send("Log.enable", {}, sessionId);

async function evaluate(expression) {
  const r = await send("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (r?.exceptionDetails) return "EVAL_ERR: " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r?.result?.value;
}

await send("Page.navigate", { url: `${origin}/circle.html` }, sessionId);
await sleep(2500);
await evaluate(`localStorage.setItem("guardianToken", ${JSON.stringify(token)})`);
await send("Page.reload", {}, sessionId);
await sleep(3000);

console.log("--- module state ---");
console.log("has __circle:", await evaluate(`typeof window.__circle`));
console.log("script tag:", await evaluate(`document.querySelector('script[src="/circle.js"]')?.outerHTML`));
console.log("joinBtn exists:", await evaluate(`!!document.querySelector("#joinBtn")`));
console.log("gate hidden:", await evaluate(`document.querySelector("#tokenGate")?.classList.contains("hidden")`));
console.log("token stored len:", await evaluate(`(localStorage.getItem("guardianToken")||"").length`));

console.log("--- clicking join ---");
await evaluate(`document.querySelector("#joinBtn").click()`);
await sleep(8000);
console.log("status:", await evaluate(`document.querySelector("#roomStatus")?.textContent`));
console.log("error:", await evaluate(`document.querySelector("#stageError")?.textContent`));
console.log("joined:", await evaluate(`window.__circle?.joined`));

console.log("--- console/events ---");
for (const e of events.slice(0, 40)) console.log(e);
cleanup();
process.exit(0);
