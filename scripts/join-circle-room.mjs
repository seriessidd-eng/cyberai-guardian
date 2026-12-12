// Join the Circle Room from a real browser WebRTC stack and hold the
// connection for a while. Prints a machine-readable line on success so a
// second peer can run concurrently and the server can confirm both are
// present in the room.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const token = process.argv[2];
const wsUrl = process.argv[3] ?? "ws://127.0.0.1:7880";
const identity = process.argv[4] ?? "peer";
const holdMs = Number(process.argv[5] ?? 25000);
const publish = process.argv[6] === "publish";
const cdnUrl = process.argv[7] ?? "https://cdn.jsdelivr.net/npm/livekit-client@2/dist/livekit-client.esm.mjs";

const html = [
  '<!doctype html><html><head><meta charset="utf-8"><title>connecting</title></head>',
  '<body><pre id="out">starting</pre><script type="module">',
  "import { Room, RoomEvent } from '" + cdnUrl + "';",
  "const out = document.getElementById('out');",
  'const log = (s) => { out.textContent += "\\n" + s; };',
  'try {',
  '  const room = new Room();',
  "  const done = (code) => { document.title = 'RESULT:' + code + ':' + out.textContent.replace(/\\n/g,' | '); };",
  "  const t = setTimeout(() => { log('TIMEOUT'); done('timeout'); }, 40000);",
  '  room.on(RoomEvent.Connected, () => {',
  "    log('connected identity=' + room.localParticipant.identity);",
  "    log('room=' + room.name);",
  '    clearTimeout(t);',
  '  });',
  "  room.on(RoomEvent.ParticipantConnected, (p) => log('REMOTE_JOINED:' + p.identity));",
  "  room.on(RoomEvent.TrackSubscribed, (track, pub) => log('TRACK:' + track.kind + ':' + (pub.identity||'')));",
  "  room.on(RoomEvent.MediaDevicesError, (e) => log('mediaerr:' + e.message));",
  "  await room.connect('" + wsUrl + "', '" + token + "', { autoSubscribe: true });",
  "  log('connect() resolved');",
  publish ? [
    '  try {',
    '    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });',
    '    await room.localParticipant.publishTrack(stream.getVideoTracks()[0]);',
    '    await room.localParticipant.publishTrack(stream.getAudioTracks()[0]);',
    "    log('published camera+mic');",
    "  } catch (e) { log('publish failed: ' + e.message); }",
  ].join("\n") : "",
  '  setTimeout(() => {',
  '    const n = room.remoteParticipants.size;',
  "    log('final remotes=' + n);",
  '    for (const p of room.remoteParticipants.values()) {',
  "      log('remote:' + p.identity + ' tracks=' + p.trackPublications.size);",
  '    }',
  "    done('ok');",
  '  }, ' + holdMs + ');',
  '} catch (e) {',
  "  log('ERROR ' + (e && e.message ? e.message : String(e)));",
  "  document.title = 'RESULT:fail:' + out.textContent.replace(/\\n/g,' | ');",
  '}',
  '</script></body></html>',
].join("\n");

const profile = mkdtempSync(join(tmpdir(), "cyberai-lk3-"));
const port = 10200 + Math.floor(Math.random() * 200);
const htmlPath = join(profile, "lk.html");
writeFileSync(htmlPath, html);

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
  throw new Error("devtools never came up\n" + stderr.slice(-800));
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
await cdp.send("Page.navigate", { url: `file://${htmlPath}` }, sessionId);

let title = "";
for (let i = 0; i < 90; i++) {
  await sleep(1000);
  const r = await cdp.send("Runtime.evaluate", {
    expression: "document.title", returnByValue: true,
  }, sessionId);
  title = r?.result?.value ?? "";
  if (title.startsWith("RESULT:")) break;
}
console.log(title || "(no result)");
cleanup();
process.exit(title.startsWith("RESULT:ok") ? 0 : 1);
