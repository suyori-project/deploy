import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  assertHlsRevoked,
  fetchAndVerifyVodPlaylist,
  HLS_STREAM_PATH_RE,
  workerMetricValue,
} from "./hls";
import { sessions } from "./playback";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

const HLS_TRANSFORM_CLIENT = {
  platform: "web",
  playerEngine: "html5-video",
  directContainers: ["mp4", "hls"],
  videoCodecs: ["h264", "av1"],
  audioCodecs: ["aac", "opus"],
  subtitleFormats: ["ass", "webvtt"],
  supportedSubtitleRenderers: ["jassub", "webvtt"],
  supportsChapters: true,
  supportsEmbeddedFonts: true,
  supportsDirectRedirect: false,
  supportsCustomHeaders: false,
  supportsWebgpu: false,
  supportsToneMapping: false,
  hdrProfiles: ["HDR_PROFILE_SDR"],
  maxHeight: 1080,
  maxAudioChannels: 2,
  maxBitDepth: 8,
};

test("Profile self-preemption releases prior HLS transform session without capacity lockout and revokes relay siblings", async ({
  browser,
  request,
}) => {
  test.setTimeout(90_000);
  const ctx = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });

  const rpc = async (method: string, body: Record<string, unknown>) => {
    const resp = await ctx.request.post(`${origin}/suyori.api.v1.${method}`, {
      data: body,
    });
    expect(resp.status(), `${method} failed: ${await resp.text()}`).toBe(200);
    return resp.json();
  };

  let activeSessionId: string | null = null;
  let profileId = "";

  try {
    expect(await sessions(request)).toBe(0);
    const startsBefore = await workerMetricValue(
      request,
      'suyori_worker_operations_total{operation="start",outcome="success"}',
    );
    const rejectionsBefore = await workerMetricValue(
      request,
      'suyori_worker_capacity_rejections_total{pool="playback"}',
    );
    const stopsBefore = await workerMetricValue(
      request,
      'suyori_worker_operations_total{operation="stop",outcome="success"}',
    );

    const profiles = await rpc("ProfileService/ListProfiles", {});
    profileId = String(profiles.profiles[0].profileId);

    const library = await rpc("LibraryService/ListLibraryEntries", {
      profileId,
      includeMedia: true,
      page: { pageSize: 50 },
    });
    const frieren = (library.media ?? []).find(
      (m: { metadata?: { titles?: Array<{ value?: string }> } }) =>
        (m.metadata?.titles ?? []).some((t) =>
          String(t.value ?? "").includes("Frieren"),
        ),
    );
    expect(frieren?.ref?.canonicalId).toBeTruthy();
    const canonicalMediaId = String(frieren.ref.canonicalId);

    const media = await rpc("MediaService/GetMedia", {
      profileId,
      canonicalMediaId,
    });
    const episodes = (media.episodes ?? []) as Array<{
      episodeRef?: { canonicalEpisodeId?: string; episodeNumber?: number };
    }>;
    const ep2Id = episodes.find(
      (e) => Number(e.episodeRef?.episodeNumber) === 2,
    )?.episodeRef?.canonicalEpisodeId;
    const ep3Id = episodes.find(
      (e) => Number(e.episodeRef?.episodeNumber) === 3,
    )?.episodeRef?.canonicalEpisodeId;
    expect(ep2Id).toBeTruthy();
    expect(ep3Id).toBeTruthy();

    // 1. Resolve first dynamic VOD HLS transform (Episode 2 MKV) without stopping it.
    const first = await rpc("PlaybackService/ResolvePlayback", {
      profileId,
      canonicalMediaId,
      canonicalEpisodeId: ep2Id,
      client: HLS_TRANSFORM_CLIENT,
    });
    activeSessionId = String(first.primaryStream.sessionId);
    expect(first.primaryStream.container).toBe("hls");
    expect(first.primaryStream.deliveryMode).toBe("DELIVERY_MODE_LOSSLESS_REMUX");
    expect(first.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(first.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);

    const firstUrl = new URL(first.primaryStream.streamUrl, origin).href;
    const firstPlaylist = await fetchAndVerifyVodPlaylist(ctx.request, firstUrl);
    expect((await ctx.request.get(firstPlaylist.initUrl)).status()).toBe(200);
    expect((await ctx.request.get(firstPlaylist.segmentUrls[0])).status()).toBe(200);

    expect(
      await workerMetricValue(
        request,
        'suyori_worker_operations_total{operation="start",outcome="success"}',
      ),
    ).toBe(startsBefore + 1);
    expect(await sessions(request)).toBeLessThanOrEqual(1);
    expect(
      await workerMetricValue(request, 'suyori_worker_slots_in_use{pool="playback"}'),
    ).toBeLessThanOrEqual(1);

    // 2. Immediately resolve second transform (Episode 3) for the SAME profile WITHOUT
    //    stopping the first session — Core must self-preempt session 1 cleanly.
    const second = await rpc("PlaybackService/ResolvePlayback", {
      profileId,
      canonicalMediaId,
      canonicalEpisodeId: ep3Id,
      client: HLS_TRANSFORM_CLIENT,
    });
    const secondSessionId = String(second.primaryStream.sessionId);
    activeSessionId = secondSessionId;
    expect(secondSessionId).not.toBe(first.primaryStream.sessionId);
    expect(second.primaryStream.container).toBe("hls");
    expect(second.primaryStream.deliveryMode).toBe("DELIVERY_MODE_LOSSLESS_REMUX");
    expect(second.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(second.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);

    const decisions = (second.trace.decisions ?? []) as Array<{
      step?: string;
      outcome?: string;
    }>;
    expect(
      decisions.some(
        (d) => d.step === "profile_self_preemption" && d.outcome === "released",
      ),
      `Expected profile_self_preemption decision in trace: ${JSON.stringify(decisions)}`,
    ).toBe(true);

    // Worker must never exceed 1 playback slot, must record 0 capacity rejections,
    // and must increment stop success count on self-preemption of session 1.
    expect(
      await workerMetricValue(
        request,
        'suyori_worker_operations_total{operation="start",outcome="success"}',
      ),
    ).toBe(startsBefore + 2);
    expect(await sessions(request)).toBeLessThanOrEqual(1);
    expect(
      await workerMetricValue(request, 'suyori_worker_slots_in_use{pool="playback"}'),
    ).toBeLessThanOrEqual(1);
    expect(
      await workerMetricValue(
        request,
        'suyori_worker_capacity_rejections_total{pool="playback"}',
      ),
    ).toBe(rejectionsBefore);
    expect(
      await workerMetricValue(
        request,
        'suyori_worker_operations_total{operation="stop",outcome="success"}',
      ),
    ).toBeGreaterThanOrEqual(stopsBefore + 1);

    // Preempted session 1's playlist AND sibling segments must all be revoked (410/401).
    await assertHlsRevoked(ctx.request, [
      firstPlaylist.playlistUrl,
      firstPlaylist.initUrl,
      firstPlaylist.segmentUrls[0],
      firstPlaylist.segmentUrls[firstPlaylist.segmentUrls.length - 1],
    ]);

    // Active session 2's playlist, init.mp4, and >50% segment must serve 200 OK.
    const secondUrl = new URL(second.primaryStream.streamUrl, origin).href;
    const secondPlaylist = await fetchAndVerifyVodPlaylist(ctx.request, secondUrl);
    const initResp = await ctx.request.get(secondPlaylist.initUrl);
    expect(initResp.status()).toBe(200);
    expect((await initResp.body()).length).toBeGreaterThan(0);

    const lateSegmentUrl =
      secondPlaylist.segmentUrls[secondPlaylist.segmentUrls.length - 1];
    const lateResp = await ctx.request.get(lateSegmentUrl);
    expect(lateResp.status()).toBe(200);
    expect((await lateResp.body()).length).toBeGreaterThan(0);

    // 3. Explicit StopPlaybackSession releases session 2 and revokes its playlist & siblings.
    const stopped = await rpc("PlaybackService/StopPlaybackSession", {
      profileId,
      playbackSessionId: secondSessionId,
    });
    expect(stopped.released).toBe(true);
    activeSessionId = null;

    await expect.poll(() => sessions(request)).toBe(0);
    expect(
      await workerMetricValue(request, 'suyori_worker_slots_in_use{pool="playback"}'),
    ).toBe(0);
    await assertHlsRevoked(ctx.request, [
      secondPlaylist.playlistUrl,
      secondPlaylist.initUrl,
      secondPlaylist.segmentUrls[0],
      lateSegmentUrl,
    ]);
  } finally {
    if (activeSessionId && profileId) {
      await ctx.request
        .post(`${origin}/suyori.api.v1.PlaybackService/StopPlaybackSession`, {
          data: { profileId, playbackSessionId: activeSessionId },
        })
        .catch(() => {});
    }
    await ctx.close();
  }
});
