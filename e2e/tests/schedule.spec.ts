import { expect, test } from "@playwright/test";
import {
  change,
  details,
  entries,
  openUser,
  rpc,
  titles,
  type Entry,
  type Episode,
  type Reference,
} from "./ecosystem";

type Media = {
  ref: Reference;
  metadata: {
    domain: string;
    backdropUrl?: string;
    nextAiringEpisode?: number;
    nextAiringAt?: string;
  };
  profileEntry?: Entry;
};
type Airing = Episode & { airedAt: string; stillUrl?: string };
type Schedule = {
  entries?: { media: Media; episode: Airing }[];
  page?: { nextPageToken?: string };
};
type Actor = Awaited<ReturnType<typeof openUser>>;

async function view({ profileId, request }: Actor, viewId: string) {
  const data = await rpc<{
    items?: Media[];
    degraded?: boolean;
    viewId: string;
  }>(request, "ViewService/EvaluateSmartView", { profileId, viewId });
  expect(data.viewId).toBe(viewId);
  expect(data.degraded ?? false).toBe(false);
  return (data.items ?? []).map((item) => item.ref.canonicalId);
}

test("Calendar is half-open and owner scoped, and future episodes stay off Next Up", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const bob = await openUser(browser, "bob", true, {
    suppressBackgroundPrewarm: true,
  });
  try {
    const { request, profileId } = alice;
    const { show } = await titles(alice);
    const { episodes, media } = await rpc<{ media: Media; episodes: Airing[] }>(
      request,
      "MediaService/GetMedia",
      { profileId, canonicalMediaId: show },
    );
    const regular = episodes.filter(
      (e) => e.episodeRef.kind === "EPISODE_KIND_REGULAR",
    );
    const dates = regular
      .map((e) => Date.parse(e.airedAt))
      .sort((a, b) => a - b);
    expect(dates.length).toBe(3);
    expect(dates[1]).toBeLessThan(Date.now());
    expect(dates[2]).toBeGreaterThan(Date.now());
    expect(Date.parse(media.metadata.nextAiringAt ?? "")).toBe(dates[2]);
    expect(media.metadata.nextAiringEpisode).toBe(1);
    expect(!!media.metadata.backdropUrl).toBe(true);
    expect(regular.some((e) => e.stillUrl)).toBe(true);
    const update = (progressCount: number) =>
      change(alice, show, {
        status: "WATCH_STATUS_WATCHING",
        progressCount,
        updateMask: "status,progressCount",
      });
    await update(1);
    expect(await view(alice, "aired_shows")).toEqual([show]);
    await update(2);
    expect(await view(alice, "aired_shows")).toEqual([]);
    const iso = (n: number) => new Date(n).toISOString();
    const method = "MediaService/GetAiringSchedule";
    const window = {
      startAt: iso(dates[1]),
      endAt: iso(dates[2] + 1000),
      domain: "MEDIA_DOMAIN_SHOW",
    };
    const input = { ...window, profileId, page: { pageSize: 1 } };
    const page1 = await rpc<Schedule>(request, method, input);
    expect(page1.entries?.length).toBe(1);
    expect(!!page1.page?.nextPageToken).toBe(true);
    const page2 = await rpc<Schedule>(request, method, {
      ...input,
      page: { pageSize: 1, pageToken: page1.page?.nextPageToken },
    });
    expect(page2.entries?.length).toBe(1);
    expect(!!page2.page?.nextPageToken).toBe(false);
    const both = [...page1.entries!, ...page2.entries!];
    expect(both.map((item) => Date.parse(item.episode.airedAt))).toEqual(
      dates.slice(1),
    );
    for (const { episode, media: item } of both) {
      expect(item.ref).toMatchObject({
        domain: window.domain,
        canonicalId: show,
      });
      expect(
        regular.some(
          (e) =>
            e.episodeRef.canonicalEpisodeId ===
            episode.episodeRef.canonicalEpisodeId,
        ),
      ).toBe(true);
      expect(item.profileEntry).toMatchObject({
        profileId,
        status: "WATCH_STATUS_WATCHING",
        progressCount: 2,
      });
    }
    const noOverlay = await rpc<Schedule>(request, method, {
      ...window,
      endAt: iso(dates[2]),
    });
    expect(noOverlay.entries?.length).toBe(1);
    expect(noOverlay.entries?.[0].media.profileEntry).toBeUndefined();
    const others = await rpc<Schedule>(bob.request, method, {
      ...window,
      profileId: bob.profileId,
    });
    expect(others.entries?.length).toBe(2);
    expect(others.entries?.some((item) => item.media.profileEntry)).toBe(false);
    const denied = await bob.request.post(
      "https://client-web:8443/suyori.api.v1." + method,
      { data: input },
    );
    expect([403, 404]).toContain(denied.status());
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test("An aired sequel appears only for the owner who finished its prequel", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const bob = await openUser(browser, "bob", true, {
    suppressBackgroundPrewarm: true,
  });
  try {
    const { profileId, request } = alice;
    const { anime } = await titles(alice);
    // Both ends must have canonical IDs before a provider edge can be followed.
    const { items } = await rpc<{ items: Media[] }>(
      request,
      "MediaService/SearchMedia",
      {
        profileId,
        domain: "MEDIA_DOMAIN_ANIME",
        query: "Tide Almanac",
      },
    );
    expect(items.length).toBe(3);
    const { relations } = await details(alice, anime);
    const sequel = relations?.find(
      (r) => r.relationType === "RELATION_TYPE_SEQUEL",
    )?.target;
    if (sequel?.domain !== "MEDIA_DOMAIN_ANIME") throw Error("missing sequel");
    expect(
      items.some((item) => item.ref.canonicalId === sequel.canonicalId),
    ).toBe(true);
    const target = await rpc<{ episodes: Airing[] }>(
      alice.request,
      "MediaService/GetMedia",
      { profileId: alice.profileId, canonicalMediaId: sequel.canonicalId },
    );
    const first = target.episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.episodeNumber === 1,
    );
    expect(Date.parse(first?.airedAt ?? "")).toBeGreaterThan(0);
    expect(Date.parse(first?.airedAt ?? "")).toBeLessThan(Date.now());
    expect(
      (await entries(alice)).some(
        (e) => e.media.canonicalId === sequel.canonicalId,
      ),
    ).toBe(false);
    const shelf = "aired_sequels";
    expect(await view(alice, shelf)).toEqual([]);
    await change(alice, anime, {
      status: "WATCH_STATUS_COMPLETED",
      progressCount: 12,
      updateMask: "status,progressCount",
    });
    expect(await view(alice, shelf)).toEqual([sequel.canonicalId]);
    expect(await view(bob, shelf)).toEqual([]);
    await change(alice, sequel.canonicalId, {
      status: "WATCH_STATUS_PLAN_TO_WATCH",
      updateMask: "status",
    });
    expect(await view(alice, shelf)).toEqual([sequel.canonicalId]);
    await change(alice, sequel.canonicalId, {
      status: "WATCH_STATUS_COMPLETED",
      progressCount: 1,
      updateMask: "status,progressCount",
    });
    expect(await view(alice, shelf)).toEqual([]);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
