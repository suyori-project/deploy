import { createAnimeFixture } from "./anime-metadata.mjs";
import { createEcosystem } from "./ecosystem.mjs";
import { playback } from "./playback.mjs";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createAniListFixture } from "./anilist.mjs";
import { createOidcProvider } from "./oidc.mjs";
import { airingReceiver } from "./receiver.mjs";

const PORT = Number(process.env.PORT || "4000");
const ISSUER_URL = process.env.OIDC_ISSUER_URL || `http://e2e-fixtures:${PORT}`;
const CLIENT_ID = process.env.OIDC_CLIENT_ID || "suyori-e2e";
const CLIENT_SECRET = readFileSync("/run/secrets/oidc_client_secret", "utf8").trim();

const oidc = createOidcProvider({
  issuerUrl: ISSUER_URL,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
});
if (process.env.E2E_PARITY === "1" || process.env.E2E_WORKER_STATS === "1") await import("./worker-stats.mjs");
const airings = process.env.E2E_PARITY === "1" ? airingReceiver() : null;
const multi = process.env.E2E_SUITE === "ecosystem";
const redirectUri = multi ? "https://client-web:8443/auth/tracker/callback" : undefined;
const anilist = createAniListFixture({ empty: multi, redirectUri });
const anime = createAnimeFixture({ origin: "http://127.0.0.1:4000" });
const interop = process.env.E2E_INTEROP === "1" ? await (await import("./interop.mjs")).startInterop() : null;
const ecosystem = multi ? createEcosystem(redirectUri, interop?.news) : undefined;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);
    if (req.method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (airings && req.method === "GET" && url.pathname === "/admin/airings") {
      return airings.report(res);
    }
    if (interop?.handle(req, res, url)) return;
    if (ecosystem?.metadata.handle(req, res)) return;
    const bytes = await readBody(req);
    if (ecosystem?.binary(req, res, url, bytes)) return;
    const rawBody = bytes.toString("utf8");
    if ((multi || url.pathname.startsWith("/metadata/art/")) && anime.handle(req, res, url, rawBody)) return;
    if (ecosystem?.trackers.handle(req, res, url, rawBody)) return;
    if (oidc.handle(req, res, url, rawBody)) return;
    if (anilist.handle(req, res, url, rawBody)) return;
    if (playback(req, res, url, rawBody)) return;
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end(`not found: ${req.method} ${url.pathname}`);
  } catch (err) {
    console.error("Fixture request failed");
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Invalid request");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Suyori E2E fixtures listening on 0.0.0.0:${PORT} (issuer=${ISSUER_URL})`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    await interop?.close();
    airings?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
