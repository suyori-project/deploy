// Test-only TLS termination. Forward to fixed origins and never log requests.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { createDiscordFixture } from "./discord.mjs";

import { newsServer } from "./news.mjs";
import { receiver } from "./receiver.mjs";

const tls = {
  key: readFileSync("/peer/key.pem"),
  cert: readFileSync("/peer/cert.pem"),
};

function proxy(port, hostname) {
  const server = createServer(tls, (input, output) => {
    const upstream = request(
      {
        hostname,
        port: 8081,
        path: input.url,
        method: input.method,
        headers: input.headers,
      },
      (reply) => {
        output.writeHead(reply.statusCode, reply.headers);
        reply.pipe(output);
      },
    );
    upstream.on("error", () => {
      if (!output.headersSent) output.writeHead(502);
      output.end();
    });
    input.pipe(upstream);
  });
  server.listen(port, "0.0.0.0");
  return server;
}

export async function startInterop() {
  const news = newsServer(tls);
  const webhook = receiver(tls);
  const servers = [
    news.server,
    webhook.server,
    proxy(4444, "bridge-webdav"),
    proxy(4445, "bridge-jellyfin"),
    proxy(4447, "jellyfin-peer"),
  ];
  const discord = await createDiscordFixture({
    applicationId: process.env.E2E_DISCORD_APP,
    userId: process.env.E2E_DISCORD_USER,
  });
  return {
    news,
    handle(req, res, url) {
      if (url.pathname !== "/admin/interop") return false;
      if (req.method === "POST") {
        const action = url.searchParams.get("action");
        if (action === "recover-receiver") webhook.recover();
        else if (action === "stop-news") news.setOnline(false);
        else if (action === "start-news") news.setOnline(true);
        else if (action?.startsWith("discord-"))
          discord.setMode(action.slice(8));
        else throw new Error("unknown transition");
      } else if (req.method !== "GET") {
        res.writeHead(405);
        res.end();
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          discord: discord.summary(),
          news: news.summary(),
          webhook: webhook.summary(),
        }),
      );
      return true;
    },
    async close() {
      for (const server of servers) server.close();
      await discord.close();
    },
  };
}
