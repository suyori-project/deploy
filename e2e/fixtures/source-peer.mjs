// Test fixture only. The runner owns all gateway parsing, Core owns every score.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { decode, response } from "./source-wire.mjs";

const rows = [
  {
    domain: "anime",
    title: "The Tide Almanac",
    ids: { anilist: 101, mal: 102, tvdb: 71, tmdb: 1399 },
    season: 1,
    episode: 2,
  },
  {
    domain: "show",
    title: "Harbor Signal (TMDB)",
    ids: { tvdb: 121361, tmdb: 1399, imdb: "tt0944947" },
    season: 1,
    episode: 1,
  },
  { domain: "movie", title: "Quiet Orbit (TMDB)", ids: { tvdb: 71, tmdb: 11, imdb: "tt0076759" } },
];
const types = {
  "application/x-bittorrent": "torrent",
  "text/uri-list": "magnet",
  "application/x-nzb": "nzb",
};

function serve(req, res, data) {
  const size = data.length;
  const range = req.headers.range;
  let start = 0,
    end = size - 1;
  res.setHeader("Accept-Ranges", "bytes");
  if (range) {
    const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (parts?.[1]) {
      start = Number(parts[1]);
      if (parts[2]) end = Math.min(end, Number(parts[2]));
    } else {
      start = parts?.[2] ? Math.max(0, size - Number(parts[2])) : size;
    }
    if (start > end) return res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  res.writeHead(range ? 206 : 200, { "Content-Type": "video/mp4", "Content-Length": end - start + 1 });
  res.end(req.method === "HEAD" ? undefined : data.subarray(start, end + 1));
}

export function createRankPeer({
  indexes,
  origin = "http://e2e-fixtures:4000",
  mediaFile = "/media/primary.mp4",
  width = 320,
  height = 240,
}) {
  for (const row of rows) indexes.register(row);
  const url = new URL("/source/primary.mp4", origin).href;
  const sessions = new Set();
  const routes = { magnet: 0, torrent: 0, nzb: 0 };
  const distinct = Object.fromEntries(rows.map(({ domain }) => [domain, new Set()]));
  let opened = 0,
    released = 0,
    invalid = 0;
  const stats = () => ({
    opened,
    released,
    invalid,
    active: sessions.size,
    routes,
    gateway: indexes.stats(),
    distinct: Object.fromEntries(rows.map(({ domain }) => [domain, distinct[domain].size])),
  });

  function resolve({ candidate, payload }) {
    const { id, protocol, title, uri } = candidate;
    const media = rows.find((row) => title.startsWith(row.title.replaceAll(" ", ".") + "."));
    const type = types[indexes.expectedPayload(id).contentType];
    if (!media || protocol !== (type === "nzb" ? 2 : 1)) throw Error("wrong release");
    if (uri) {
      if (!uri.startsWith("magnet:?xt=") || payload?.length) throw Error("invalid magnet");
      payload = Buffer.from(uri + "\r\n");
    }
    indexes.assertClean(payload);
    indexes.assertPayload(id, payload);
    const size = statSync(mediaFile).size;
    const sessionId = randomUUID();
    sessions.add(sessionId);
    distinct[media.domain].add(id);
    opened++;
    routes[type]++;
    return { sessionId, url, width, height, size };
  }

  function dispatch(method, request) {
    switch (method) {
      case "HealthCheck":
        return Boolean(statSync(mediaFile, { throwIfNoEntry: false })?.size);
      case "CheckAvailability":
        return request.candidates
          .filter((c) => [1, 2].includes(c.protocol))
          .map((c) => {
            if (c.uri) throw Error("gateway URI leaked");
            indexes.expectedPayload(c.id);
            return c.id;
          });
      case "ResolveStream":
        return resolve(request);
      case "ReleaseSourceSession":
        if (sessions.delete(request.sessionId)) released++;
        return;
    }
  }

  function handle(req, res, target, rawBody) {
    const path = target.pathname;
    if (!path.startsWith("/source/")) return false;
    try {
      if (path === "/source/primary.mp4" && ["GET", "HEAD"].includes(req.method)) {
        serve(req, res, readFileSync(mediaFile));
      } else if (path === "/source/stats" && req.method === "GET") {
        indexes.assertClean();
        res
          .writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end(JSON.stringify(stats()));
      } else {
        const method = /^\/source\/suyori\.plugin\.v1\.(?:PluginService|SourcePluginService)\/(\w+)$/.exec(
          path,
        )?.[1];
        if (!method || req.method !== "POST" || req.headers["content-type"] !== "application/proto") {
          res.writeHead(404).end();
          return true;
        }
        indexes.assertClean(rawBody);
        const data = response(method, dispatch(method, decode(method, rawBody)));
        res.writeHead(200, { "Content-Type": "application/proto", "Content-Length": data.length }).end(data);
      }
    } catch {
      invalid++;
      res
        .writeHead(400, { "Content-Type": "application/json" })
        .end('{"code":"invalid_argument","message":"invalid fixture request"}');
    }
    return true;
  }

  return { handle, stats };
}
