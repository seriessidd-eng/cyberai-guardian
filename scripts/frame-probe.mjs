// Probe: capture raw gateway chat event frames during a chat.send run.
import { GatewayClient } from "../server/gateway-client.mjs";

const gw = new GatewayClient();
gw.addEventListener("event", (ev) => {
  const f = ev.detail;
  if (f?.event === "chat" || f?.event?.startsWith?.("chat.")) {
    console.log("FRAME", JSON.stringify(f).slice(0, 900));
  }
});
await gw.connect();
console.log("connected", gw.hello?.server?.version);
const ack = await gw.chatSend("agent:fast:dashboard:cyberai-guardian", "Reply with exactly: FRAME_PROBE_OK", {
  idempotencyKey: `probe-${Date.now()}`,
  timeoutMs: 120000,
});
console.log("ACK", JSON.stringify(ack));
await new Promise((r) => setTimeout(r, 25000));
gw.close();
process.exit(0);
