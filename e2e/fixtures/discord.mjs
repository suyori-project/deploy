// Test-only Discord desktop IPC peer. Keep no titles, profile IDs or activity payloads.
import { once } from "node:events";
import { chmodSync, chownSync, mkdirSync, rmdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const allowed = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));

const text = (value) =>
  typeof value === "string" &&
  value.trim() !== "" &&
  Buffer.byteLength(value) <= 128;

function activityKind(args) {
  if (
    !allowed(args, ["pid", "activity"]) ||
    !Number.isInteger(args.pid) ||
    args.pid < 1
  )
    return;
  if (!("activity" in args)) return "cleared";
  const activity = args.activity;
  if (
    !allowed(activity, ["type", "details", "state", "assets", "timestamps"]) ||
    activity.type !== 3 ||
    activity.details !== "The Tide Almanac" ||
    !text(activity.state)
  )
    return;
  const assets = activity.assets;
  if (
    !allowed(assets, [
      "large_image",
      "large_text",
      "small_image",
      "small_text",
    ]) ||
    !text(assets.large_image) ||
    assets.large_text !== "Watching Anime on Suyori"
  )
    return;
  if (
    assets.small_image === "paused" &&
    assets.small_text === "Paused" &&
    /^Paused — (S01E02|Episode 2)$/.test(activity.state) &&
    !("timestamps" in activity)
  )
    return "paused";
  const times = activity.timestamps;
  if (
    assets.small_image === "playing" &&
    assets.small_text === "Playing" &&
    /^(S01E02|Episode 2)$/.test(activity.state) &&
    allowed(times, ["start", "end"]) &&
    Number.isSafeInteger(times.start) &&
    Number.isSafeInteger(times.end) &&
    times.end - times.start === 16
  )
    return "watching";
}

function write(socket, opcode, message) {
  const payload = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(opcode, 0);
  header.writeUInt32LE(payload.length, 4);
  socket.write(Buffer.concat([header, payload]));
}

export async function createDiscordFixture({
  directory = "/run/discord",
  applicationId,
  userId,
  uid = 65532,
  gid = uid,
}) {
  if (
    ![applicationId, userId].every(
      (id) =>
        typeof id === "string" &&
        /^[1-9][0-9]{0,19}$/.test(id) &&
        BigInt(id) < 1n << 64n,
    )
  ) {
    throw new Error("Missing decimal test IDs for Discord IPC");
  }
  const path = join(directory, "ipc");
  mkdirSync(path, { mode: 0o700 });
  chownSync(path, uid, gid);
  const socketPath = join(path, "discord-ipc-0");
  let mode = "ready";
  const sockets = new Set();
  const active = new Set();
  const counts = {
    ready: 0,
    pings: 0,
    watching: 0,
    paused: 0,
    cleared: 0,
    closed: 0,
    disconnected: 0,
    rejected: 0,
    wrongAccount: 0,
    invalid: 0,
  };

  function disconnect(socket) {
    counts.disconnected++;
    write(socket, 2, { code: 4000, message: "Test disconnect" });
    socket.end();
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    let pending = Buffer.alloc(0);
    let greeted = false;
    let wrongAccount = false;

    function receive(opcode, body) {
      if (!greeted) {
        if (
          opcode !== 0 ||
          !allowed(body, ["v", "client_id"]) ||
          body.v !== 1 ||
          body.client_id !== applicationId
        )
          throw new Error();
        if (mode === "offline") {
          counts.rejected++;
          return disconnect(socket);
        }
        greeted = true;
        wrongAccount = mode === "wrong-account";
        if (wrongAccount) counts.wrongAccount++;
        else counts.ready++;
        const id = wrongAccount ? (userId === "1" ? "2" : "1") : userId;
        write(socket, 1, {
          cmd: "DISPATCH",
          evt: "READY",
          data: { v: 1, user: { id } },
        });
        return;
      }
      if (wrongAccount || !text(body?.nonce)) throw new Error();
      if (opcode === 3 && allowed(body, ["nonce"])) {
        counts.pings++;
        return write(socket, 4, body);
      }
      if (
        opcode !== 1 ||
        !allowed(body, ["cmd", "nonce", "args"]) ||
        body.cmd !== "SET_ACTIVITY"
      )
        throw new Error();
      const kind = activityKind(body.args);
      if (!kind) throw new Error();
      if (mode === "disconnect-next") {
        mode = "ready";
        return disconnect(socket);
      }
      counts[kind]++;
      if (kind === "cleared") active.delete(socket);
      else active.add(socket);
      write(socket, 1, {
        cmd: body.cmd,
        evt: null,
        nonce: body.nonce,
        data: {},
      });
    }

    socket.setTimeout(180_000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      active.delete(socket);
      counts.closed++;
    });
    socket.on("data", (chunk) => {
      if (socket.writableEnded) return;
      try {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 8 && !socket.writableEnded) {
          const opcode = pending.readUInt32LE(0);
          const size = pending.readUInt32LE(4);
          if (size > 4096) throw new Error();
          if (pending.length < 8 + size) break;
          const body = JSON.parse(pending.toString("utf8", 8, 8 + size));
          pending = Buffer.from(pending.subarray(8 + size));
          receive(opcode, body);
        }
      } catch {
        counts.invalid++;
        socket.destroy();
      }
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  chownSync(socketPath, uid, gid);
  chmodSync(socketPath, 0o600);

  return {
    summary() {
      return {
        ...counts,
        open: sockets.size,
        active: active.size,
        online: mode !== "offline",
      };
    },
    setMode(next) {
      if (
        !["ready", "wrong-account", "offline", "disconnect-next"].includes(next)
      ) {
        throw new Error("Unknown Discord peer mode");
      }
      mode = next;
      if (next === "offline" || next === "wrong-account") {
        for (const socket of sockets)
          if (!socket.writableEnded) disconnect(socket);
      }
    },
    async close() {
      if (!server.listening) return;
      const closed = once(server, "close");
      for (const socket of sockets) socket.destroy();
      server.close();
      await closed;
      rmdirSync(path);
    },
  };
}
