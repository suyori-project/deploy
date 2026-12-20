import { createIndexFixture } from "./index-fixture.mjs";
import { MetadataFixture } from "./metadata-fixture.mjs";
import { createRankPeer } from "./source-peer.mjs";
import { createTrackerFixture } from "./trackers.mjs";

export function createEcosystem(redirectUri) {
  const secretDir = "/run/providers";
  const metadata = new MetadataFixture({ secretDir, publicBase: "http://127.0.0.1:4000", controls: true });
  const trackers = createTrackerFixture({ secretDir, redirectUri });
  const indexes = createIndexFixture({ secretDir, defaults: false });
  const source = createRankPeer({ indexes });
  return {
    metadata,
    binary(req, res, url, bytes) {
      return indexes.handle(req, res, url, bytes) || source.handle(req, res, url, bytes);
    },
    trackers,
  };
}
