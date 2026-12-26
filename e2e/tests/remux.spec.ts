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
  chooseCaption,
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
test("Firefox decodes and seeks dynamic VOD HLS remux through media-relay, preserves mid-episode resume across reload, and revokes all siblings on stop", async ({
  request,
}) => {
  test.setTimeout(150_000);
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
    const progressiveSubtitle = await ctx.request.get(assets[0], {
      headers: { "X-Suyori-Subtitle-Progressive": "1" },
    });
    expect(progressiveSubtitle.status()).toBe(200);
    const progressiveComplete = (
      progressiveSubtitle.headers()["x-suyori-subtitle-complete"] ?? ""
    )
      .trim()
      .toLowerCase();
    expect(["true", "false"]).toContain(progressiveComplete);
    const progressiveText = await progressiveSubtitle.text();
    expect(progressiveText).toContain("[Script Info]");
    expect(progressiveText).toContain("[Events]");
    expect(progressiveText).toContain("Dialogue:");

    const subtitle = await ctx.request.get(assets[0]);
    expect(subtitle.status()).toBe(200);
    expect(
      (subtitle.headers()["x-suyori-subtitle-complete"] ?? "")
        .trim()
        .toLowerCase(),
    ).toBe("true");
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

    // Immediate random seek past 50% of the 16s episode (11.1s = 69%, above the
    // >10s client resume threshold and below the 85% auto-watch completion ratio)
    // with real frame advancement and confirmed progress persistence.
    const savedProgress = page.waitForResponse(
      (res) =>
        res.url().endsWith("/ReportPlaybackProgress") &&
        res.status() === 200 &&
        Number(res.request().postDataJSON()?.positionSeconds ?? 0) >= 11.0 &&
        Number(res.request().postDataJSON()?.positionSeconds ?? 0) < 13.5,
    );
    await seek(player, 11.1);
    await frames(player);
    const savedTime = await player.evaluate(
      (video: HTMLVideoElement) => video.currentTime,
    );
    expect(savedTime).toBeGreaterThan(11.5);
    expect(savedTime).toBeLessThan(13.5);
    await savedProgress;
    streamWatcher.assertHealthy();
    streamWatcher.stop();

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    const stopsAfterFirst = stopsBefore + 1;
    await expect
      .poll(() =>
        workerMetricValue(
          request,
          'suyori_worker_operations_total{operation="stop",outcome="success"}',
        ),
      )
      .toBeGreaterThanOrEqual(stopsAfterFirst);
    await assertHlsRevoked(ctx.request, [
      playlist.playlistUrl,
      playlist.initUrl,
      playlist.segmentUrls[0],
      playlist.segmentUrls[playlist.segmentUrls.length - 1],
    ]);
    for (const asset of assets) {
      expect([401, 404, 410]).toContain((await ctx.request.get(asset)).status());
    }

    // Clear sessionStorage and reload the page so saved resume must come from
    // Core's persisted playback progress across reload in real Firefox HLS mode.
    await page.evaluate(() => window.sessionStorage.clear());
    await page.reload();
    await assertSignedIn(page, "Alice Operator");
    const reloadedCard = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, reloadedCard);

    const resumeStreamWatcher = watchHlsStreamResponses(page);
    const resuming = page.waitForResponse((res) =>
      res.url().endsWith("/ResolvePlayback"),
    );
    await page.getByTestId("detail-play-button").click();
    const resumedResponse = await resuming;
    expect(resumedResponse.status()).toBe(200);
    const resumed = await resumedResponse.json();
    expect(resumed.primaryStream.deliveryMode).toBe(
      "DELIVERY_MODE_LOSSLESS_REMUX",
    );
    expect(resumed.primaryStream.container).toBe("hls");
    expect(resumed.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);

    const resumedPlaylist = await fetchAndVerifyVodPlaylist(
      ctx.request,
      new URL(resumed.primaryStream.streamUrl, origin).href,
    );
    const resumedStyled = resumed.subtitles.find(
      (sub: { format: string }) => sub.format === "ass",
    );
    expect(Boolean(resumedStyled?.url)).toBe(true);
    const resumedAssets = [
      resumedStyled.url,
      resumed.fontUrls[0],
      resumed.trickplay.vttUrl,
      resumed.trickplay.spriteUrls[0],
    ].map((asset) => new URL(asset, origin).href);

    const resumedPlayer = await waitForVideo(page);
    await expect
      .poll(
        () =>
          resumedPlayer.evaluate((video: HTMLVideoElement) => video.currentTime),
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(10.5);
    await resumedPlayer.evaluate((video: HTMLVideoElement) => {
      video.pause();
      video.muted = true;
    });
    const resumedTime = await resumedPlayer.evaluate(
      (video: HTMLVideoElement) => video.currentTime,
    );
    expect(resumedTime).toBeGreaterThanOrEqual(10.5);
    expect(resumedTime).toBeLessThan(15.0);

    // Frames continue advancing cleanly from the resumed timestamp and ASS
    // subtitles still paint onto [data-testid="ass-overlay"].
    await frames(resumedPlayer);
    await chooseCaption(page, /ASS/i);
    const resumedOverlay = page.getByTestId("ass-overlay");
    await expect(resumedOverlay).toBeVisible();
    await expect
      .poll(() =>
        resumedOverlay.evaluate((layer: HTMLCanvasElement) => {
          const rect = layer.getBoundingClientRect();
          const videoRect = document
            .querySelector("video")!
            .getBoundingClientRect();
          if (
            rect.width < 100 ||
            rect.height < 50 ||
            Math.min(rect.right, videoRect.right) -
              Math.max(rect.left, videoRect.left) <
              videoRect.width * 0.75
          ) {
            return 0;
          }
          const canvas = document.createElement("canvas");
          canvas.width = layer.width;
          canvas.height = layer.height;
          const drawCtx = canvas.getContext("2d")!;
          drawCtx.drawImage(layer, 0, 0);
          const rgba = drawCtx.getImageData(
            0,
            0,
            canvas.width,
            canvas.height,
          ).data;
          let visiblePixels = 0;
          for (let i = 0; i < rgba.length; i += 4) {
            if (rgba[i + 3] > 100) visiblePixels++;
          }
          return visiblePixels;
        }),
      )
      .toBeGreaterThan(100);
    await chooseCaption(page, null);
    await expect(resumedOverlay).toHaveCount(0);

    // Reset Episode 2 progress below the 10s resume threshold so subsequent specs
    // (versions.spec.ts / mobile-touch.spec.ts) start cleanly from 0s.
    const resetProgress = page.waitForResponse(
      (res) =>
        res.url().endsWith("/ReportPlaybackProgress") &&
        res.status() === 200 &&
        Number(res.request().postDataJSON()?.positionSeconds ?? 99) <= 5,
    );
    await seek(resumedPlayer, 2);
    await resetProgress;
    resumeStreamWatcher.assertHealthy();
    resumeStreamWatcher.stop();

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    await expect
      .poll(() =>
        workerMetricValue(
          request,
          'suyori_worker_operations_total{operation="stop",outcome="success"}',
        ),
      )
      .toBeGreaterThanOrEqual(stopsAfterFirst + 1);
    await assertHlsRevoked(ctx.request, [
      resumedPlaylist.playlistUrl,
      resumedPlaylist.initUrl,
      resumedPlaylist.segmentUrls[0],
      resumedPlaylist.segmentUrls[resumedPlaylist.segmentUrls.length - 1],
    ]);
    for (const asset of resumedAssets) {
      expect([401, 404, 410]).toContain((await ctx.request.get(asset)).status());
    }
    expect(errors).toEqual([]);
    await ctx.close();
  } finally {
    await browser.close();
  }
});
