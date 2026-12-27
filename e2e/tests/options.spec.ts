import { expect, test } from "@playwright/test";
import { openUser, titles, rpc, details } from "./ecosystem";
import { assertCleanSignIn, assertSignedIn } from "./ui";
type Row = {
  optionId: string;
  mergedIndexerIds: string[];
  releaseTitle: string;
  tags?: string[];
  perEpisodeSizeBytes?: string;
  isSeasonPack?: boolean;
};
type Options = {
  options?: Row[];
  trace?: {
    decisions?: {
      step?: string;
      candidateId: string;
      outcome: string;
      reason: string;
    }[];
  };
};
const client = {
  platform: "web",
  playerEngine: "html5",
  directContainers: ["mp4", "mkv"],
  videoCodecs: ["h264", "hevc"],
  audioCodecs: ["aac", "truehd", "eac3"],
  subtitleFormats: ["ass", "webvtt"],
  supportsChapters: true,
  supportsEmbeddedFonts: true,
  hdrProfiles: ["HDR_PROFILE_SDR", "HDR_PROFILE_HDR10"],
  maxHeight: 2160,
};
test("Parallel duplicate discovery produces one check and no playback until selected", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const peer = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await peer.newPage();
    await page.route(
      "**/suyori.api.v1.PlaybackService/ListPlaybackOptions",
      (route) => route.abort(),
    );
    await page.goto("https://client-peer:8443");
    await assertCleanSignIn(page);
    await page.getByTestId("login-oidc-button").click();
    await page.getByTestId("oidc-login-alice").click();
    await assertSignedIn(page, "Alice Operator");
    await page.close();
    const { movie, anime } = await titles(alice);
    const { request, profileId } = alice;
    const profiles = await rpc<{
      profiles: {
        profileId: string;
        playbackPreferences?: { streamSelectionMode?: string };
      }[];
    }>(request, "ProfileService/ListProfiles", {});
    expect(
      profiles.profiles.find((p) => p.profileId === profileId)
        ?.playbackPreferences?.streamSelectionMode,
    ).toBe("STREAM_SELECTION_MODE_ALWAYS_CHOOSE");
    const source = "http://e2e-fixtures:4000/source";
    async function stats() {
      const res = await request.get(source + "/stats");
      expect(res.ok()).toBeTruthy();
      const data = await res.json();
      expect(data.invalid).toBe(0);
      return data;
    }
    const call = <T>(method: string, data: object) =>
      rpc<T>(request, "PlaybackService/" + method, data);
    const input = { profileId, canonicalMediaId: movie, client };
    const start = await stats();
    expect(start.observation.delayedMovieProviders).toEqual([]);
    const now = Date.now();
    const { options } = await call<Options>("ListPlaybackOptions", input);
    const elapsed = Date.now() - now;
    const read = await stats();
    expect(read.observation.delayedMovieProviders).toEqual([
      "prowlarr",
      "torznab",
    ]);
    for (const provider of ["prowlarr", "torznab"]) {
      for (const field of ["search", "matched"]) {
        expect(
          read.gateway[provider][field] - (start.gateway[provider][field] ?? 0),
        ).toBeGreaterThan(0);
      }
    }
    expect(read.observation.sharedMovies - start.observation.sharedMovies).toBe(
      1,
    );
    expect(read.observation.overlaps).toBe(true);
    expect(read.observation.availableBefore).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(1450);
    expect(elapsed).toBeLessThan(2450);
    expect(options?.length).toBe(1);
    const shared = options![0];
    expect(shared.mergedIndexerIds.slice().sort()).toEqual([
      "indexer_prowlarr",
      "indexer_torznab",
    ]);
    expect(read.observation.availability - start.observation.availability).toBe(
      1,
    );
    expect(read.observation.candidates - start.observation.candidates).toBe(1);
    expect(read.opened).toBe(start.opened);
    expect(read.active).toBe(0);
    // Resolve with a new login through a different gateway and Core process.
    const resolved = await peer.request.post(
      "https://client-peer:8443/suyori.api.v1.PlaybackService/ResolvePlayback",
      { data: { ...input, preferredOptionId: shared.optionId } },
    );
    expect(resolved.status()).toBe(200);
    const session = await resolved.json();
    const playbackSessionId = session.primaryStream.sessionId;
    try {
      expect(session.selectedOptionId === shared.optionId).toBeTruthy();
      expect(
        session.primaryStream.streamUrl.startsWith("/media/streams/"),
      ).toBeTruthy();
      const bytes = await peer.request.get(
        new URL(session.primaryStream.streamUrl, "https://client-peer:8443")
          .href,
        {
          headers: { Range: "bytes=0-255" },
        },
      );
      expect(bytes.status()).toBe(206);
      expect(bytes.headers()["content-range"]).toMatch(
        /^bytes 0-255\/[1-9]\d+$/,
      );
      const head = await bytes.body();
      expect(head.length).toBe(256);
      expect(head.toString("ascii", 4, 8)).toBe("ftyp");
      const playing = await stats();
      // Liveness and capability checks may run between the two requests.
      expect(Object.keys(playing.gateway).sort()).toEqual(
        Object.keys(read.gateway).sort(),
      );
      for (const provider of Object.keys(read.gateway)) {
        for (const field of ["search", "matched"]) {
          expect(playing.gateway[provider][field] ?? 0).toBe(
            read.gateway[provider][field] ?? 0,
          );
        }
      }
      expect(playing.observation).toEqual(read.observation);
      expect(playing.active).toBe(1);
    } finally {
      const result = await call<{ released: boolean }>("StopPlaybackSession", {
        profileId,
        playbackSessionId,
      });
      expect(result.released).toBeTruthy();
    }
    const stopped = await stats();
    expect(stopped.active).toBe(0);
    expect(stopped.released - start.released).toBe(1);
    const bypass = await call<Options>("ListPlaybackOptions", {
      ...input,
      bypassDiscoveryCache: true,
    });
    expect(bypass.options?.length).toBe(1);
    const fresh = await stats();
    expect(fresh.observation.availability - read.observation.availability).toBe(
      1,
    );
    expect(fresh.gateway.prowlarr.search).toBeGreaterThan(
      read.gateway.prowlarr.search,
    );
    expect(fresh.gateway.torznab.search).toBeGreaterThan(
      read.gateway.torznab.search,
    );
    const release = (await details(alice, anime)).episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.episodeNumber === 2,
    )?.episodeRef;
    expect(!!release?.canonicalEpisodeId).toBeTruthy();
    const set = await call<Options>("ListPlaybackOptions", {
      profileId,
      canonicalMediaId: anime,
      canonicalEpisodeId: release?.canonicalEpisodeId,
      client: { ...client, platform: "TV" },
    });
    const reasons =
      set.trace?.decisions
        ?.filter((d) => d.outcome === "rejected")
        .map((d) => d.reason) || [];
    expect(set.options?.length).toBe(1);
    const pack = set.options![0];
    expect(pack.isSeasonPack).toBe(true);
    expect(pack.perEpisodeSizeBytes).toBe("2000000000");
    for (const tag of ["cam", "dv_only", "max_episode_size_bytes"])
      expect(
        reasons.some((r) => r.includes(tag)),
        tag,
      ).toBe(true);
    const final = await stats();
    expect(final.opened).toBe(stopped.opened);
    expect(
      final.observation.sameTitleReleases - fresh.observation.sameTitleReleases,
    ).toBe(2);
    const rejected =
      set.trace?.decisions?.filter(
        (d) => d.outcome === "rejected" && d.reason.includes("cam"),
      ) ?? [];
    expect(new Set(rejected.map((d) => d.candidateId)).size).toBe(2);

    // Strict season matching (M23 / v1.2.6): when resolving Season 1 Episode 8,
    // explicit wrong-season candidates (S02E08, 2nd Season - 08, S03E08) must be
    // rejected before availability checks while legitimate Season 1 candidates pass.
    const ep8 = (await details(alice, anime)).episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.episodeNumber === 8,
    )?.episodeRef;
    expect(!!ep8?.canonicalEpisodeId).toBeTruthy();
    const ep8Set = await call<Options>("ListPlaybackOptions", {
      profileId,
      canonicalMediaId: anime,
      canonicalEpisodeId: ep8?.canonicalEpisodeId,
      client: { ...client, platform: "TV" },
    });
    const ep8Titles = (ep8Set.options ?? []).map((o) => o.releaseTitle);
    expect(ep8Titles).toContain(
      "The.Tide.Almanac.S01E08.1080p.WEB-DL.H.264.AAC.mkv",
    );
    expect(
      ep8Titles.every(
        (t) =>
          !/S0[23]E08|2nd Season/i.test(t) &&
          t.startsWith("The.Tide.Almanac.S01"),
      ),
    ).toBe(true);
    const releaseMatchRejections =
      ep8Set.trace?.decisions?.filter(
        (d) => d.step === "release_match" && d.outcome === "rejected",
      ) ?? [];
    const season2Rejects = releaseMatchRejections.filter((d) =>
      d.reason.includes("release targets season 2, expected season 1"),
    );
    const season3Rejects = releaseMatchRejections.filter((d) =>
      d.reason.includes("release targets season 3, expected season 1"),
    );
    expect(new Set(season2Rejects.map((d) => d.candidateId)).size).toBe(2);
    expect(new Set(season3Rejects.map((d) => d.candidateId)).size).toBe(1);
    const afterEp8 = await stats();
    expect(afterEp8.observation.wrongSeasonChecked).toBe(0);
    expect(afterEp8.opened).toBe(final.opened);
  } finally {
    await peer.close();
    await alice.context.close();
  }
});
