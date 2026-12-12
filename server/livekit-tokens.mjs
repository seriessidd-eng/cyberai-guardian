// LiveKit access-token minting for the Circle Room.
//
// Uses the LiveKit JWT scheme (HS256, `VideoGrant` claim) so no SDK is needed
// on the server side. Keys come from .run/livekit/{api.key,api.secret}, which
// the run-livekit.sh script generates locally; they are never committed and
// never returned to a client — clients only ever receive a short-lived,
// room-scoped access token.

import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LK_DIR = path.join(__dirname, "..", ".run", "livekit");

function b64url(input) {
  return Buffer.from(input).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class LiveKitTokens {
  constructor(apiKey, apiSecret) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
  }

  /** Load keys from the local dev key directory. Returns null when unset. */
  static async load() {
    try {
      const [key, secret] = await Promise.all([
        readFile(path.join(LK_DIR, "api.key"), "utf8"),
        readFile(path.join(LK_DIR, "api.secret"), "utf8"),
      ]);
      const k = key.trim();
      const s = secret.trim();
      if (!k || !s) return null;
      return new LiveKitTokens(k, s);
    } catch {
      return null;
    }
  }

  /**
   * Mint a room-scoped access token.
   * @param {string} room  room name
   * @param {string} identity participant identity
   * @param {object} opts  { canPublish, canSubscribe, ttlSeconds, metadata }
   */
  mint(room, identity, opts = {}) {
    const now = Math.floor(Date.now() / 1000);
    const ttl = opts.ttlSeconds ?? 3600;
    const grant = {
      room,
      roomJoin: true,
      canPublish: opts.canPublish ?? true,
      canSubscribe: opts.canSubscribe ?? true,
      canPublishData: true,
      hidden: false,
      recorder: false,
    };
    const payload = {
      exp: now + ttl,
      iss: this.apiKey,
      sub: identity,
      nbf: now,
      iat: now,
      jti: `${identity}-${now}`,
      name: identity,
      identity,
      // LiveKit server accepts the video grant either at the top level or
      // under `grants`; emit both so old and new clients/servers agree.
      video: grant,
      grants: { video: grant },
      metadata: opts.metadata ?? "",
    };
    const header = { alg: "HS256", typ: "JWT" };
    const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = createHmac("sha256", this.apiSecret).update(body).digest("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${body}.${sig}`;
  }

  /**
   * Mint an admin token for the LiveKit server's own management API
   * (ListParticipants and friends). Never handed to a client.
   */
  mintAdmin(opts = {}) {
    const now = Math.floor(Date.now() / 1000);
    const ttl = opts.ttlSeconds ?? 300;
    const grant = {
      room: opts.room ?? "",
      roomList: true,
      roomAdmin: true,
      roomRecord: true,
    };
    const payload = {
      exp: now + ttl,
      iss: this.apiKey,
      sub: opts.identity ?? "guardian-server",
      nbf: now,
      iat: now,
      jti: `admin-${now}`,
      name: opts.identity ?? "guardian-server",
      identity: opts.identity ?? "guardian-server",
      video: grant,
      grants: { video: grant },
    };
    const header = { alg: "HS256", typ: "JWT" };
    const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = createHmac("sha256", this.apiSecret).update(body).digest("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${body}.${sig}`;
  }
}
