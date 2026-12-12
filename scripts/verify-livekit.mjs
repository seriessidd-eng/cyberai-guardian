// Verify a Guardian-minted LiveKit token actually joins the room.
import { Room, RoomEvent } from "livekit-client";

const token = process.argv[2];
const url = process.argv[3] ?? "ws://127.0.0.1:7880";

const room = new Room({ adaptiveStream: true, dynacast: true });

const done = (code) => {
  try { room.disconnect(); } catch {}
  process.exit(code);
};

const timer = setTimeout(() => {
  console.log("TIMEOUT: did not reach connected state");
  done(1);
}, 25000);

room.on(RoomEvent.Connected, () => {
  console.log("CONNECTED: state =", room.state);
  console.log("local participant =", room.localParticipant.identity);
  console.log("room name =", room.name);
  console.log("remote participants =", room.remoteParticipants.size);
  clearTimeout(timer);
  setTimeout(() => done(0), 1500);
});

room.on(RoomEvent.Disconnected, (reason) => {
  console.log("DISCONNECTED:", reason);
});

room.on(RoomEvent.MediaDevicesError, (e) => {
  console.log("MEDIA ERROR (expected headless):", e.message);
});

room.on(RoomEvent.ParticipantConnected, (p) => {
  console.log("participant joined:", p.identity);
});

try {
  await room.connect(url, token);
  console.log("connect() resolved, state =", room.state);
} catch (e) {
  console.log("CONNECT FAILED:", e.message);
  clearTimeout(timer);
  done(2);
}
