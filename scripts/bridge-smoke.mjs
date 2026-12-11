// Smoke test: connect to the local OpenClaw Gateway over the documented v4
// protocol, then exercise the read RPCs the dashboard depends on.
// Never prints the token.
import { GatewayClient } from "../server/gateway-client.mjs";

const client = new GatewayClient();
client.addEventListener("state", (ev) => console.log("[state]", ev.detail.state, ev.detail?.detail ?? ""));

try {
  await client.connect();
  const hello = client.hello;
  console.log("[hello] protocol=", hello?.protocol, "version=", hello?.server?.version);
  console.log("[hello] scopes=", JSON.stringify(hello?.auth?.scopes ?? []));

  const health = await client.health();
  console.log("[health] ok=", health?.ok, "plugins=", health?.plugins?.loaded?.length);

  const agents = await client.agentsList();
  console.log("[agents]", agents?.agents?.map((a) => a.id).join(", "));

  const sessions = await client.sessionsList({ limit: 5 });
  console.log("[sessions] total=", sessions?.totalCount ?? sessions?.sessions?.length);

  const audit = await client.auditActivity({ limit: 3 });
  console.log("[audit] events=", audit?.events?.length, "first=", audit?.events?.[0]?.kind);

  client.close();
  process.exit(0);
} catch (err) {
  console.error("[fail]", err.message);
  if (err.details) console.error("[details]", JSON.stringify(err.details).slice(0, 800));
  client.close();
  process.exit(1);
}
