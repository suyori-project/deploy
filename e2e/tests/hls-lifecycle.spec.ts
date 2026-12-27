import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  assertHlsRevoked,
  fetchAndVerifyHlsPlaylist,
  HLS_STREAM_PATH_RE,
  watchHlsStreamResponses,
  workerMetricValue,
} from "./hls";
import { frames, seek, sessions, waitForVideo, watchErrors } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openEpisodeVersionsModal,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";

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

type PlaybackPreferencesPayload = {
  preferredAudioLanguages?: string[];
  preferredSubtitleLanguages?: string[];
  autoSkipIntro?: boolean;
  autoSkipOutro?: boolean;
  preferOriginalAudio?: boolean;
  presencePluginId?: string;
  streamSelectionMode?: string;
};

async function updateProfileAudioPreferences(
  api: APIRequestContext,
  profileId: string,
  base: PlaybackPreferencesPayload,
  preferredAudioLanguages: string[],
): Promise<void> {
  const resp = await api.post(
    `${origin}/suyori.api.v1.ProfileService/UpdatePlaybackPreferences`,
    {
      data: {
        profileId,
        preferences: {
          preferredAudioLanguages,
          preferredSubtitleLanguages: base.preferredSubtitleLanguages ?? [],
          autoSkipIntro: Boolean(base.autoSkipIntro),
          autoSkipOutro: Boolean(base.autoSkipOutro),
          preferOriginalAudio: Boolean(base.preferOriginalAudio),
          ...(base.presencePluginId
            ? { presencePluginId: base.presencePluginId }
            : {}),
          ...(base.streamSelectionMode
            ? { streamSelectionMode: base.streamSelectionMode }
            : {}),
        },
      },
    },
  );
  expect(
    resp.status(),
    `UpdatePlaybackPreferences failed: ${await resp.text()}`,
  ).toBe(200);
  const body = await resp.json();
  expect(body.profile?.playbackPreferences?.preferredAudioLanguages ?? []).toEqual(
    preferredAudioLanguages,
  );
}

