// The audio set-up messages (WebRTC) between the two devices of an answered call.
//
//   app -> server  call:join   { callId }        ack { ok, call } | { ok: false, reason }
//   app -> server  call:signal { callId, data }  passed to the other device only
//   server -> app  call:ready  { callId }        both devices are here: the caller (re)sends its offer
//   server -> app  call:signal { callId, data }
//
// Joining is checked once against the database: the person, the exact device that started or
// answered the call, and that the call is going on. From then on membership of the call's
// room is the permission, and ending the call empties the room on every server at once.
// A device joins again after each reconnection, which is what lets a dropped call recover.
const callState = require("./callStateService");

const KINDS = ["offer", "answer", "ice", "status"];
const MAX_CHARS = 64 * 1024;
const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 300;
const room = (callId) => `call:${callId}`;
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const io = () => require("./socketService").getIO();

function register(server, socket, userId) {
  let count = 0;
  let since = 0;

  socket.on("call:join", async (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    try {
      const callId = String((payload && payload.callId) || "");
      const sessionId = socket.data.sessionId || null;
      const call = userId && OBJECT_ID.test(callId) ? await callState.getCallForParticipant({ callId, userId }) : null;
      if (!call) return reply({ ok: false, reason: "not_found" });
      const view = await require("./callLifecycleService").describeFor(call, userId, sessionId);
      if (call.status !== "accepted") return reply({ ok: call.status === "ringing" && view.mine, reason: call.status, call: view });
      if (!view.mine) return reply({ ok: false, reason: "other_device", call: view });
      // The connection this device had before must not get anything any more
      const inside = await server.in(room(callId)).fetchSockets();
      for (const s of inside) if (s.id !== socket.id && String(s.data.userId) === String(userId)) s.leave(room(callId));
      for (const r of socket.rooms) if (r.startsWith("call:") && r !== room(callId)) socket.leave(r);
      await socket.join(room(callId));
      reply({ ok: true, call: view });
      if (inside.some((s) => String(s.data.userId) !== String(userId))) server.to(room(callId)).emit("call:ready", { callId });
    } catch (err) {
      console.error("[call] join failed:", err.message);
      reply({ ok: false, reason: "error" });
    }
  });

  socket.on("call:signal", (payload) => {
    const callId = String((payload && payload.callId) || "");
    const data = payload && payload.data;
    if (!socket.rooms.has(room(callId)) || !data || !KINDS.includes(data.type)) return;
    const now = Date.now();
    if (now - since > WINDOW_MS) { since = now; count = 0; }
    count += 1;
    if (count > MAX_PER_WINDOW || JSON.stringify(data).length > MAX_CHARS) return;
    socket.to(room(callId)).emit("call:signal", { callId, data });
  });
}

/** The call is over: nothing passes between the two devices any more. */
function close(callId) {
  const server = io();
  if (server) server.in(room(callId)).socketsLeave(room(callId));
}

module.exports = { register, close };
