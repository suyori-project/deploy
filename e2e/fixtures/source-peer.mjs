// Test fixture only. The runner owns all gateway parsing, Core owns every score.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { decode, response } from "./source-wire.mjs";

import { parity, observation, observeAvailability, verifyPublication } from "./discovery.mjs";
import { acquisitionPeer, needsAcquisition } from "./lease-peer.mjs";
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
  {
    domain: "movie",
    title: "Quiet Orbit (TMDB)",
    ids: { tvdb: 71, tmdb: 11, imdb: "tt0076759" },
  },
];
const types = {
  "application/x-bittorrent": "torrent",
  "text/uri-list": "magnet",
  "application/x-nzb": "nzb",
};

const ranges = { count: 0, fullReads: 0, bytes: 0, size: 0 };
function serve(req, res, data, mime = "video/mp4") {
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
  if (req.url === "/source/tracks.mkv" && req.method === "GET") {
    ranges.size = size;
    ranges.count++;
    if (!range) ranges.fullReads++;
    ranges.bytes += end - start + 1;
  }
  res.writeHead(range ? 206 : 200, {
    "Content-Type": mime,
    "Content-Length": end - start + 1,
  });
  res.end(req.method === "HEAD" ? undefined : data.subarray(start, end + 1));
}

export function createRankPeer({
  indexes,
  origin = "http://e2e-fixtures:4000",
  mediaFile = "/media/primary.mp4",
  width = 320,
  height = 240,
}) {
  const main10 = "/media/main10.mkv";
  const tracks = "/media/frieren_154587_e03_360p_av1_opus_1.0_dual_audio_sdr.mkv";
  const webm = "/media/frieren_154587_e01_360p_av1_opus.webm";
  const showSessions = new Map();
  const showEvents = [];
  let synchronousMisses = 0;
  const leases = acquisitionPeer();
  if (parity) {
    indexes.register({ ...rows[0], episode: 3 });
    indexes.register({ ...rows[0], episode: 8 });
  }
  for (const row of rows) indexes.register(row);
  const url = new URL("/source/primary.mp4", origin).href;
  const sessions = new Set();
  const routes = { magnet: 0, torrent: 0, nzb: 0 };
  const calls = { CheckAvailability: 0, ResolveStream: 0, PrewarmCandidate: 0, ReleaseSourceSession: 0 };
  const distinct = Object.fromEntries(rows.map(({ domain }) => [domain, new Set()]));
  let opened = 0,
    released = 0,
    invalid = 0;
  const stats = () => ({
    opened,
    released,
    invalid,
    active: sessions.size,
    ranges,
    routes,
    calls,
    showEvents,
    synchronousMisses,
    gateway: indexes.stats(),
    observation: observation(),
    leases: leases.stats(),
    distinct: Object.fromEntries(rows.map(({ domain }) => [domain, distinct[domain].size])),
  });

  function verify({ candidate, payload }) {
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
    return { media, type, id };
  }

  function resolve(request) {
    const { media, type, id } = verify(request);
    const title = request.candidate.title;
    const hevc = parity && title.includes(".HEVC.") && title.includes("S01E03");
    const mkv = parity && title.includes(".AV1.") && title.includes("S01E03");
    const show = parity && media.domain === "show";
    const size = statSync(hevc ? main10 : mkv ? tracks : show ? webm : mediaFile).size;
    const sessionId = randomUUID();
    sessions.add(sessionId);
    distinct[media.domain].add(id);
    opened++;
    routes[type]++;
    if (show) {
      // A retry of the same release must encounter the same permanent fault.
      const record = { number: opened, title, hash: request.candidate.infoHash };
      showSessions.set(sessionId, record);
      showEvents.push({ action: "opened", ...record });
    }
    if (hevc || mkv || show) {
      const route = hevc
        ? "main10.mkv"
        : mkv
          ? "tracks.mkv"
          : title.includes(".1080p.")
            ? "unavailable.webm"
            : "video.webm";
      return {
        sessionId,
        url: new URL("/source/" + route, origin).href,
        width: 640,
        height: 360,
        size,
        mkv,
        hevc,
        webm: show,
      };
    }
    return { sessionId, url, width, height, size };
  }

  function dispatch(method, request) {
    if (parity && (method === "ResolveStream" || method === "PrewarmCandidate")) {
      verifyPublication(request.candidate);
    }
    switch (method) {
      case "HealthCheck":
        return Boolean(statSync(mediaFile, { throwIfNoEntry: false })?.size);
      case "CheckAvailability":
        observeAvailability(request.candidates);
        return request.candidates
          .filter((c) => [1, 2].includes(c.protocol))
          .map((c) => {
            if (c.uri) throw Error("gateway URI leaked");
            indexes.expectedPayload(c.id);
            return {
              id: c.id,
              state: parity && needsAcquisition(c) ? 3 : 1,
              name:
                parity && c.title.startsWith("Harbor.Signal.")
                  ? "Path-Marker/SIGNAL.S01E01.Selected.webm"
                  : null,
            };
          });
      case "PrewarmCandidate":
        if (!parity) throw Error("unexpected prewarm");
        return leases.warm(request, () => verify(request));
      case "ResolveStream":
        if (request.operation || request.pending || needsAcquisition(request.candidate)) {
          if (!parity) throw Error("unexpected reservation");
          return leases.acquire(request, () => resolve(request));
        }
        return resolve(request);
      case "ReleaseSourceSession":
        if (sessions.delete(request.sessionId)) released++;
        const record = showSessions.get(request.sessionId);
        if (record) {
          showEvents.push({ action: "released", ...record });
          showSessions.delete(request.sessionId);
        }
        leases.release(request.sessionId);
        return;
    }
  }

  function handle(req, res, target, rawBody) {
    const path = target.pathname;
    if (!path.startsWith("/source/")) return false;
    try {
      if (path === "/source/primary.mp4" && ["GET", "HEAD"].includes(req.method)) {
        serve(req, res, readFileSync(mediaFile));
      } else if (parity && path === "/source/main10.mkv" && ["GET", "HEAD"].includes(req.method)) {
        serve(req, res, readFileSync(main10), "video/x-matroska");
      } else if (parity && path === "/source/tracks.mkv" && ["GET", "HEAD"].includes(req.method)) {
        serve(req, res, readFileSync(tracks), "video/x-matroska");
      } else if (parity && path === "/source/video.webm" && ["GET", "HEAD"].includes(req.method)) {
        serve(req, res, readFileSync(webm), "video/webm");
      } else if (parity && path === "/source/unavailable.webm" && req.method === "GET") {
        res.writeHead(503).end();
      } else if (path === "/source/stats" && req.method === "GET") {
        indexes.assertClean();
        res
          .writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          })
          .end(JSON.stringify(stats()));
      } else {
        const method =
          /^\/source\/suyori\.plugin\.v1\.(?:PluginService|SourcePluginService)\/(\w+)$/.exec(path)?.[1];
        if (!method || req.method !== "POST" || req.headers["content-type"] !== "application/proto") {
          res.writeHead(404).end();
          return true;
        }
        indexes.assertClean(rawBody);
        if (Object.hasOwn(calls, method)) calls[method]++;
        const request = decode(method, rawBody);
        if (parity && method === "ResolveStream" && !request.operation &&
            !request.pending && needsAcquisition(request.candidate)) {
          // Synchronous resolution cannot obtain the archive. Only an explicit
          // acquisition with an idempotency key may allocate a reservation.
          verify(request);
          synchronousMisses++;
          res.writeHead(400, { "Content-Type": "application/json" })
            .end('{"code":"failed_precondition","message":"release is not cached"}');
          return true;
        }
        const data = response(method, dispatch(method, request));
        res
          .writeHead(200, {
            "Content-Type": "application/proto",
            "Content-Length": data.length,
          })
          .end(data);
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
