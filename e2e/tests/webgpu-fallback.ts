import path from "node:path";
import { expect, type APIRequestContext, type Browser } from "@playwright/test";
import { chooseCaption, frames, seek, sessions, waitForVideo } from "./playback";
import { assertSignedIn, exitPlayer, openTitleDetails } from "./ui";
import { relayBytesRelayed, workerCounts } from "./webgpu-helpers";

/**
 * Verifies forced progressive FFmpeg fallback when WebGPU is unavailable:
 * - HTML5-only client resolves through worker-ffmpeg via media-relay.
 * - Embedded ASS subtitle & font assets recover from transient 503 Retry-After.
 * - Progressive byte-range reads (including tail read) and in-browser seeking succeed.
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
    if (watchingFallback && new URL(url).origin !== origin) {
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

    const resolved = await resp.json();
    expect(resolved.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(resolved.primaryStream.deliveryMode).toMatch(
      /^DELIVERY_MODE_(LOSSLESS_REMUX|AUDIO_TRANSCODE|VIDEO_TRANSCODE)$/,
    );
    expect(resolved.primaryStream.streamUrl.startsWith("/media/streams/")).toBe(
      true,
    );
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
    expect(await sessions(request)).toBe(1);

    const streamHref = new URL(resolved.primaryStream.streamUrl, origin).href;
    // Verify open-ended progressive byte-range streaming (start > 0) returns
    // 206 Partial Content through media-relay on written bytes (never 503).
    const openRangeResp = await fallbackCtx.request.get(streamHref, {
      headers: { Range: "bytes=65536-" },
    });
    expect(openRangeResp.status()).toBe(206);
    expect(openRangeResp.headers()["accept-ranges"]).toBe("bytes");
    expect(openRangeResp.headers()["content-range"] ?? "").toMatch(
      /^bytes 65536-\d+\/(\*|\d+)$/,
    );
    const openRangeBody = await openRangeResp.body();
    expect(openRangeBody.length).toBeGreaterThan(0);
    expect(Number(openRangeResp.headers()["content-length"])).toBe(
      openRangeBody.length,
    );

    await frames(video);

    await chooseCaption(fallbackPage, /English Styled ASS|ASS/i);
    await expect(
      fallbackPage.locator('[data-testid="ass-overlay"]'),
    ).toBeVisible({ timeout: 20_000 });
    expect(injectedAsset503).toBe(1);
    expect(succeededAssets).toBeGreaterThanOrEqual(1);

    let streamRangeStatus = 0;
    let streamTotalBytes = 0;
    await expect
      .poll(
        async () => {
          const rangeResp = await fallbackCtx.request.get(streamHref, {
            headers: { Range: "bytes=65536-131071" },
          });
          streamRangeStatus = rangeResp.status();
          if (streamRangeStatus === 503) {
            expect(rangeResp.headers()["retry-after"]).toMatch(/^\d+$/);
            return false;
          }
          if (streamRangeStatus !== 206) return false;
          const cr = rangeResp.headers()["content-range"] ?? "";
          const total = Number(/\/(\d+)$/.exec(cr)?.[1] ?? 0);
          streamTotalBytes = total;
          return total > 131_072;
        },
        { timeout: 30_000, intervals: [500, 1000] },
      )
      .toBe(true);
    expect(streamRangeStatus).toBe(206);
    expect(streamTotalBytes).toBeGreaterThan(131_072);

    const tailStart = Math.max(0, streamTotalBytes - 32_768);
    const tailResp = await fallbackCtx.request.get(streamHref, {
      headers: { Range: `bytes=${tailStart}-${streamTotalBytes - 1}` },
    });
    expect(tailResp.status()).toBe(206);
    expect((await tailResp.body()).length).toBe(streamTotalBytes - tailStart);

    const initialSeekable = await video.evaluate((el: HTMLVideoElement) =>
      el.seekable.length > 0 ? el.seekable.end(el.seekable.length - 1) : 0,
    );
    if (initialSeekable < 6) {
      await video.evaluate((el: HTMLVideoElement) => el.load());
      await waitForVideo(fallbackPage);
    }
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      await el.play();
    });
    await expect
      .poll(
        () =>
          video.evaluate((el: HTMLVideoElement) => {
            const s =
              el.seekable.length > 0
                ? el.seekable.end(el.seekable.length - 1)
                : 0;
            const b =
              el.buffered.length > 0
                ? el.buffered.end(el.buffered.length - 1)
                : 0;
            return Math.max(s, b);
          }),
        { timeout: 25_000 },
      )
      .toBeGreaterThanOrEqual(10);
    const seekableEnd = await video.evaluate((el: HTMLVideoElement) =>
      el.seekable.length > 0 ? el.seekable.end(el.seekable.length - 1) : 0,
    );
    if (seekableEnd >= 6) {
      const seekTarget = Math.min(
        22,
        Math.max(4, Math.floor(seekableEnd - 1.5)),
      );
      await seek(video, seekTarget);
      await frames(video);
      expect(
        await video.evaluate((el: HTMLVideoElement) => el.currentTime),
      ).toBeGreaterThan(seekTarget + 0.4);
    } else {
      await frames(video);
      expect(
        await video.evaluate((el: HTMLVideoElement) => el.currentTime),
      ).toBeGreaterThan(1.1);
    }
    expect(await sessions(request)).toBe(1);

    const afterFallback = await workerCounts(request);
    expect(afterFallback.transforms).toBe(beforeFallback.transforms + 1);
    expect(await relayBytesRelayed(request)).toBeGreaterThan(relayBytesBefore);
    expect(fallbackExternal).toEqual([]);
    expect(fallbackPageErrors).toEqual([]);

    await exitPlayer(fallbackPage);
    await expect.poll(() => sessions(request)).toBe(0);
  } finally {
    await fallbackCtx.close();
  }
}
