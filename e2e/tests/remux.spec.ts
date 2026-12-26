import {
  chapters as seekChapters,
  preview as previewTimeline,
} from "./chapters";
import path from "node:path";
import { expect, firefox, test } from "@playwright/test";
import {
  assertHlsRevoked,
  fetchAndVerifyVodPlaylist,
  HLS_STREAM_PATH_RE,
  watchHlsStreamResponses,
  workerMetricValue,
} from "./hls";
import {
  frames,
  seek,
  sessions,
  styledSubtitles,
  waitForVideo,
  watchErrors,
} from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

// Restrict the browser itself (disable WebM). Keep application capability detection
// and all playback requests intact, verifying dynamic VOD HLS remux through media-relay.
test("Firefox decodes and seeks dynamic VOD HLS remux through media-relay and revokes all siblings on stop", async ({
  request,
}) => {
  const browser = await firefox.launch({
    firefoxUserPrefs: {
      "media.webm.enabled": false,
      "media.mediasource.webm.enabled": false,
      "media.autoplay.default": 0,
      "dom.securecontext.allowlist": "client-web",
      "security.mixed_content.upgrade_display_content": false,
    },
  });
  try {
    expect(await sessions(request)).toBe(0);
    const startsBefore = await workerMetricValue(
      request,
      'suyori_worker_operations_total{operation="start",outcome="success"}',
    );
    const stopsBefore = await workerMetricValue(
      request,
      'suyori_worker_operations_total{operation="stop",outcome="success"}',
    );
    const ctx = await browser.newContext({
      storageState: path.join(state, "alice-state.json"),
    });
    const page = await ctx.newPage();
    const errors = watchErrors(page);
    const streamWatcher = watchHlsStreamResponses(page);
    await page.goto(origin);
    await assertSignedIn(page, "Alice Operator");
    const card = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, card);

    const opening = page.waitForResponse((res) =>
      res.url().endsWith("/ResolvePlayback"),
    );
    await page.getByTestId("detail-play-button").click();
    const response = await opening;
    const { directContainers } = response.request().postDataJSON().client;
    expect(directContainers).toContain("mp4");
    expect(directContainers).toContain("hls");
    expect(directContainers).not.toContain("webm");
    expect(response.status()).toBe(200);
    const resolved = await response.json();
    const {
      primaryStream: stream,
      trace,
      chapters,
      subtitles,
      fontUrls,
      trickplay,
    } = resolved;
    expect(stream.deliveryMode).toBe("DELIVERY_MODE_LOSSLESS_REMUX");
    expect(trace.selectedMode).toBe(stream.deliveryMode);
    expect(trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(stream.container).toBe("hls");
    expect(stream.streamUrl).toMatch(HLS_STREAM_PATH_RE);

    const player = await waitForVideo(page);
    // Pause while inspecting VOD playlist, duration, and decoupled sidecar assets
    // so the 16s clip cannot play to `ended` and tear down the session mid-test.
    await player.evaluate((video: HTMLVideoElement) => {
      video.pause();
      video.muted = true;
    });
    // Worker frees compute permits once a fast VOD remux finishes caching while
    // retaining HLS segments until StopPlaybackSession.
    expect(await sessions(request)).toBeLessThanOrEqual(1);
    expect(
      await workerMetricValue(
        request,
        'suyori_worker_operations_total{operation="start",outcome="success"}',
      ),
    ).toBe(startsBefore + 1);

    const url = new URL(stream.streamUrl, origin);
    expect(url.origin === origin && HLS_STREAM_PATH_RE.test(url.pathname)).toBe(
      true,
    );
    const playlist = await fetchAndVerifyVodPlaylist(ctx.request, url.href);
    expect(Math.abs(playlist.totalDuration - 16)).toBeLessThan(0.5);

    // Immediate full finite VOD duration (NOT Infinity / --:--).
    await expect
      .poll(() =>
        player.evaluate((video: HTMLVideoElement) => {
          const { duration, seekable } = video;
          return (
            Number.isFinite(duration) &&
            Math.abs(duration - 16) < 0.5 &&
            seekable.length > 0 &&
            seekable.end(seekable.length - 1) >= 15.5
          );
        }),
      )
      .toBe(true);
    await revealHud(page);
    const timeText = (await page.getByTestId("player-time").textContent()) ?? "";
    expect(timeText).not.toContain("--:--");
    expect(timeText).toMatch(/00:1[56]/);

    await toggleStatsForNerds(page, true);
    await expect(page.getByTestId("stats-renderer")).toContainText("HLS.js (MSE)");
    await toggleStatsForNerds(page, false);

    expect(
      chapters.map((c: { startSeconds?: number }) =>
        Math.round(c.startSeconds || 0),
      ),
    ).toEqual([0, 7]);
    const styled = subtitles.find(
      (sub: { format: string }) => sub.format === "ass",
    );
    expect(Boolean(styled?.url && styled.fontUrls.includes(fontUrls[0]))).toBe(
      true,
    );
    const assets = [
      styled.url,
      fontUrls[0],
      trickplay.vttUrl,
      trickplay.spriteUrls[0],
    ].map((asset) => new URL(asset, origin).href);
    for (const asset of assets) {
      const target = new URL(asset);
      expect(
        target.origin === origin && target.pathname.startsWith("/media/assets/"),
      ).toBe(true);
    }
    const subtitle = await ctx.request.get(assets[0]);
    expect(subtitle.status()).toBe(200);
    expect((await subtitle.text()).includes("A second sunrise")).toBe(true);
    const font = await ctx.request.get(assets[1]);
    expect(font.status()).toBe(200);
    expect((await font.body()).readUInt32BE(0)).toBe(0x00010000);
    await expect
      .poll(async () => {
        const result = await ctx.request.get(assets[2]);
        return result.ok() && (await result.text()).includes("#xywh=");
      })
      .toBe(true);
    const preview = await ctx.request.get(assets[3]);
    expect((await preview.body()).readUInt16BE(0)).toBe(0xffd8);

    await frames(player);
    await styledSubtitles(page, player);
    await seekChapters(page, player);
    await previewTimeline(page);

    // Immediate random seek past 50% of the 16s episode (9s = 56%) with real frame advancement.
    await seek(player, 9);
    await frames(player);
    expect(
      await player.evaluate((video: HTMLVideoElement) => video.currentTime),
    ).toBeGreaterThan(9.4);
    streamWatcher.assertHealthy();
    streamWatcher.stop();

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    await expect
      .poll(() =>
        workerMetricValue(
          request,
          'suyori_worker_operations_total{operation="stop",outcome="success"}',
        ),
      )
      .toBeGreaterThanOrEqual(stopsBefore + 1);
    await assertHlsRevoked(ctx.request, [
      playlist.playlistUrl,
      playlist.initUrl,
      playlist.segmentUrls[0],
      playlist.segmentUrls[playlist.segmentUrls.length - 1],
    ]);
    for (const asset of assets) {
      expect([401, 404, 410]).toContain((await ctx.request.get(asset)).status());
    }
    expect(errors).toEqual([]);
    await ctx.close();
  } finally {
    await browser.close();
  }
});
