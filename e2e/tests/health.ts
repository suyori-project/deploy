import { expect, type APIRequestContext } from "@playwright/test";

const expected = [
  "identity_oidc",
  "library_anilist",
  "metadata_anilist",
  "metadata_anidb",
  "intel_rules",
  "source_http",
  "storage_local",
  "mapping_ids",
  "enrichment_aniskip",
  "subtitles_opensubtitles",
  "worker_ffmpeg",
].sort();

type Plugin = { manifest?: { id: string }; health: string };

async function unhealthy(request: APIRequestContext, replica: string) {
  const response = await request.post(
    `http://${replica}:9090/suyori.ops.v1.OpsService/ListPluginStatuses`,
    { data: {} },
  );
  expect(response.status()).toBe(200);
  const plugins: Plugin[] = (await response.json()).plugins ?? [];
  expect(plugins.map((p) => p.manifest?.id).sort()).toEqual(expected);
  return plugins
    .filter((p) => p.health !== "HEALTH_STATE_HEALTHY")
    .map((p) => p.manifest?.id);
}

export async function verifyRecovery(request: APIRequestContext) {
  await expect
    .poll(
      async () => {
        const statuses = await Promise.all(
          ["core", "core-peer"].map((host) => unhealthy(request, host)),
        );
        return statuses;
      },
      { timeout: 30_000, intervals: [250, 500, 1000, 2000] },
    )
    .toEqual([[], []]);
}
