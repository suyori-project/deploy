import { parity } from "./discovery.mjs";
// Test-only unary Connect protobuf subset from suyori.plugin.v1.{PluginService,SourcePluginService}.
// The messages used here contain only varints and length-delimited fields.
import { Buffer } from "node:buffer";

function integer(n) {
  const bytes = [];
  while (n >= 128) {
    bytes.push((n & 127) | 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}

function field(id, value) {
  if (typeof value === "number") return Buffer.concat([integer(id * 8), integer(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([integer(id * 8 + 2), integer(bytes.length), bytes]);
}

const message = (...fields) => Buffer.concat(fields.map(([id, value]) => field(id, value)));

function fields(bytes) {
  let off = 0;
  const values = new Map();
  function read() {
    let n = 0;
    for (let shift = 0; shift <= 63 && off < bytes.length; shift += 7) {
      const b = bytes[off++];
      n += (b & 127) * 2 ** shift;
      if (!(b & 128)) return n;
    }
    throw Error("invalid varint");
  }
  while (off < bytes.length) {
    const tag = read(),
      id = Math.floor(tag / 8);
    if (!id || ![0, 2].includes(tag % 8)) throw Error("invalid tag");
    let value = read();
    if (tag % 8 === 2) {
      const end = off + value;
      if (end > bytes.length) throw Error("invalid length");
      value = bytes.subarray(off, end);
      off = end;
    }
    if (!values.has(id)) values.set(id, []);
    values.get(id).push(value);
  }
  return (id) => values.get(id) || [];
}

function candidate(bytes) {
  const f = fields(bytes);
  return {
    id: f(1)[0]?.toString(),
    title: f(2)[0]?.toString(),
    protocol: f(3)[0],
    infoHash: f(7)[0]?.toString(),
    uri: f(8)[0]?.toString(),
    indexers: f(21).map((id) => id.toString()).sort(),
    identity: f(22)[0]?.toString(),
  };
}

export function decode(method, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 2 ** 20) throw Error("binary request required");
  const f = fields(bytes);
  switch (method) {
    case "CheckAvailability":
      return { candidates: f(1).map(candidate) };
    case "PrewarmCandidate":
    case "ResolveStream": {
      const episode = fields(f(2)[0] ?? Buffer.alloc(0));
      return {
        candidate: candidate(f(1)[0]),
        episode: episode(1)[0]?.toString(),
        episodeNumber: episode(5)[0],
        allowUncached: f(3)[0] === 1,
        payload: f(method === "ResolveStream" ? 5 : 4)[0],
        operation: f(6)[0]?.toString(),
        pending: f(7)[0]?.toString(),
      };
    }
    case "ReleaseSourceSession":
      return { sessionId: f(1)[0]?.toString() };
    default:
      return {};
  }
}

export function response(method, value) {
  switch (method) {
    case "GetManifest":
      // Source category, anime/show/movie domains.
      return field(
        1,
        message(
          [1, "test_source"],
          [2, "Test source"],
          [3, "0.1.0"],
          [4, "v1"],
          [5, "Apache-2.0"],
          [6, [9]],
          [7, [1, 2, 3]],
          [9, 1],
        ),
      );
    case "ValidateConfig":
      return field(1, 1);
    case "HealthCheck":
      return message([1, value ? 1 : 3], [3, field(1, Math.floor(Date.now() / 1000))]);
    case "GetSourceCapabilities":
      // Network protocols, instant checks and range reads. Only the recovery suite supports reservations.
      if (!parity) return field(1, message([1, [1, 2]], [2, 1], [4, 1]));
      return field(1, message([1, [1, 2]], [2, 1], [4, 1], [5, 1], [6, 1], [7, 1]));
    case "CheckAvailability":
      return Buffer.concat(
        value.map(({ id, state, name }) =>
          field(1, name ? message([1, id], [2, state], [3, name]) : message([1, id], [2, state])),
        ),
      );
    case "PrewarmCandidate":
      return field(1, 1);
    case "ResolveStream": {
      if (value.pending) {
        // Give the client enough time to replay the queued response before polling.
        const progress = value.caching ? message([1, 2], [2, 47], [3, 1]) : message([1, 1], [3, 3]);
        return message([2, progress], [3, value.pending], [4, field(1, value.expires)]);
      }
      const stream = field(
        1,
        message(
          [1, value.sessionId],
          [2, 2],
          [3, value.url],
          [5, value.hevc || value.mkv ? "mkv" : value.webm ? "webm" : "mp4"],
          [6, value.hevc ? "hevc" : value.mkv || value.webm ? "av1" : "h264"],
          [7, value.hevc ? "eac3" : value.mkv || value.webm ? "opus" : "aac"],
          [8, value.hevc || value.mkv ? 0 : 1],
          [9, value.width],
          [10, value.height],
          [11, value.size],
          [12, 1],
        ),
      );
      return value.cached ? Buffer.concat([stream, field(2, message([1, 3], [2, 100]))]) : stream;
    }
    case "ReleaseSourceSession":
    case "GetRateLimitStatus":
      return Buffer.alloc(0);
    default:
      throw Error("unknown method");
  }
}
