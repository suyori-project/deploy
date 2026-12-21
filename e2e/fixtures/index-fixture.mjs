import { parity, releases, answer } from "./discovery.mjs";
// Test-only loopback gateway. Consume raw requests before other handlers or access logging.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const providers = ["prowlarr", "torznab", "newznab"];
const torrent = "application/x-bittorrent",
  nzb = "application/x-nzb",
  magnet = "text/uri-list";
const quality = ["1080p.WEB-DL.DDP5.1.H.264-EXAMPLE", "2160p.BluRay.REMUX.HDR10.HEVC.TrueHD.7.1-EXAMPLE"];
const categories = { show: 5040, movie: 2000, anime: 5070 };
const caps = `<?xml version="1.0" encoding="UTF-8"?>
<caps><server title="Prowlarr"/><limits default="50" max="100"/>
<searching><search available="yes" supportedParams="q"/>
<tv-search available="yes" supportedParams="q,season,ep,imdbid,tvdbid,tmdbid"/>
<movie-search available="yes" supportedParams="q,imdbid,tmdbid"/>
<music-search available="no" supportedParams="q"/><audio-search available="no" supportedParams="q"/>
<book-search available="no" supportedParams="q"/></searching>
<categories><category id="2000" name="Movies"/><category id="5000" name="TV">
<subcat id="5040" name="TV/HD"/><subcat id="5070" name="TV/Anime"/></category>
<category id="102000" name="Movies"/><category id="105000" name="TV"/>
<category id="105040" name="TV/TV/HD"/></categories><tags/></caps>`;

function requireValue(ok) {
  if (!ok) throw new Error("invalid fixture input");
}
const xml = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const id = (value) => String(value).replace(/^tt/i, "");
const digits = (value) => String(value).padStart(2, "0");
const words = (value) =>
  value
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.join(" ") || "";

function parseSearch(provider, q) {
  const rest = provider === "prowlarr";
  const mode = q.get(rest ? "type" : "t");
  const params = new URLSearchParams(rest ? "" : q);
  let title = q.get(rest ? "query" : "q") || "";
  if (rest) {
    title = title.replace(/\{(ImdbId|TvdbId|TmdbId|Season|Episode):([^{} ]+)\}/gi, (_, field, value) => {
      params.append(field.toLowerCase() === "episode" ? "ep" : field.toLowerCase(), value);
      return "";
    });
  } else {
    title = title.replace(/\s+(?:S(\d+))?(?:E(\d+))?$/i, (_, season, episode) => {
      if (season) params.append("season", season);
      if (episode) params.append("ep", episode);
      return "";
    });
  }
  title = title.trim();
  const ids = [...params].filter(([key]) => key.endsWith("id")).map(([key, v]) => [key.slice(0, -2), id(v)]);
  requireValue(["movie", "tvsearch", "search"].includes(mode) && Boolean(ids.length) !== Boolean(title));
  requireValue(!/[{}]/.test(title) && [...params.keys()].every((k) => params.getAll(k).length === 1));
  const season = params.has("season") ? Number(params.get("season")) : null;
  const episode = params.has("ep") ? Number(params.get("ep")) : null;
  const active = q.getAll("indexerIds").map(Number);
  const indices = rest
    ? [1, 2].filter((n) => !active.length || active.includes(n))
    : [provider === "torznab" ? 1 : 2];
  const cats = (q.get("cat") || "").split(",").filter(Boolean).map(Number);
  const offset = Number(q.get("offset") ?? 0),
    limit = Number(q.get("limit") ?? 50);
  requireValue(Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit > 0);
  const matches = (item) =>
    (mode === "search" || (mode === "movie") === (item.domain === "movie")) &&
    (season === null || item.season === season) &&
    (episode === null || item.episode === episode) &&
    (title ? words(title) === words(item.title) : ids.every(([k, v]) => id(item.ids[k]) === v)) &&
    (!cats.length ||
      cats.some((c) =>
        [item.category, item.category + 100000, Math.floor(item.category / 1000) * 1000].includes(c),
      ));
  return { title, indices, matches, offset, limit, pack: season !== null && episode === null };
}

