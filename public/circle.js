// Circle Room — real LiveKit multi-party client.
//
// Flow:
//   1. Ask the Guardian server for room info (/api/circle/room) and a
//      short-lived, room-scoped token (/api/circle/token).
//   2. Connect to the LiveKit room with the vendored livekit-client ESM.
//   3. Publish local camera/mic, subscribe to remote participants, publish
//      screen-share tracks, and relay room text over LiveKit data channels.
//
// The Guardian access token is read from localStorage (set by the dashboard
// token gate). It is never embedded in this bundle.

import {
  Room,
  RoomEvent,
  Track,
  LocalVideoTrack,
  RemoteVideoTrack,
  RemoteAudioTrack,
  RemoteTrack,
  RemoteTrackPublication,
} from "/vendor/livekit-client.esm.mjs";

const $ = (s) => document.querySelector(s);
const stageEmpty = $("#stageEmpty");
const tileGrid = $("#tileGrid");
const roomStatus = $("#roomStatus");
const stageError = $("#stageError");
const roomNameChip = $("#roomNameChip");

let room = null;
let joined = false;
let localStream = null;
let screenTrack = null;
const remoteTiles = new Map();

// ---------------------------------------------------------------- helpers
function guardianToken() {
  return localStorage.getItem("guardianToken") ?? "";
}

async function apiFetch(path, options = {}) {
  const opts = { ...options };
  opts.headers = { ...(options.headers ?? {}) };
  const token = guardianToken();
  if (token) opts.headers["X-Guardian-Token"] = token;
  if (opts.body && typeof opts.body === "string" && !opts.headers["content-type"]) {
    opts.headers["content-type"] = "application/json";
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`bad response from ${path}`);
  }
  if (res.status === 401) throw new Error("unauthorized — Guardian token required");
  if (!res.ok || data.ok === false) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function setStatus(kind, text) {
  roomStatus.textContent = text;
  roomStatus.dataset.kind = kind;
}

function identityName() {
  const stored = localStorage.getItem("circleIdentity");
  if (stored) return stored;
  const name = `human-${Math.random().toString(36).slice(2, 8)}`;
  localStorage.setItem("circleIdentity", name);
  return name;
}

// ------------------------------------------------------------ token gate
function showTokenGate() {
  const gate = $("#tokenGate");
  if (!gate) return;
  gate.classList.remove("hidden");
  const input = $("#tokenInput");
  if (input && !input.value) input.value = guardianToken();
  input?.focus();
}

function wireTokenGate() {
  $("#tokenSubmit")?.addEventListener("click", async () => {
    const value = $("#tokenInput")?.value ?? "";
    if (value) localStorage.setItem("guardianToken", value);
    else localStorage.removeItem("guardianToken");
    $("#tokenGate")?.classList.add("hidden");
    await join();
  });
  $("#tokenInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("#tokenSubmit")?.click();
  });
  if (!guardianToken()) showTokenGate();
}

wireTokenGate();

// Auto-join support for the native Android app, which hosts this page in a
// WebView. The app injects the Guardian token into localStorage and reloads,
// so the page can join on its own without the operator tapping Join.
if (new URLSearchParams(location.search).get("autojoin") === "1" && guardianToken()) {
  join();
}

function makeTile(id, label, isLocal) {
  const tile = document.createElement("div");
  tile.className = "circle-tile";
  tile.dataset.id = id;
  const media = document.createElement("div");
  media.className = "circle-media";
  const name = document.createElement("div");
  name.className = "circle-name";
  name.textContent = label;
  const badge = document.createElement("div");
  badge.className = "circle-badge";
  badge.textContent = isLocal ? "you" : "peer";
  tile.append(media, name, badge);
  tileGrid.appendChild(tile);
  return { tile, media };
}

function attachVideo(el, track) {
  el.innerHTML = "";
  // LiveKit v2: track.attach() returns the media element. Passing a container
  // returns that container instead, so always call it with no arguments.
  let video = null;
  try {
    video = track.attach ? track.attach() : null;
  } catch {
    video = null;
  }
  if (!video || video.tagName !== "VIDEO") {
    const fallback = document.createElement("video");
    fallback.autoplay = true;
    fallback.playsInline = true;
    fallback.muted = true;
    if (video && video.srcObject) fallback.srcObject = video.srcObject;
    video = fallback;
  }
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.style.width = "100%";
  video.style.height = "100%";
  video.style.objectFit = "cover";
  el.appendChild(video);
  video.play?.().catch(() => {});
  return video;
}

function attachAudio(el, track) {
  const audio = track.attach ? track.attach() : null;
  if (audio) {
    audio.autoplay = true;
    audio.style.display = "none";
    el.appendChild(audio);
  }
}

