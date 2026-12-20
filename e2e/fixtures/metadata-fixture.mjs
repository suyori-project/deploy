// Synthetic TMDB and TVDB upstreams. Test controls only accept loopback requests.
import { randomBytes } from "node:crypto";
import { secretFile } from "./tracker-oauth.mjs";
import { data, tmdb, tvdb } from "./provider-routes.mjs";

const vendors = ["tmdb", "tvdb"];
const key = () => randomBytes(32).toString("base64url");
const positive = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;

function operation(path) {
  if (["configuration", "login", "languages"].includes(path)) return path;
  if (/\/(episodes|season)\//.test(path)) return "episodes";
  if (path.endsWith("/recommendations")) return "recommendations";
  if (path.startsWith("trending/") || path.endsWith("/popular")) return "catalog";
  if (/^(search\/remoteid|find)\//.test(path)) return "find";
  if (path.startsWith("search")) return "search";
  return /^(tv|movie|series|movies)\//.test(path) ? "detail" : "other";
}

async function readBody(req) {
  const size = req.headers["content-length"] ?? "0";
  if (req.headers["transfer-encoding"] || !/^[0-9]{1,5}$/.test(size) || Number(size) > 8192) {
    req.resume();
    throw new RangeError();
  }
  if (Number(size) === 0) return {};
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new TypeError();
  return body;
}

function send(res, origin, status, payload, retry) {
  const binary = Buffer.isBuffer(payload);
  const body = binary ? payload : Buffer.from(JSON.stringify(payload).replaceAll("@BASE@", origin));
  const headers = {
    "Content-Type": binary ? "image/png" : "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  };
  if (retry) headers["Retry-After"] = retry;
  res.writeHead(status, headers);
  res.end(body);
}

export class MetadataFixture {
  #keys;
  #bearer = key();
  #events = [];
  #counts = { tmdb: {}, tvdb: {} };
  #faults = new Map();
  #public;
  #controls;

  constructor({ publicBase = "", controls = false, secretDir }) {
    this.#keys = Object.fromEntries(vendors.map((name) => [name, secretFile(secretDir, name)]));
    this.#public = publicBase.replace(/\/+$/, "");
    if (this.#public && !/^https?:\/\/[a-zA-Z0-9._:-]+$/.test(this.#public))
      throw new TypeError("invalid origin");
    this.#controls = controls === true;
  }

  #fault(provider, status, count, retryAfter) {
    if (!vendors.includes(provider) || ![429, 503].includes(status) || !positive(retryAfter, 60)) {
      throw new RangeError("invalid provider fault");
    }
    this.#faults.set(provider, { status, count, retryAfter });
  }

  failNext(provider, status = 503, count = 1, retryAfter = 1) {
    if (!positive(count, 1000)) throw new RangeError("invalid fault count");
    this.#fault(provider, status, count, retryAfter);
  }

  outage(provider, status = 503, retryAfter = 1) {
    this.#fault(provider, status, null, retryAfter);
  }

  recover(provider) {
    if (!vendors.includes(provider)) throw new RangeError("invalid provider");
    this.#faults.delete(provider);
  }

  metrics() {
    return structuredClone({ providers: this.#counts, recent: this.#events });
  }

  #record(provider, path, q, status) {
    const op = operation(path);
    const event = { provider, operation: op, status };
    for (const key of ["page", "offset", "limit", "season"]) {
      if (/^[0-9]{1,6}$/.test(q[key] ?? "")) event[key] = Number(q[key]);
    }
    const lang = q.language || path.split("/").at(-1);
    if (["tr", "en", "eng", "tur", "tr-TR", "en-US", "ja", "jpn", "ja-JP"].includes(lang))
      event.language = lang;
    this.#events.push(event);
    if (this.#events.length > 64) this.#events.shift();
    const totals = this.#counts[provider];
    for (const key of ["requests", op, String(status)]) totals[key] = (totals[key] ?? 0) + 1;
  }

  #control(path, method, body) {
    if (path === "metrics" && method === "GET") return [200, this.metrics()];
    if (path !== "control" || method !== "POST") return [404, { error: "unknown control" }];
    const { provider, action, status, count, retry_after: delay } = body;
    if (action === "fail_next") this.failNext(provider, status, count, delay);
    else if (action === "outage") this.outage(provider, status, delay);
    else if (action === "recover") this.recover(provider);
    else throw new RangeError();
    return [200, { ok: true }];
  }

  #provider(req, provider, path, q, body) {
    const login = provider === "tvdb" && path === "login";
    const expected = provider === "tmdb" ? this.#keys.tmdb : this.#bearer;
    if (req.method !== (login ? "POST" : "GET")) return [405, { error: "unsupported method" }];
    const authorized = login
      ? Object.keys(body).length === 1 && body.apikey === this.#keys.tvdb
      : req.headers.authorization === "Bearer " + expected;
    if (!authorized) return [401, { status: "failure", message: "Unauthorized" }];
    const fault = this.#faults.get(provider);
    if (fault) {
      if (fault.count !== null && --fault.count === 0) this.#faults.delete(provider);
      const delay = fault.status === 429 ? fault.retryAfter : undefined;
      return [fault.status, { status: "failure", message: delay ? "Throttled" : "Unavailable" }, delay];
    }
    if (login) return [200, { status: "success", data: { token: this.#bearer } }];
    return provider === "tmdb" ? tmdb(path, q) : tvdb(path, q);
  }

  async #respond(req, res, root, path, params) {
    const host = req.headers.host ?? "";
    const origin = this.#public || (/^[a-zA-Z0-9._:-]+$/.test(host) ? "http://" + host : "");
    if (root === "art") {
      const art = /^(tmdb|tvdb)\/[0-9]+\/(poster|backdrop|still)\.png$/.exec(path);
      if (art && req.method === "GET") send(res, origin, 200, Buffer.from(data.art[art[1]], "base64"));
      else send(res, origin, 404, {});
      return;
    }
    const provider = root === "3" ? "tmdb" : "tvdb";
    let result,
      query = {};
    try {
      const payload = await readBody(req);
      if (params.size > 24) throw new RangeError();
      query = Object.fromEntries(params);
      result =
        root === "_metadata"
          ? this.#control(path, req.method, payload)
          : this.#provider(req, provider, path, query, payload);
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof TypeError || error instanceof SyntaxError))
        throw error;
      result = [400, { status: "failure", message: "Invalid request" }];
    }
    if (root !== "_metadata") this.#record(provider, path, query, result[0]);
    send(res, origin, ...result);
  }

  // This boolean is synchronous so a parent handler can fall through immediately.
  handle(req, res) {
    const raw = req.url ?? "";
    const route = /^\/(3|v4|_metadata|art)\/([^?]*)$/.exec(raw.split("?", 1)[0]);
    if (!route) return false;
    if (
      route[1] === "_metadata" &&
      (!this.#controls || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress))
    )
      return false;
    const params = new URLSearchParams(raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "");
    this.#respond(req, res, route[1], route[2], params).catch(() => {
      if (!res.headersSent && !res.destroyed) send(res, "", 500, { error: "provider failure" });
      else res.destroy();
    });
    return true;
  }
}
