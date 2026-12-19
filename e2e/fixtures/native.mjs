// Keep traffic on the isolated Compose network. The host client trusts only
// the temporary CA, and the worker sees the original ConnectRPC requests.
import "./server.mjs";
import { readFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { createServer as httpsServer } from "node:https";

function forward(req, res, hostname, port, onSuccess) {
  const upstream = request(
    { hostname, port, path: req.url, method: req.method, headers: req.headers },
    (reply) => {
      if (reply.statusCode === 200 && onSuccess) reply.on("end", onSuccess);
      res.writeHead(reply.statusCode, reply.headers);
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}

httpsServer(
  {
    cert: readFileSync("/native/server.crt"),
    key: readFileSync("/native/server.key"),
  },
  (req, res) => forward(req, res, "core", 8080),
).listen(4443, "0.0.0.0");

// Count only RPC categories. Never retain request bodies, headers or URLs.
const counts = { probes: 0, transforms: 0 };
httpServer((req, res) => {
  if (req.method === "GET" && req.url === "/counts") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(counts));
  }
  const probe = req.url.startsWith("/suyori.plugin.v1.PluginService/");
  if (!probe) counts.transforms++;
  forward(
    req,
    res,
    "worker-ffmpeg",
    8081,
    probe ? () => counts.probes++ : undefined,
  );
}).listen(4101, "0.0.0.0");