function release(media, provider, index, high, rogue, pack) {
  const prefix = rogue ? "Unrelated.Sample" : media.title.trim().replace(/\s+/g, ".");
  const season = media.season == null ? "" : "S" + digits(media.season);
  const episode = media.episode == null || pack ? "" : "E" + digits(media.episode);
  // The browser opens this episode without a worker. The WEB-DL labels match
  // the generated AVC file and its mono AAC track.
  const label =
    !high && media.domain === "anime"
      ? "240p.WEB-DL.AAC.1.0.H.264-EXAMPLE"
      : quality[Number(high)];
  const title = [prefix, season + episode, label].filter(Boolean).join(".");
  const source = [provider, media.domain, index, title].join("/");
  const guid = createHash("sha256").update(source).digest("hex").slice(0, 32);
  const row = {
    provider,
    guid,
    title,
    index,
    category: media.category,
    size: (high ? 8 : 1) * 1024 ** 3,
    high,
    rogue,
  };
  if (index === 2) {
    const data =
      '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">' +
      `<file poster="test" date="1764774060" subject="fixture-${guid}">` +
      "<groups><group>example.invalid</group></groups><segments>" +
      `<segment bytes="1" number="1">${guid}@example.invalid</segment></segments></file></nzb>`;
    return { ...row, contentType: nzb, payload: Buffer.from(data) };
  }
  // Valid single-byte metainfo with no trackers or peers.
  const info = Buffer.concat([
    Buffer.from(`d6:lengthi1e4:name32:${guid}12:piece lengthi16384e6:pieces20:`),
    createHash("sha1").update("x").digest(),
    Buffer.from("e"),
  ]);
  const hash = createHash("sha1").update(info).digest("hex");
  const payload = high
    ? Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")])
    : Buffer.from(`magnet:?xt=urn:btih:${hash}\r\n`);
  return { ...row, hash, contentType: high ? torrent : magnet, payload };
}

function rest(row, uri) {
  const indexer = row.index === 1 ? "Torznab" : "Newznab";
  return {
    guid: row.guid,
    title: row.title,
    size: row.size,
    indexerId: row.index,
    indexer: "Example " + indexer,
    files: 1,
    grabs: 9,
    publishDate: "2025-12-03T15:01:00Z",
    indexerFlags: [],
    categories: [{ id: row.category }, { id: 100000 + row.category }],
    ...(row.index === 1
      ? { protocol: "torrent", infoHash: row.hash, seeders: 14, leechers: 2 }
      : { protocol: "usenet" }),
    [row.contentType === magnet ? "magnetUrl" : "downloadUrl"]: uri,
  };
}

function item(r, uri) {
  const attrs = { files: 1, category: r.category, grabs: 9 };
  if (r.index === 1) Object.assign(attrs, { infohash: r.hash, seeders: 14, peers: 16 });
  let link = "";
  if (r.contentType === magnet) attrs.magneturl = uri;
  else if (r.index === 2 && !r.high)
    attrs.guid = r.guid; // GUID-only t=get
  else
    link = `<link>${xml(uri)}</link><enclosure url="${xml(uri)}" length="${r.size}" type="${r.contentType}"/>`;
  const tags = Object.entries(attrs)
    .map(([k, v]) => `<${r.provider}:attr name="${k}" value="${xml(v)}"/>`)
    .join("");
  return `<item><title>${xml(r.title)}</title><guid isPermaLink="false">${r.guid}</guid>
    <prowlarrindexer id="${r.index}">Example</prowlarrindexer><pubDate>Wed, 03 Dec 2025 15:01:00 +0000</pubDate>
    <size>${r.size}</size><category>${r.category}</category>${link}${tags}</item>`;
}