async function launchEpisode3DualAudioHls(page: Page) {
  const profilesLoaded = page.waitForResponse(
    (res) => res.url().endsWith("/ListProfiles") && res.status() === 200,
  );
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await profilesLoaded;
  await assertSignedIn(page, "Alice Operator");
  const card = page
    .getByTestId("media-card")
    .filter({ hasText: "Frieren: Beyond Journey's End" })
    .first();
  await openTitleDetails(page, card);

  const ep3Card = page.locator(
    '[data-testid="episode-button"][data-episode-number="3"]',
  );
  const { dialog } = await openEpisodeVersionsModal(page, ep3Card);
  const fromStartBtn = dialog.getByRole("button", { name: "From the start" });
  if (await fromStartBtn.isVisible()) {
    await fromStartBtn.click();
    await expect(fromStartBtn).toHaveAttribute("aria-pressed", "true");
  }

  const resolving = page.waitForResponse((res) =>
    res.url().endsWith("/ResolvePlayback"),
  );
  await dialog
    .getByTestId("stream-option-row")
    .filter({ hasText: "360p" })
    .first()
    .click();

  const response = await resolving;
  expect(response.status()).toBe(200);
  const reqClient = response.request().postDataJSON().client;
  expect(reqClient.supportsWebgpu).toBe(false);
  expect(reqClient.playerEngine).toBe("html5-video");
  expect(reqClient.directContainers).toContain("hls");
  expect(reqClient.directContainers).not.toContain("webm");
  expect(reqClient.directContainers).not.toContain("mkv");

  const resolved = await response.json();
  expect(resolved.primaryStream.deliveryMode).toBe(
    "DELIVERY_MODE_LOSSLESS_REMUX",
  );
  expect(resolved.primaryStream.container).toBe("hls");
  expect(resolved.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);
  expect(resolved.trace.transformWorkerPluginId).toBe("worker_ffmpeg");

  return {
    streamUrl: new URL(resolved.primaryStream.streamUrl, origin).href,
    sessionId: String(resolved.primaryStream.sessionId),
  };
}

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

    // 1. Resolve first dynamic VOD HLS transform (Episode 2 single-audio MKV) without stopping it.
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
    const firstPlaylist = await fetchAndVerifyHlsPlaylist(ctx.request, firstUrl);
    expect(firstPlaylist.isMaster).toBe(false);
    expect((await ctx.request.get(firstPlaylist.videoPlaylist.initUrl)).status()).toBe(200);
    expect((await ctx.request.get(firstPlaylist.videoPlaylist.segmentUrls[0])).status()).toBe(200);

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

    // 2. Immediately resolve second transform (Episode 3 dual-audio MKV) for the SAME profile
    //    WITHOUT stopping the first session — Core must self-preempt session 1 cleanly.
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
      firstPlaylist.videoPlaylist.initUrl,
      firstPlaylist.videoPlaylist.segmentUrls[0],
      firstPlaylist.videoPlaylist.segmentUrls[
        firstPlaylist.videoPlaylist.segmentUrls.length - 1
      ],
    ]);

    // Active session 2 (Episode 3 dual-audio MKV) must serve an RFC 8216 Master Playlist
    // listing audio_0.m3u8 (ja, DEFAULT=YES), audio_1.m3u8 (en, DEFAULT=NO), and video.m3u8.
    const secondUrl = new URL(second.primaryStream.streamUrl, origin).href;
    const secondPlaylist = await fetchAndVerifyHlsPlaylist(
      ctx.request,
      secondUrl,
      { audioIndices: [1] },
    );
    expect(secondPlaylist.isMaster).toBe(true);
    expect(secondPlaylist.master?.audioRenditions).toHaveLength(2);
    const jaRendition = secondPlaylist.master?.audioRenditions.find(
      (r) => r.index === 0,
    );
    const enRendition = secondPlaylist.master?.audioRenditions.find(
      (r) => r.index === 1,
    );
    expect(jaRendition).toMatchObject({
      uri: "audio_0.m3u8",
      language: "ja",
      name: "Japanese",
      isDefault: true,
    });
    expect(enRendition).toMatchObject({
      uri: "audio_1.m3u8",
      language: "en",
      name: "English",
      isDefault: false,
    });

    const videoInitResp = await ctx.request.get(
      secondPlaylist.videoPlaylist.initUrl,
    );
    expect(videoInitResp.status()).toBe(200);
    expect((await videoInitResp.body()).length).toBeGreaterThan(0);

    const lateVideoSegmentUrl =
      secondPlaylist.videoPlaylist.segmentUrls[
        secondPlaylist.videoPlaylist.segmentUrls.length - 1
      ];
    const lateVideoResp = await ctx.request.get(lateVideoSegmentUrl);
    expect(lateVideoResp.status()).toBe(200);
    expect((await lateVideoResp.body()).length).toBeGreaterThan(0);

    const audio1Playlist = secondPlaylist.audioPlaylists.find(
      (a) => a.index === 1,
    );
    expect(audio1Playlist).toBeTruthy();
    const audio1InitResp = await ctx.request.get(audio1Playlist!.initUrl);
    expect(audio1InitResp.status()).toBe(200);
    expect((await audio1InitResp.body()).length).toBeGreaterThan(0);

    const lateAudio1SegmentUrl =
      audio1Playlist!.segmentUrls[audio1Playlist!.segmentUrls.length - 1];
    const lateAudio1Resp = await ctx.request.get(lateAudio1SegmentUrl);
    expect(lateAudio1Resp.status()).toBe(200);
    expect((await lateAudio1Resp.body()).length).toBeGreaterThan(0);

    // 3. Explicit StopPlaybackSession releases session 2 and revokes master, variant playlists,
    //    demuxed video/audio inits, and late media segments.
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
      secondPlaylist.videoPlaylist.playlistUrl,
      jaRendition!.playlistUrl,
      audio1Playlist!.playlistUrl,
      secondPlaylist.videoPlaylist.initUrl,
      audio1Playlist!.initUrl,
      secondPlaylist.videoPlaylist.segmentUrls[0],
      lateVideoSegmentUrl,
      audio1Playlist!.segmentUrls[0],
      lateAudio1SegmentUrl,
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

