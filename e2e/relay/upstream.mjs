// Transparent upstream gate in front of storage_local for media-relay E2E verification.
// Exercises 403/expiry -> RenewRelayGrant without touching production code.
import http from "node:http";

const PORT = Number(process.env.PORT || "4300");
const RUNNER_HOST = process.env.RUNNER_HOST || "plugin-runner";
const RUNNER_PORT = Number(process.env.RUNNER_PORT || "50051");

const state = {
  armed: false,
  failedUrl: null,
  rejected403: 0,
  servedOk: 0,
  requests: 0,
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method === "GET" && url.pathname === "/admin/stats") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(state));
  }
  if (req.method === "POST" && url.pathname === "/admin/arm-expiry") {
    state.armed = true;
    state.failedUrl = null;
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ armed: true }));
  }

  if (!url.pathname.startsWith("/files/")) {
    res.writeHead(404).end();
    return;
  }

  state.requests += 1;
  const fullPath = url.pathname + url.search;
  if (state.armed && state.failedUrl === null) {
    state.failedUrl = fullPath;
  }
  if (state.armed && fullPath === state.failedUrl) {
    state.armed = false;
    state.rejected403 += 1;
    // Wait > 1s so storage_local re-signs the renewed URL with a fresh expiry timestamp.
    await sleep(1100);
    res.writeHead(403, { "Content-Length": "0" });
    return res.end();
  }

  const upstreamHeaders = {};
  for (const h of ["range", "if-range", "if-none-match", "if-modified-since"]) {
    if (req.headers[h]) upstreamHeaders[h] = req.headers[h];
  }

  const proxy = http.request(
    {
      hostname: RUNNER_HOST,
      port: RUNNER_PORT,
      path: "/plugins/storage_local" + fullPath,
      method: req.method,
      headers: upstreamHeaders,
    },
    (upstream) => {
      if ((upstream.statusCode || 500) < 400) state.servedOk += 1;
      const outHeaders = {};
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag"]) {
        if (upstream.headers[h]) outHeaders[h] = upstream.headers[h];
      }
      res.writeHead(upstream.statusCode || 502, outHeaders);
      upstream.pipe(res);
    },
  );
  proxy.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  proxy.end();
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Relay upstream gate listening on 0.0.0.0:${PORT}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