// ------------------------------------------------------------------- join
async function join() {
  if (joined) return;
  stageError.textContent = "";
  $("#joinBtn").disabled = true;
  setStatus("busy", "requesting room credentials…");

  try {
    const info = await apiFetch("/api/circle/room");
    if (!info.configured) throw new Error("Circle Room media server is not configured");
    roomNameChip.textContent = `room ${info.room}`;

    const identity = identityName();
    const minted = await apiFetch("/api/circle/token", {
      method: "POST",
      body: JSON.stringify({ identity }),
    });
    if (!minted.token) throw new Error("token endpoint returned no token");

    setStatus("busy", "connecting to LiveKit…");
    room = new Room({
      adaptiveStream: true,
      dynacast: true,
    });

    room.on(RoomEvent.Connected, () => {
      setStatus("ok", `connected as ${room.localParticipant.identity}`);
    });
    room.on(RoomEvent.Disconnected, (reason) => {
      setStatus("bad", `disconnected${reason ? ` (${reason})` : ""}`);
      joined = false;
      setControls(false);
    });
    room.on(RoomEvent.ParticipantConnected, (p) => {
      setStatus("ok", `connected · ${p.identity} joined`);
      log(`➕ ${p.identity} joined`);
    });
    room.on(RoomEvent.ParticipantDisconnected, (p) => {
      setStatus("ok", `connected · ${p.identity} left`);
      log(`➖ ${p.identity} left`);
      removeTile(p.identity);
    });
    room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      // The third argument is the RemoteParticipant. Prefer its identity so
      // the tile key matches ParticipantDisconnected and gets removed cleanly.
      const id = participant?.identity ?? pub?.participantIdentity ?? pub?.identity ?? "peer";
      const kind = track.kind;
      if (!remoteTiles.has(id)) {
        const t = makeTile(id, id, false);
        remoteTiles.set(id, t);
      }
      const t = remoteTiles.get(id);
      if (kind === Track.Kind.Video) {
        attachVideo(t.media, track);
        log(`🎥 ${id} camera`);
      } else if (kind === Track.Kind.Audio) {
        attachAudio(document.body, track);
        log(`🎙 ${id} mic`);
      }
    });
    room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
      const id = participant?.identity ?? pub?.participantIdentity ?? track?.identity ?? "peer";
      const t = remoteTiles.get(id);
      if (t && track.kind === Track.Kind.Video) t.media.innerHTML = "";
    });
    room.on(RoomEvent.DataReceived, (payload, participant) => {
      let text = "";
      try {
        text = new TextDecoder().decode(payload);
      } catch {
        return;
      }
      log(`💬 ${participant?.identity ?? "peer"}: ${text}`);
    });
    room.on(RoomEvent.MediaDevicesError, (e) => {
      stageError.textContent = `media error: ${e.message}`;
    });
    room.on(RoomEvent.ConnectionStateChanged, (s) => {
      if (s === "connected") setStatus("ok", `connected as ${room.localParticipant.identity}`);
    });

    await room.connect(info.wsUrl, minted.token, { autoSubscribe: true });
    joined = true;

    // Publish local media. Degrade gracefully: full A/V -> audio only ->
    // video only -> receive-only, so a device without a camera can still join
    // and see the room instead of dropping out.
    const attempts = [
      { label: "camera + mic", constraints: { video: { width: 640, height: 360, frameRate: 24 }, audio: true } },
      { label: "mic only", constraints: { audio: true } },
      { label: "camera only", constraints: { video: { width: 640, height: 360, frameRate: 24 } } },
    ];
    let published = 0;
    let lastErr = null;
    for (const attempt of attempts) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        lastErr = new Error("mediaDevices unavailable (insecure origin?)");
        lastErr.name = "NotSupportedError";
        break;
      }
      try {
        localStream = await navigator.mediaDevices.getUserMedia(attempt.constraints);
        const local = makeTile(room.localParticipant.identity, `${room.localParticipant.identity} (you)`, true);
        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) attachVideo(local.media, new LocalVideoTrack(videoTrack));
        for (const track of localStream.getTracks()) {
          await room.localParticipant.publishTrack(track);
          published++;
        }
        log(`🎥 you published ${attempt.label}`);
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`CIRCLE_MEDIA_WARN: ${attempt.label} failed: ${err && err.name ? `${err.name}: ${err.message}` : err}`);
      }
    }
    if (published === 0) {
      const name = lastErr && lastErr.name ? lastErr.name : "Error";
      const msg = lastErr && lastErr.message ? lastErr.message : String(lastErr);
      console.error("CIRCLE_MEDIA_ERROR: " + `${name}: ${msg}`);
      stageError.textContent = `joined in receive-only mode — no local camera/mic (${name})`;
      setStatus("bad", `receive-only: ${name}`);
      showStageError();
      log(`⚠ media: ${name} ${msg}`);
    }

    stageEmpty.classList.add("hidden");
    setControls(true);
    $("#joinBtn").disabled = false;
  } catch (err) {
    if (String(err.message).includes("unauthorized")) {
      showTokenGate();
      setStatus("bad", "token required");
    } else {
      stageError.textContent = err.message;
      setStatus("bad", `failed: ${err.message}`);
    }
    $("#joinBtn").disabled = false;
  }
}

