import { createServer as httpServer, request } from "node:http";

export function forward(req, res, hostname, port, onSuccess) {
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

// Forward the request verbatim. Count categories only, without keeping URLs, headers or payloads.
const counts = {
  probes: 0, transforms: 0, inspections: 0, previews: 0, stops: 0,
  inspectionRequests: 0, previewRequests: 0,
};
const category = new Map([
  ["GetTransformCapabilities", "probes"],
  ["ProbeMedia", "inspections"],
  ["GenerateTrickplay", "previews"],
  ["StopTransformSession", "stops"],
]);

httpServer((req, res) => {
  if (req.method === "GET" && req.url === "/counts") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(counts));
  }
  const key = req.url.startsWith("/suyori.plugin.v1.PluginService/")
    ? "probes"
    : (category.get(req.url.split("/").at(-1)) ?? "transforms");
  // Count attempts separately so a failure followed by a retry is visible.
  if (key === "inspections") counts.inspectionRequests++;
  if (key === "previews") counts.previewRequests++;
  if (key === "transforms") counts.transforms++;
  forward(
    req,
    res,
    "worker-ffmpeg",
    8081,
    key === "transforms"
      ? undefined
      : () => {
          counts[key]++;
        },
  );
}).listen(4101, "0.0.0.0");