export function createIndexFixture({
  secretDir = "/run/secrets",
  baseUrl = "http://e2e-fixtures:4000/gateway",
  defaults = true,
  news,
  rogueTitles = true,
  rogueIds = false,
} = {}) {
  const base = new URL(baseUrl);
  requireValue(
    ["http:", "https:"].includes(base.protocol) &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash,
  );
  const prefix = base.pathname.replace(/\/+$/, "");
  const media = [],
    rows = new Map(),
    failures = new Map(),
    down = new Set();
  const keys = new Map(providers.map((p) => [p, readFileSync(join(secretDir, p + "_key"), "utf8").trim()]));
  requireValue([...keys.values()].every(Boolean));
  const counts = Object.fromEntries(providers.map((p) => [p, {}]));
  const count = (p, op) => counts[p][op] || 0;
  const add = (p, op, n = 1) => {
    counts[p][op] = count(p, op) + n;
  };
  let violations = 0;
  function register({ domain, title, ids, season = null, episode = null }) {
    const category = categories[domain];
    requireValue(Number.isInteger(category) && title.trim() && Object.keys(ids).length);
    requireValue(domain !== "movie" || (season == null && episode == null));
    media.unshift({ domain, title, ids: { ...ids }, season, episode, category });
  }
  if (defaults) {
    register({
      domain: "show",
      title: "Example Series",
      ids: { tvdb: 1234, imdb: "tt0004154" },
      season: 1,
      episode: 5,
    });
    register({ domain: "movie", title: "Example Feature", ids: { tmdb: 11 } });
    register({
      domain: "anime",
      title: "Example Animation",
      ids: { mal: 52991, anilist: 154587 },
      season: 1,
      episode: 2,
    });
  }

  function search(p, q, send) {
    const query = parseSearch(p, q),
      found = media.find(query.matches);
    add(p, query.title ? "title" : "id");
    const all = [];
    if (parity) all.push(...releases(found, p, query));
    else if (news && p === "newznab") {
      if (found?.domain === "anime" && !query.pack) {
        const row = release(found, p, 2, false, false, false);
        row.title = "The.Tide.Almanac.S01E02.360p.H264.AAC.mp4";
        row.size = news.summary().size;
        all.push(row);
      }
    } else if (found)
      for (const n of query.indices) {
        for (const high of [false, true]) all.push(release(found, p, n, high, false, query.pack));
        if (query.title ? rogueTitles : rogueIds) all.push(release(found, p, n, true, true, query.pack));
      }
    const page = all.slice(query.offset, query.offset + query.limit);
    for (const row of page) {
      rows.set(row.guid, row);
      add(p, row.rogue ? "rogue" : "matched");
    }
    const uri = (row) =>
      row.contentType === magnet
        ? row.payload.toString().trim()
        : `${base.origin}${prefix}/${row.index}/download?` +
          new URLSearchParams({ apikey: keys.get(p), link: row.guid, file: row.title });
    const respond = (type, body) => answer(p, page, () => send(200, type, body));
    if (p === "prowlarr") return respond("application/json", JSON.stringify(page.map((r) => rest(r, uri(r)))));
    const ns =
      p === "torznab"
        ? "http://torznab.com/schemas/2015/feed"
        : "http://www.newznab.com/DTD/2010/feeds/attributes/";
    return respond(
      "application/xml",
      `<?xml version="1.0" encoding="UTF-8"?><rss version="1.0" xmlns:${p}="${ns}">
      <channel><title>Prowlarr</title><${p}:response offset="${query.offset}" total="${all.length}"/>
      ${page.map((r) => item(r, uri(r))).join("")}</channel></rss>`,
    );
  }

  function resolve(path, q) {
    if (path === "/api/v1/health") return ["prowlarr", "health"];
    if (path === "/api/v1/search") return ["prowlarr", "search"];
    if (path === "/1/api" || path === "/2/api") {
      const p = path[1] === "1" ? "torznab" : "newznab";
      if (q.get("t") === "get" && p === "newznab") return [p, "download", rows.get(q.get("id"))];
      return [p, q.get("t") === "caps" ? "caps" : "search"];
    }
    if (path === "/1/download" || path === "/2/download") {
      const row = rows.get(q.get("link"));
      requireValue(row && row.index === Number(path[1]));
      return [row.provider, "download", row];
    }
    const file = path.match(/^\/files\/([a-f0-9]{32})\.(torrent|nzb)$/);
    const row = file && rows.get(file[1]);
    requireValue(row && (row.index === 1) === (file[2] === "torrent"));
    return [row.provider, "static", row];
  }

  function validAuth(p, op, req, q) {
    const hdr = req.headers["x-api-key"];
    const other = Object.entries(req.headers)
      .filter(([k]) => k !== "x-api-key")
      .map(([, v]) => String(v));
    const api = [];
    for (const [name, value] of q) (name.toLowerCase() === "apikey" ? api : other).push(value);
    if (
      req.headers.authorization ||
      req.headers.cookie ||
      [...keys.values()].some((k) => other.some((v) => v.includes(k)))
    )
      return false;
    if (op === "static") return !q.size && hdr === undefined;
    return p === "prowlarr"
      ? hdr === keys.get(p) && !api.length
      : hdr === undefined && api.length === 1 && api[0] === keys.get(p);
  }

  function handle(req, res, url, rawBody) {
    const { pathname, searchParams: q } = url instanceof URL ? url : new URL(url || req.url, base);
    if (!pathname.startsWith(prefix + "/")) return false;
    const send = (status, type = "application/json", body = "{}", headers = {}) => {
      res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...headers });
      res.end(body);
      return true;
    };
    try {
      requireValue(req.method === "GET" && !rawBody?.length);
      const [p, op, row] = resolve(pathname.slice(prefix.length), q);
      add(p, op);
      if (!validAuth(p, op, req, q)) {
        violations++;
        return send(401);
      }
      add(p, op === "static" ? "anonymous" : "authenticated");
      const fault = failures.get(p + "/" + op);
      if (down.has(p) || fault) {
        const status = down.has(p) ? 503 : fault.status;
        if (!down.has(p) && --fault.remaining === 0) failures.delete(p + "/" + op);
        add(p, String(status));
        return send(
          status,
          "application/json",
          "{}",
          status === 429 ? { "Retry-After": String(fault.retryAfter) } : {},
        );
      }
      if (op === "health") return send(200, "application/json", "[]");
      if (op === "caps") return send(200, "application/xml", caps);
      if (op === "search") return search(p, q, send);
      requireValue(row?.provider === p && row.contentType !== magnet);
      if (op === "download") {
        if (q.get("t") === "get") add(p, "get");
        const file = row.guid + (row.index === 1 ? ".torrent" : ".nzb");
        return send(301, "application/octet-stream", "", { Location: prefix + "/files/" + file });
      }
      const payload = news && p === "newznab" ? news.payload() : row.payload;
      add(p, "bytes", payload.length);
      return send(200, row.contentType, payload);
    } catch {
      violations++;
      return send(400);
    }
  }

  function expectedPayload(candidateId) {
    const row = rows.get(candidateId);
    requireValue(row);
    return { contentType: row.contentType, payload: Buffer.from(row.canonical ?? row.payload) };
  }

  return {
    handle,
    register,
    count,
    expectedPayload,
    stats: () => structuredClone(counts),
    offline(p, enabled = true) {
      requireValue(keys.has(p));
      if (enabled) down.add(p);
      else down.delete(p);
    },
    failNext(p, op, status, { count = 1, retryAfter = 1 } = {}) {
      requireValue(keys.has(p) && ["health", "caps", "search", "download", "static"].includes(op));
      requireValue(
        [401, 403, 429, 500, 503].includes(status) &&
          Number.isInteger(count) &&
          count > 0 &&
          Number.isInteger(retryAfter) &&
          retryAfter > 0,
      );
      failures.set(p + "/" + op, { status, remaining: count, retryAfter });
    },
    assertClean(...responses) {
      if (violations) throw new Error("credential or request violation at test gateway");
      for (const obj of responses) {
        const raw = Buffer.isBuffer(obj) ? obj.toString() : JSON.stringify(obj);
        if ([...keys.values()].some((k) => raw.includes(k)) || /apikey(?:=|%3d)/i.test(raw))
          throw new Error("credential in response");
      }
    },
    assertPayload(candidateId, payload, contentType) {
      const expected = expectedPayload(candidateId);
      if (
        !expected.payload.equals(Buffer.from(payload)) ||
        (contentType && contentType !== expected.contentType)
      )
        throw new Error("incorrect release payload");
    },
  };
}
