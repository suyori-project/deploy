import {parity} from "./discovery.mjs";
import { hints, matches } from "./subtitle-hints.mjs";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const secret = (file) => readFileSync("/run/secrets/" + file, "utf8").trim();
const apiKey = secret("subtitle_key");
const username = secret("subtitle_user");
const password = secret("subtitle_password");
const session = randomUUID();

export function playback(req, res, { pathname, searchParams }, rawBody) {
  const send = (status, result) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return true;
  };
  if (pathname.startsWith("/v2/skip-times/")) {
    if (req.headers["user-agent"] !== "Suyori-AniSkip-E2E") return send(403, {});
    if (!/^\/v2\/skip-times\/52991\/[12]$/.test(pathname)) return send(404, { found: false });
    const types = searchParams.getAll("types");
    if (!["mixed-op", "mixed-ed"].every((type) => types.includes(type))) return send(400, {});
    const isWebGpu = process.env.E2E_SUITE === "webgpu";
    const cue = (skipType, startTime, endTime) => ({
      interval: { startTime, endTime },
      skipType,
      skipId: randomUUID(),
      episodeLength: isWebGpu ? 120 : 16,
    });
    return send(200, {
      found: true,
      statusCode: 200,
      results: isWebGpu
        ? [cue("mixed-op", 0.5, 12), cue("mixed-ed", 105, 118)]
        : [cue("mixed-op", 0.5, 5), cue("mixed-ed", 13, 15.5)],
    });
  }
  if (pathname === "/cdn/subtitle.srt") {
    if (req.headers.authorization || req.headers["api-key"]) return send(403, {});
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("1\n00:00:00,100 --> 00:00:13,000\nUn autre voyage\n");
    return true;
  }
  if (parity && pathname === "/subtitle-observations") return send(200, hints);
  if (!pathname.startsWith("/api/v1/")) return false;
  if (req.headers["api-key"] !== apiKey || req.headers["user-agent"] !== "Suyori-Subtitles-E2E") {
    return send(403, {});
  }
  if (pathname === "/api/v1/login" && req.method === "POST") {
    const login = JSON.parse(rawBody);
    if (login.username !== username || login.password !== password) return send(401, {});
    return send(200, { status: 200, token: session });
  }
  if (req.headers.authorization !== "Bearer " + session) return send(401, {});
  if (pathname === "/api/v1/infos/formats") {
    return send(200, { data: { output_formats: ["srt", "webvtt"] } });
  }
  if (pathname === "/api/v1/subtitles") {
    if (parity && !matches(searchParams)) {
      return send(200, { page: 1, per_page: 50, total_count: 0, total_pages: 0, data: [] });
    }
    return send(200, {
      page: 1, per_page: 50, total_count: 1, total_pages: 1,
      data: [{ id: "8520224", type: "subtitle", attributes: {
        language: "fr", files: [{ file_id: 9443515, file_name: "subtitle.srt" }],
      } }],
    });
  }
  if (pathname === "/api/v1/download" && req.method === "POST" && JSON.parse(rawBody).file_id === 9443515) {
    return send(200, {
      link: "http://e2e-fixtures:4000/cdn/subtitle.srt", file_name: "subtitle.srt", requests: 3, remaining: 97,
    });
  }
  return send(404, {});
}