test("Multi-audio VOD HLS honors profile preferredAudioLanguages before startLoad and switches audio tracks cleanly in browser", async ({
  browser,
  request,
}) => {
  test.setTimeout(180_000);
  const ctx = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", {
      value: undefined,
      configurable: true,
    });
    const origCanPlayType = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (type: string) {
      if (/webm/i.test(type)) return "";
      return origCanPlayType.call(this, type);
    };
  });

  let profileId = "";
  let originalPrefs: PlaybackPreferencesPayload | null = null;

  try {
    expect(await sessions(request)).toBe(0);
    const profilesResp = await ctx.request.post(
      `${origin}/suyori.api.v1.ProfileService/ListProfiles`,
      { data: {} },
    );
    expect(profilesResp.status()).toBe(200);
    const primaryProfile = (await profilesResp.json()).profiles[0];
    profileId = String(primaryProfile.profileId);
    originalPrefs = (primaryProfile.playbackPreferences ??
      {}) as PlaybackPreferencesPayload;

    // Phase 1: Set profile preferredAudioLanguages = ["en", "ja"] to override Episode 3's
    // manifest DEFAULT=YES track (audio_0 = Japanese) and pre-select audio_1 (English)
    // before hls.startLoad() with ZERO fetches of audio_0.
    await updateProfileAudioPreferences(ctx.request, profileId, originalPrefs, [
      "en",
      "ja",
    ]);

    const page = await ctx.newPage();
    const errors = watchErrors(page);
    const phase1Watcher = watchHlsStreamResponses(page);

    const phase1 = await launchEpisode3DualAudioHls(page);
    const video = await waitForVideo(page);
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      if (el.paused) await el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0.5);
    await frames(video);

    // Pause cleanly while inspecting startup audio requests and switching tracks.
    await video.evaluate((el: HTMLVideoElement) => {
      el.pause();
      el.muted = true;
    });

    await toggleStatsForNerds(page, true);
    await expect(page.getByTestId("stats-renderer")).toContainText("HLS.js (MSE)");
    await toggleStatsForNerds(page, false);

    phase1Watcher.assertHealthy();
    expect(phase1Watcher.seenVideoPlaylist()).toBe(true);
    expect(phase1Watcher.seenVideoInit()).toBe(true);
    expect(phase1Watcher.seenVideoSegmentCount()).toBeGreaterThanOrEqual(1);

    const enInitial = phase1Watcher.okAudioTrack(1);
    expect(enInitial.playlist, "Expected 200 OK for audio_1.m3u8 (English)").toBe(
      true,
    );
    expect(enInitial.init, "Expected 200 OK for init_a1.mp4 (English)").toBe(
      true,
    );
    expect(
      enInitial.segmentCount,
      "Expected at least one 200 OK seg_a1_*.m4s fetch",
    ).toBeGreaterThanOrEqual(1);
    expect(
      phase1Watcher.requestedAudioUrls(0),
      "audio_0 (Japanese) must never be requested before manual switch when preferredAudioLanguages=['en','ja']",
    ).toEqual([]);

    // Open Track Picker -> Audio tab, confirm Japanese & English listed with English active,
    // then switch to Japanese.
    await revealHud(page);
    await page.getByTestId("player-tracks-button").click();
    const popover = page.getByTestId("track-picker-popover");
    await expect(popover).toBeVisible();
    await popover.getByRole("tab", { name: "Audio" }).click();

    const jaOption = popover
      .locator("button.popover-item")
      .filter({ hasText: "Japanese" });
    const enOption = popover
      .locator("button.popover-item")
      .filter({ hasText: "English" });
    await expect(jaOption).toBeVisible();
    await expect(enOption).toBeVisible();
    await expect(enOption).toHaveClass(/\bactive\b/);
    await expect(jaOption).not.toHaveClass(/\bactive\b/);

    await jaOption.click();
    await expect(jaOption).toHaveClass(/\bactive\b/);
    await expect(enOption).not.toHaveClass(/\bactive\b/);
    await popover.getByRole("button", { name: "Close tracks" }).click();
    await expect(popover).toHaveCount(0);

    // Resume playback and confirm audio_0 (Japanese) playlist, init, and segments load 200 OK
    // and playback advances smoothly without stalling.
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      if (el.paused) await el.play();
    });
    await expect
      .poll(
        () => {
          const ja = phase1Watcher.okAudioTrack(0);
          return ja.playlist && ja.init && ja.segmentCount >= 1;
        },
        {
          timeout: 15_000,
          message:
            "Expected audio_0.m3u8, init_a0.mp4, and seg_a0_*.m4s to return 200 OK after switching to Japanese",
        },
      )
      .toBe(true);
    await frames(video);

    // Seek to ~9s on the switched Japanese audio rendition and verify smooth post-seek playback.
    await seek(video, 9);
    await frames(video);
    const postSeekTime = await video.evaluate(
      (el: HTMLVideoElement) => el.currentTime,
    );
    expect(postSeekTime).toBeGreaterThan(9.4);
    expect(postSeekTime).toBeLessThan(14.0);

    // Switch back to English in Track Picker and verify smooth continued playback.
    await revealHud(page);
    await page.getByTestId("player-tracks-button").click();
    await expect(popover).toBeVisible();
    await popover.getByRole("tab", { name: "Audio" }).click();
    await expect(jaOption).toHaveClass(/\bactive\b/);
    await enOption.click();
    await expect(enOption).toHaveClass(/\bactive\b/);
    await expect(jaOption).not.toHaveClass(/\bactive\b/);
    await popover.getByRole("button", { name: "Close tracks" }).click();
    await expect(popover).toHaveCount(0);
    await frames(video);

    phase1Watcher.assertHealthy();
    const phase1Playlist = await fetchAndVerifyHlsPlaylist(
      ctx.request,
      phase1.streamUrl,
    );
    phase1Watcher.stop();

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    await assertHlsRevoked(ctx.request, [
      phase1Playlist.playlistUrl,
      phase1Playlist.videoPlaylist.playlistUrl,
      phase1Playlist.videoPlaylist.initUrl,
      phase1Playlist.videoPlaylist.segmentUrls[0],
      ...phase1Playlist.audioPlaylists.flatMap((a) => [
        a.playlistUrl,
        a.initUrl,
        a.segmentUrls[0],
      ]),
    ]);

    // Phase 2: Set profile preferredAudioLanguages = ["ja", "en"] and verify startup selects
    // Japanese (audio_0) with ZERO requests for English (audio_1).
    await updateProfileAudioPreferences(ctx.request, profileId, originalPrefs, [
      "ja",
      "en",
    ]);

    const phase2Watcher = watchHlsStreamResponses(page);
    const phase2 = await launchEpisode3DualAudioHls(page);
    const video2 = await waitForVideo(page);
    await video2.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      if (el.paused) await el.play();
    });
    await expect
      .poll(() => video2.evaluate((el: HTMLVideoElement) => el.currentTime), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0.5);
    await frames(video2);

    phase2Watcher.assertHealthy();
    const jaInitial = phase2Watcher.okAudioTrack(0);
    expect(jaInitial.playlist).toBe(true);
    expect(jaInitial.init).toBe(true);
    expect(jaInitial.segmentCount).toBeGreaterThanOrEqual(1);
    expect(
      phase2Watcher.requestedAudioUrls(1),
      "audio_1 (English) must never be requested when preferredAudioLanguages=['ja','en']",
    ).toEqual([]);

    await revealHud(page);
    await page.getByTestId("player-tracks-button").click();
    await expect(popover).toBeVisible();
    await popover.getByRole("tab", { name: "Audio" }).click();
    await expect(jaOption).toHaveClass(/\bactive\b/);
    await expect(enOption).not.toHaveClass(/\bactive\b/);
    await popover.getByRole("button", { name: "Close tracks" }).click();
    await expect(popover).toHaveCount(0);

    const phase2Playlist = await fetchAndVerifyHlsPlaylist(
      ctx.request,
      phase2.streamUrl,
      { audioIndices: [0] },
    );
    phase2Watcher.stop();

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    await assertHlsRevoked(ctx.request, [
      phase2Playlist.playlistUrl,
      phase2Playlist.videoPlaylist.playlistUrl,
      phase2Playlist.videoPlaylist.initUrl,
      phase2Playlist.videoPlaylist.segmentUrls[0],
      phase2Playlist.audioPlaylists[0].playlistUrl,
      phase2Playlist.audioPlaylists[0].initUrl,
      phase2Playlist.audioPlaylists[0].segmentUrls[0],
    ]);

    expect(errors).toEqual([]);
  } finally {
    if (profileId && originalPrefs) {
      await updateProfileAudioPreferences(
        ctx.request,
        profileId,
        originalPrefs,
        originalPrefs.preferredAudioLanguages ?? [],
      ).catch(() => {});
    }
    await ctx.close();
  }
});
