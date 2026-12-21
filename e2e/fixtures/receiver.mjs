// Test-only HTTPS receiver. Persist only event fingerprints, counts and status codes.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const messages = {
  new_episode_aired: ["New episode aired", "A new episode is available."],
  "sync.conflict": ["Library sync conflict", "A library change needs review."],
  "playback.failed": [
    "Playback unavailable",
    "A playback request could not be fulfilled.",
  ],
  "plugin.health_degraded": [
    "Plugin health degraded",
    "A configured plugin failed its health check.",
  ],
};

export function receiver(tls) {
  const key = readFileSync("/run/secrets/webhook_key", "utf8").trim();
  const events = new Map();
  let online = false;
  let invalid = 0;
  let connections = 0;
  const server = createServer(tls, async (req, res) => {
    const reply = (status) => {
      res.writeHead(status, {
        "Content-Length": "0",
        ...(status === 429 ? { "Retry-After": "1" } : {}),
      });
      res.end();
    };
    try {
      if (req.url !== "/events" || req.method !== "POST") throw new Error();
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) throw new Error();
        parts.push(chunk);
      }
      const data = Buffer.concat(parts);
      const supplied = Buffer.from(req.headers["x-suyori-signature-256"] || "");
      const expected = Buffer.from(
        "sha256=" + createHmac("sha256", key).update(data).digest("hex"),
      );
      if (
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      )
        throw new Error();
      const {
        schema_version,
        event_id,
        event_type,
        title,
        body,
        metadata,
        target_channel,
        sent_at,
        ...extra
      } = JSON.parse(data);
      const message = messages[event_type];
      const plugin = metadata.source_plugin_id;
      if (
        !message ||
        schema_version !== "suyori.webhook.v1" ||
        event_id !== req.headers["idempotency-key"] ||
        event_id !== req.headers["x-suyori-event-id"] ||
        event_type !== req.headers["x-suyori-event-type"] ||
        !/^[a-f0-9-]{36}$/.test(event_id) ||
        title !== message[0] ||
        body !== message[1] ||
        target_channel !== "default" ||
        !Number.isFinite(Date.parse(sent_at)) ||
        Object.keys(extra).length ||
        (event_type === "plugin.health_degraded"
          ? !/^[a-z_]+$/.test(plugin || "") ||
            Object.keys(metadata).length !== 1
          : Object.keys(metadata).length !== 0)
      )
        throw new Error();
      const id = createHash("sha256").update(event_id).digest("hex");
      const event = events.get(id) || {
        ...(event_type === "new_episode_aired"
          ? { fingerprint: id, receivedAt: Date.now() }
          : {}),
        type: event_type,
        plugin,
        attempts: 0,
        accepted: 0,
      };
      if (event.type !== event_type || event.plugin !== plugin)
        throw new Error();
      events.set(id, event);
      event.attempts++;
      if (!online && event_type === "sync.conflict") {
        const now = performance.now();
        if (event.attempts === 1) {
          event.limited = now;
          return reply(429);
        }
        if (event.attempts === 2 && now - event.limited < 950)
          throw new Error();
        return reply(503);
      }
      event.accepted++;
      return reply(202);
    } catch {
      invalid++;
      reply(400);
    }
  });
  server.on("connection", () => connections++);
  server.listen(4446, "0.0.0.0");
  return {
    server,
    recover() {
      online = true;
    },
    summary() {
      return {
        connections,
        online,
        invalid,
        events: Array.from(events.values()),
      };
    },
  };
}

export function airingReceiver() {
  const hook = receiver({
    key: readFileSync("/peer/key.pem"),
    cert: readFileSync("/peer/cert.pem"),
  });
  // Only the interop suite exercises conflict retries.
  hook.recover();
  return {
    close: () => hook.server.close(),
    report(res) {
      const { events, invalid } = hook.summary();
      const airings = events.filter((e) => e.type === "new_episode_aired");
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ airings, invalid }));
    },
  };
}
