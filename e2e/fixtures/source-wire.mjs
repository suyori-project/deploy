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
    uri: f(8)[0]?.toString(),
  };
}

export function decode(method, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 2 ** 20) throw Error("binary request required");
  const f = fields(bytes);
  switch (method) {
    case "CheckAvailability":
      return { candidates: f(1).map(candidate) };
    case "ResolveStream":
      return { candidate: candidate(f(1)[0]), payload: f(5)[0] };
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
      // BitTorrent and NZB, instant cache checks and byte ranges.
      return field(1, message([1, [1, 2]], [2, 1], [4, 1]));
    case "CheckAvailability":
      return Buffer.concat(value.map((id) => field(1, message([1, id], [2, 1]))));
    case "ResolveStream":
      return field(
        1,
        message(
          [1, value.sessionId],
          [2, 2],
          [3, value.url],
          [5, "mp4"],
          [6, "h264"],
          [7, "aac"],
          [8, 1],
          [9, value.width],
          [10, value.height],
          [11, value.size],
          [12, 1],
        ),
      );
    case "ReleaseSourceSession":
    case "GetRateLimitStatus":
      return Buffer.alloc(0);
    default:
      throw Error("unknown method");
  }
}
