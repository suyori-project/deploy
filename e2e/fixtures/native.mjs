// Keep traffic on the isolated Compose network. The host client trusts only
// the temporary CA, and the worker sees the original ConnectRPC requests.
import "./server.mjs";
import { readFileSync } from "node:fs";
import { forward } from "./worker-stats.mjs";
import { createServer as httpsServer } from "node:https";

httpsServer(
  {
    cert: readFileSync("/native/server.crt"),
    key: readFileSync("/native/server.key"),
  },
  (req, res) => {
    if (req.url?.startsWith("/media/")) {
      return forward(req, res, "media-relay", 8082);
    }
    if (req.url?.startsWith("/sessions/")) {
      return forward(req, res, "worker-ffmpeg", 8081);
    }
    return forward(req, res, "core", 8080);
  },
).listen(4443, "0.0.0.0");
