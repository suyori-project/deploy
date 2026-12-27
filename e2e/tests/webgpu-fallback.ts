import path from "node:path";
import { expect, type APIRequestContext, type Browser } from "@playwright/test";
import {
  assertHlsRevoked,
  fetchAndVerifyHlsPlaylist,
  HLS_STREAM_PATH_RE,
  watchHlsStreamResponses,
} from "./hls";
import { chooseCaption, frames, seek, sessions, waitForVideo } from "./playback";
import { assertSignedIn, exitPlayer, openTitleDetails, revealHud } from "./ui";
import { relayBytesRelayed, workerCounts } from "./webgpu-helpers";

/**
 * Verifies forced dynamic VOD HLS FFmpeg fallback when WebGPU is unavailable:
 * - HTML5-only Chromium resolves through worker-ffmpeg via media-relay as dynamic VOD HLS.
 * - Full finite VOD duration is immediately available (never Infinity / --:--).
 * - Embedded ASS subtitle & font assets recover from transient 503 Retry-After.
 * - On-demand random seek past 50% of the 120s episode succeeds with zero 401/403/500
 *   segment errors and real frame advancement.
 * - StopPlaybackSession revokes both the playlist and sibling init/media segments (410/401).
 */
export async function verifyForcedFfmpegFallback(
  browser: Browser,
  request: APIRequestContext,
  origin: string,
  stateDir: string,
): Promise<void> {
  const fallbackCtx = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    storageState: path.join(stateDir, "alice-state.json"),
  });
  await fallbackCtx.addInitScript(() => {
    Object.defineProperty(navigator, "gpu", {
      value: undefined,
      configurable: true,
    });
  });
  const fallbackPage = await fallbackCtx.newPage();
  const streamWatcher = watchHlsStreamResponses(fallbackPage);
  const fallbackExternal: string[] = [];
  const fallbackPageErrors: string[] = [];
  let watchingFallback = false;
  let injectedAsset503 = 0;
  let succeededAssets = 0;

  fallbackPage.on("pageerror", () =>
    fallbackPageErrors.push("uncaught exception"),
  );
  fallbackPage.on("request", (req) => {
    const url = req.url();
    if (url.startsWith("blob:") || url.startsWith("data:")) return;
    const parsed = new URL(url);
    const isMetadataArtwork = parsed.pathname.startsWith("/metadata/art/");
    if (watchingFallback && parsed.origin !== origin && !isMetadataArtwork) {
      fallbackExternal.push(url);
    }
  });
  fallbackPage.on("response", (res) => {
    const pathname = new URL(res.url()).pathname;
    if (pathname.startsWith("/media/assets/") && res.status() === 200) {
      succeededAssets += 1;
    }
  });

  await fallbackPage.route("**/media/assets/**", async (route) => {
    if (injectedAsset503 === 0) {
      injectedAsset503 += 1;
      await route.fulfill({
        status: 503,
        headers: {
          "Retry-After": "1",
          "Cache-Control": "no-store",
          "Access-Control-Expose-Headers": "Retry-After",
        },
        body: "",
      });
      return;
    }
    await route.continue();
  });

  try {
    const beforeFallback = await workerCounts(request);
    const relayBytesBefore = await relayBytesRelayed(request);

    await fallbackPage.goto(origin, { waitUntil: "networkidle" });
    await assertSignedIn(fallbackPage, "Alice Operator");
    const frierenCard = fallbackPage
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(fallbackPage, frierenCard);

    const resolving = fallbackPage.waitForResponse((r) =>
      r.url().endsWith("/ResolvePlayback"),
    );
    watchingFallback = true;
    await fallbackPage.getByTestId("detail-play-button").click();
    const resp = await resolving;
    expect(resp.status()).toBe(200);
    const reqPayload = resp.request().postDataJSON();
    expect(reqPayload.client.supportsWebgpu).toBe(false);
    expect(reqPayload.client.playerEngine).toBe("html5-video");
    expect(reqPayload.client.directContainers).toContain("hls");

    const resolved = await resp.json();
    expect(resolved.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(resolved.primaryStream.deliveryMode).toMatch(
      /^DELIVERY_MODE_(LOSSLESS_REMUX|AUDIO_TRANSCODE|VIDEO_TRANSCODE)$/,
    );
    expect(resolved.primaryStream.container).toBe("hls");
    expect(resolved.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);
    const assTrack = (resolved.subtitles ?? []).find(
      (s: { format?: string; url?: string }) => s.format === "ass",
    );
    expect(assTrack?.url?.startsWith("/media/assets/")).toBe(true);
    expect(
      (resolved.fontUrls ?? []).some((u: string) =>
        u.startsWith("/media/assets/"),
      ),
    ).toBe(true);

    const video = await waitForVideo(fallbackPage);
    expect(await sessions(request)).toBeLessThanOrEqual(1);

    const streamHref = new URL(resolved.primaryStream.streamUrl, origin).href;
    const playlist = await fetchAndVerifyHlsPlaylist(
      fallbackCtx.request,
      streamHref,
      { audioIndices: [0] },
    );
    expect(playlist.isMaster).toBe(true);
    expect(playlist.master?.audioRenditions).toHaveLength(2);
    expect(playlist.videoPlaylist.segments.length).toBeGreaterThanOrEqual(25);
    expect(playlist.totalDuration).toBeGreaterThanOrEqual(115);
    expect(playlist.totalDuration).toBeLessThanOrEqual(125);

    // Immediate full finite VOD duration on <video> and HUD (never Infinity or --:--).
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) =>
            Number.isFinite(el.duration) &&
            el.duration >= 115 &&
            el.duration <= 125 &&
            el.seekable.length > 0 &&
            el.seekable.end(el.seekable.length - 1) >= 115,
        ),
      )
      .toBe(true);
    await revealHud(fallbackPage);
    const hudTime =
      (await fallbackPage.getByTestId("player-time").textContent()) ?? "";
    expect(hudTime).not.toContain("--:--");
    expect(hudTime).toMatch(/01:5[5-9]|02:0[0-5]/);

    await frames(video);

    await chooseCaption(fallbackPage, /English Styled ASS|ASS/i);
    await expect(
      fallbackPage.locator('[data-testid="ass-overlay"]'),
    ).toBeVisible({ timeout: 20_000 });
    expect(injectedAsset503).toBe(1);
    expect(succeededAssets).toBeGreaterThanOrEqual(1);

    // Verify immediate random on-demand seek past 50% of the 120s episode.
    // If Alice resumed past 50s from the prior WebGPU step, seek near 18s first
    // and then jump past 70% (88s) so we guarantee a large cross-segment seek.
    const currentBeforeSeek = await video.evaluate(
      (el: HTMLVideoElement) => el.currentTime,
    );
    const seekTarget = currentBeforeSeek >= 50 ? 88 : 72;
    if (currentBeforeSeek >= 50) {
      await seek(video, 18, 30_000);
    }
    await seek(video, seekTarget, 30_000);
    await frames(video);
    expect(
      await video.evaluate((el: HTMLVideoElement) => el.currentTime),
    ).toBeGreaterThan(seekTarget + 0.4);
    expect(await sessions(request)).toBeLessThanOrEqual(1);

    streamWatcher.assertHealthy();
    streamWatcher.stop();

    const afterFallback = await workerCounts(request);
    expect(afterFallback.transforms).toBe(beforeFallback.transforms + 1);
    expect(await relayBytesRelayed(request)).toBeGreaterThan(relayBytesBefore);
    expect(fallbackExternal).toEqual([]);
    expect(fallbackPageErrors).toEqual([]);

    await exitPlayer(fallbackPage);
    await expect.poll(() => sessions(request)).toBe(0);

    const midVideoSegmentUrl =
      playlist.videoPlaylist.segmentUrls[
        Math.floor(playlist.videoPlaylist.segmentUrls.length * 0.6)
      ];
    const audio0 = playlist.audioPlaylists[0];
    await assertHlsRevoked(fallbackCtx.request, [
      playlist.playlistUrl,
      playlist.videoPlaylist.playlistUrl,
      playlist.videoPlaylist.initUrl,
      playlist.videoPlaylist.segmentUrls[0],
      midVideoSegmentUrl,
      audio0.playlistUrl,
      audio0.initUrl,
      audio0.segmentUrls[0],
    ]);
  } finally {
    streamWatcher.stop();
    await fallbackCtx.close();
  }
}