// Keep the error line visible even after the empty state is hidden.
function showStageError() {
  const err = $("#stageError");
  if (!err) return;
  err.classList.remove("hidden");
  err.style.position = "relative";
  err.style.minHeight = "auto";
  const empty = $("#stageEmpty");
  if (empty) empty.classList.add("hidden");
}

function removeTile(id) {
  const t = remoteTiles.get(id);
  if (t) {
    t.tile.remove();
    remoteTiles.delete(id);
  }
}

function setControls(enabled) {
  for (const id of ["#micBtn", "#camBtn", "#screenBtn", "#leaveBtn2"]) {
    const el = $(id);
    if (el) el.disabled = !enabled;
  }
}

// -------------------------------------------------------------- controls
$("#joinBtn")?.addEventListener("click", join);

async function toggle(kind) {
  if (!room || !joined) return;
  if (kind === "mic") {
    const enabled = !room.localParticipant.isMicrophoneEnabled;
    await room.localParticipant.setMicrophoneEnabled(enabled);
    $("#micBtn").classList.toggle("off", !enabled);
    log(enabled ? "🎙 mic on" : "🎙 mic muted");
  } else if (kind === "cam") {
    const enabled = !room.localParticipant.isCameraEnabled;
    await room.localParticipant.setCameraEnabled(enabled);
    $("#camBtn").classList.toggle("off", !enabled);
    log(enabled ? "📷 camera on" : "📷 camera off");
  } else if (kind === "screen") {
    if (screenTrack) {
      await room.localParticipant.unpublishTrack(screenTrack);
      screenTrack.stop?.();
      screenTrack = null;
      $("#screenBtn").classList.remove("active");
      log("🖥 screen share stopped");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      screenTrack = stream.getVideoTracks()[0];
      await room.localParticipant.publishTrack(screenTrack, { source: Track.Source.ScreenShare });
      screenTrack.addEventListener("ended", () => {
        screenTrack = null;
        $("#screenBtn")?.classList.remove("active");
      });
      $("#screenBtn").classList.add("active");
      log("🖥 screen share started");
    } catch (err) {
      stageError.textContent = `screen share: ${err.message}`;
    }
  }
}

$("#micBtn")?.addEventListener("click", () => toggle("mic"));
$("#camBtn")?.addEventListener("click", () => toggle("cam"));
$("#screenBtn")?.addEventListener("click", () => toggle("screen"));

async function leave() {
  try {
    await room?.disconnect();
  } catch {
    /* already gone */
  }
  joined = false;
  setControls(false);
  stageEmpty.classList.remove("hidden");
  tileGrid.innerHTML = "";
  remoteTiles.clear();
  setStatus("idle", "left the room");
}
$("#leaveBtn")?.addEventListener("click", leave);
$("#leaveBtn2")?.addEventListener("click", leave);

// ------------------------------------------------------------------- chat
$("#chatBtn")?.addEventListener("click", () => {
  $("#chatPanel").classList.toggle("hidden");
});
$("#chatInput")?.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter") return;
  const text = e.target.value.trim();
  if (!text || !room || !joined) return;
  e.target.value = "";
  await room.localParticipant.publishData(
    new TextEncoder().encode(text),
    { reliable: true },
  );
  log(`💬 you: ${text}`);
});

function log(text) {
  const el = $("#chatLog");
  if (!el) return;
  const row = document.createElement("div");
  row.className = "circle-chat-row";
  row.textContent = text;
  el.appendChild(row);
  while (el.children.length > 200) el.firstChild.remove();
}

// Expose a tiny hook so the CDP verification script can observe state.
window.__circle = {
  get joined() {
    return joined;
  },
  get participants() {
    return room ? [...room.remoteParticipants.keys()] : [];
  },
  get tracks() {
    if (!room) return 0;
    let n = 0;
    for (const p of room.remoteParticipants.values()) n += p.trackPublications.size;
    return n;
  },
  get status() {
    return roomStatus.textContent;
  },
};
