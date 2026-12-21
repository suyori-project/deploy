import { expect, test } from "@playwright/test";
import { openUser, entries, rpc, type Reference } from "./ecosystem";

test("Next Up includes the newly aired episode after both replicas restart", async ({ browser }) => {
  const alice = await openUser(browser, "alice", true);
  try {
    const { profileId, request } = alice;
    const shows = (await entries(alice)).filter(
      (entry) => entry.media.domain === "MEDIA_DOMAIN_SHOW",
    );
    expect(shows).toHaveLength(1);
    expect(shows[0]).toMatchObject({
      status: "WATCH_STATUS_WATCHING",
      progressCount: 2,
    });
    const view = await rpc<{ items?: { ref: Reference }[]; degraded?: boolean }>(
      request, "ViewService/EvaluateSmartView",
      { profileId, viewId: "aired_shows" },
    );
    expect(view.degraded ?? false).toBe(false);
    expect(view.items?.map((row) => row.ref.canonicalId)).toEqual([shows[0].media.canonicalId]);
    const now = Date.now();
    const result = await rpc<{
      entries?: {
        media: { ref: Reference };
        episode: { airedAt: string; episodeRef: { seasonNumber?: number; episodeNumber?: number } };
      }[];
    }>(request, "MediaService/GetAiringSchedule", {
      profileId,
      domain: "MEDIA_DOMAIN_SHOW",
      startAt: new Date(now - 3600000).toISOString(),
      endAt: new Date(now).toISOString(),
    });
    expect(result.entries).toHaveLength(1);
    const [row] = result.entries!;
    expect(row.media.ref.canonicalId).toBe(shows[0].media.canonicalId);
    expect(row.episode.episodeRef).toMatchObject({ seasonNumber: 2, episodeNumber: 1 });
    expect(Date.parse(row.episode.airedAt)).toBeLessThan(now);
  } finally {
    await alice.context.close();
  }
});
