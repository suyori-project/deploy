import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  assertHlsRevoked,
  fetchAndVerifyVodPlaylist,
  HLS_STREAM_PATH_RE,
  watchHlsStreamResponses,
  workerMetricValue,
} from "./hls";
import { frames, seek, sessions, waitForVideo } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

test("failed client-side Matroska range reads recover with a dynamic VOD HLS lossless remux", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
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
    const page = await context.newPage();
    const streamWatcher = watchHlsStreamResponses(page);
    await page.goto(origin);
    await assertSignedIn(page, "Alice Operator");
    const card = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, card);

    const media = "**/media/streams/**";
    let interrupted = 0;
    await context.route(media, (route) => {
      const input = route.request();
      if (
        input.resourceType() === "fetch" &&
        input.headers().range?.startsWith("bytes=0-")
      ) {
        interrupted++;
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    const direct = page.waitForResponse((r) =>
      r.url().endsWith("/ResolvePlayback"),
    );
    const retry = page.waitForResponse(
      (r) =>
        r.url().endsWith("/ResolvePlayback") &&
        !r.request().postDataJSON().client.directContainers.includes("mkv"),
    );
    const released = page.waitForResponse((r) =>
      r.url().endsWith("/StopPlaybackSession"),
    );
    await page.getByTestId("detail-play-button").click();
    const original = await direct;
    expect(original.request().postDataJSON().client.directContainers).toContain(
      "mkv",
    );
    const first = await original.json();
    expect(first.primaryStream.container).toBe("mkv");
    expect(first.primaryStream.deliveryMode).toContain("DIRECT");
    const fallback = await retry;
    expect(interrupted).toBe(1);
    expect(fallback.status()).toBe(200);
    const stopped = await released;
    expect(stopped.request().postDataJSON().playbackSessionId).toBe(
      first.primaryStream.sessionId,
    );
    expect((await stopped.json()).released).toBe(true);
    const resolved = await fallback.json();
    expect(resolved.selectedOptionId).toBe(first.selectedOptionId);
    expect(resolved.primaryStream.deliveryMode).toBe(
      "DELIVERY_MODE_LOSSLESS_REMUX",
    );
    expect(resolved.primaryStream.container).toBe("hls");
    expect(resolved.primaryStream.streamUrl).toMatch(HLS_STREAM_PATH_RE);
    expect(resolved.trace.transformWorkerPluginId).toBe("worker_ffmpeg");

    const video = await waitForVideo(page);
    await video.evaluate((el: HTMLVideoElement) => {
      el.pause();
      el.muted = true;
    });
    await toggleStatsForNerds(page, true);
    await expect(page.getByTestId("stats-renderer")).toContainText(
      /HLS\.js \(MSE\)|HLS \(Native\)|HTML5/i,
    );
    await toggleStatsForNerds(page, false);
    // Worker frees compute permits immediately once fast VOD remux reaches EOF while
    // retaining cached HLS segments until StopPlaybackSession or idle timeout.
    expect(await sessions(request)).toBeLessThanOrEqual(1);
    expect(
      await workerMetricValue(
        request,
        'suyori_worker_operations_total{operation="start",outcome="success"}',
      ),
    ).toBe(startsBefore + 1);

    const streamHref = new URL(resolved.primaryStream.streamUrl, origin).href;
    const playlist = await fetchAndVerifyVodPlaylist(context.request, streamHref);
    expect(Math.abs(playlist.totalDuration - 16)).toBeLessThan(0.5);

    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) =>
            Number.isFinite(el.duration) &&
            Math.abs(el.duration - 16) < 0.5 &&
            el.seekable.length > 0 &&
            el.seekable.end(el.seekable.length - 1) >= 15.5,
        ),
      )
      .toBe(true);
    await revealHud(page);
    expect(
      (await page.getByTestId("player-time").textContent()) ?? "",
    ).not.toContain("--:--");

    // Seek past 50% of the 16s episode (9s = 56%) and verify frame advancement.
    await seek(video, 9);
    await frames(video);
    expect(
      await video.evaluate((el: HTMLVideoElement) => el.currentTime),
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
    await assertHlsRevoked(context.request, [
      playlist.playlistUrl,
      playlist.initUrl,
      playlist.segmentUrls[0],
      playlist.segmentUrls[playlist.segmentUrls.length - 1],
    ]);
  } finally {
    await context.close();
  }
});
