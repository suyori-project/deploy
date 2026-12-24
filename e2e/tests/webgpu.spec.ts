import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import {
  chooseCaption,
  frames,
  seek,
  sessions,
  waitForVideo,
  watchErrors,
} from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  openVersionsModal,
  revealHud,
  toggleStatsForNerds,
} from "./ui";
import {
  parsePlayerSeconds,
  relayBytesRelayed,
  seekTimelineToFraction,
  setPaused,
  verifyWebGpuWatchTogether,
  waitForWebGpuReady,
  workerCounts,
} from "./webgpu-helpers";

const ORIGIN = process.env.E2E_WEB_URL || "http://client-web:8080";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test("Real Chromium WebGPU playback of HEVC 10-bit FLAC multi-audio ASS MKV with zero FFmpeg transforms, plus forced progressive fallback via media-relay", async ({
  request,
}) => {
  test.setTimeout(240_000);

  // Launch Chromium with WebGPU enabled (SwiftShader/Vulkan software adapter works in headless containers).
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-gpu"],
    args: [
      "--headless=new",
      "--disable-dev-shm-usage",
      "--unsafely-treat-insecure-origin-as-secure=http://client-web:8080,http://client-peer:8080",
      "--enable-unsafe-webgpu",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
      "--ignore-gpu-blocklist",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  try {
    // Verify legacy /plugins/ proxy route is removed on client-web.
    const blockedPlugin = await request.get(
      `${ORIGIN}/plugins/storage_local/files/test`,
    );
    expect(blockedPlugin.status()).toBe(404);

    const beforeCounts = await workerCounts(request);
    expect(await sessions(request)).toBe(0);

    // 1. WebGPU happy path: representative anime MKV (HEVC 10-bit + FLAC + multi-audio + styled ASS + embedded font).
    // 960x540 stays in desktop layout (>= 768px) while cutting SwiftShader CPU swapchain pixels by 44%.
    const context = await browser.newContext({
      viewport: { width: 960, height: 540 },
      storageState: path.join(STATE_DIR, "alice-state.json"),
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", () => pageErrors.push("uncaught exception"));
    const errors = watchErrors(page);
    const externalRequests: string[] = [];
    const mediaRequests: Array<{ url: string; range: string | null }> = [];
    let watchingPlayback = false;
    let delayMs = 0;
    let transientErrorsRemaining = 0;

    const expectedOrigin = new URL(ORIGIN);
    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("blob:") || url.startsWith("data:")) return;
      const parsed = new URL(url);
      const isSameOriginWs =
        (parsed.protocol === "ws:" || parsed.protocol === "wss:") &&
        parsed.host === expectedOrigin.host &&
        parsed.pathname.startsWith("/ws/watch-together/");
      const isMetadataArtwork =
        req.resourceType() === "image" &&
        parsed.pathname.startsWith("/metadata/art/");
      if (
        watchingPlayback &&
        parsed.origin !== ORIGIN &&
        !isSameOriginWs &&
        !isMetadataArtwork
      ) {
        externalRequests.push(url);
      }
      if (parsed.pathname.startsWith("/media/streams/")) {
        mediaRequests.push({
          url: parsed.pathname,
          range: req.headers()["range"] ?? null,
        });
      }
    });

    await page.route("**/media/streams/**", async (route) => {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (transientErrorsRemaining > 0) {
        transientErrorsRemaining -= 1;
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
      await page.goto(ORIGIN, { waitUntil: "networkidle" });
      await assertSignedIn(page, "Alice Operator");

      const webgpuReady = await page.evaluate(async () => {
        const gpu = (
          navigator as unknown as {
            gpu?: { requestAdapter: () => Promise<unknown> };
          }
        ).gpu;
        if (!gpu) return false;
        const adapter = await gpu.requestAdapter();
        return Boolean(adapter);
      });
      expect(webgpuReady).toBe(true);

      const frierenCard = page
        .getByTestId("media-card")
        .filter({ hasText: "Frieren: Beyond Journey's End" })
        .first();
      await openTitleDetails(page, frierenCard);

      const resolving = page.waitForResponse((r) =>
        r.url().endsWith("/ResolvePlayback"),
      );
      watchingPlayback = true;
      await page.getByTestId("detail-play-button").click();
      const resolveResp = await resolving;
      expect(resolveResp.status()).toBe(200);
      const resolveReq = resolveResp.request().postDataJSON();
      expect(resolveReq.client.supportsWebgpu).toBe(true);
      expect(resolveReq.client.playerEngine).toBe("webgpu-player");

      const resolved = await resolveResp.json();
      expect(resolved.primaryStream.deliveryMode).toBe(
        "DELIVERY_MODE_DIRECT_STREAM",
      );
      expect(resolved.primaryStream.streamUrl.startsWith("/media/streams/")).toBe(
        true,
      );
      expect(resolved.primaryStream.container).toBe("mkv");
      expect(resolved.primaryStream.videoCodec).toBe("hevc");
      expect(resolved.primaryStream.audioCodec).toBe("flac");
      expect(resolved.alternativeOptions.length).toBeGreaterThanOrEqual(2);

      const playerEl = await waitForWebGpuReady(page);

      // Verify actual GPU-rendered frames advance over time (both counter and viewport pixels).
      await toggleStatsForNerds(page, true);
      await page.waitForFunction(
        () => {
          const text =
            document.querySelector('[data-testid="stats-frames"]')?.textContent ??
            "";
          const match = /^(\d+)\s+presented/.exec(text);
          return Boolean(match && Number(match[1]) >= 2);
        },
        null,
        { timeout: 60_000 },
      );
      const count1 = Number(
        /^(\d+)/.exec(
          (await page.getByTestId("stats-frames").textContent()) ?? "",
        )?.[1] ?? 0,
      );
      const shot1 = await page.screenshot({ type: "jpeg", quality: 75 });

      await page.waitForFunction(
        (prev) => {
          const text =
            document.querySelector('[data-testid="stats-frames"]')?.textContent ??
            "";
          const match = /^(\d+)\s+presented/.exec(text);
          return Boolean(match && Number(match[1]) > prev);
        },
        count1,
        { timeout: 30_000 },
      );
      expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
      const count2 = Number(
        /^(\d+)/.exec(
          (await page.getByTestId("stats-frames").textContent()) ?? "",
        )?.[1] ?? 0,
      );
      expect(count2).toBeGreaterThan(count1);
      const shot2 = await page.screenshot({ type: "jpeg", quality: 75 });
      expect(shot1.equals(shot2)).toBe(false);
      await toggleStatsForNerds(page, false);

      // Verify embedded complex styled ASS + TrueType font mounts JASSUB overlay,
      // and verify multi-audio track switching (Japanese FLAC -> English Opus).
      await revealHud(page);
      await page.getByTestId("player-tracks-button").click();
      const trackPopover = page.getByTestId("track-picker-popover");
      await expect(trackPopover.getByText(/English Styled ASS/i)).toBeVisible();
      await trackPopover.getByText(/English Styled ASS/i).click();
      await expect(page.locator('[data-testid="ass-overlay"]')).toBeAttached({
        timeout: 10_000,
      });

      await page.getByRole("tab", { name: "Audio" }).click();
      await expect(trackPopover.getByText(/Japanese FLAC/i)).toBeVisible();
      await trackPopover.getByText(/English Opus/i).click();
      await page.waitForTimeout(400);
      expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
      await page.getByLabel("Close tracks").click();

      // Verify Skip Intro works via both 'S' hotkey and Skip Intro pill during WebGPU playback.
      const skipPill = page.getByTestId("skip-segment");
      await seekTimelineToFraction(page, 0.02);
      await expect(skipPill).toBeVisible();
      await expect(skipPill).toContainText("Skip Intro");
      await page.keyboard.press("s");
      await expect
        .poll(() => parsePlayerSeconds(page), { timeout: 10_000 })
        .toBeGreaterThanOrEqual(11);
      await expect(skipPill).toBeHidden();

      await seekTimelineToFraction(page, 0.02);
      await expect(skipPill).toBeVisible();
      await skipPill.click();
      await expect
        .poll(() => parsePlayerSeconds(page), { timeout: 10_000 })
        .toBeGreaterThanOrEqual(11);
      await expect(skipPill).toBeHidden();

      // Verify Watch Together sync across Alice and Bob while in WebGPU playback.
      await verifyWebGpuWatchTogether(browser, page, STATE_DIR);

      // Verify switching versions while paused at a non-zero position preserves exact position + paused state.
      await setPaused(page, true);
      await seekTimelineToFraction(page, 0.45);
      await expect
        .poll(() => parsePlayerSeconds(page), { timeout: 15_000 })
        .toBeGreaterThanOrEqual(45);
      await expect
        .poll(() => parsePlayerSeconds(page), { timeout: 15_000 })
        .toBeLessThanOrEqual(63);
      await expect(page.getByTestId("player-loading")).toHaveCount(0, {
        timeout: 15_000,
      });
      await page.waitForTimeout(300);
      const pausedBefore = await parsePlayerSeconds(page);
      expect(pausedBefore).toBeGreaterThanOrEqual(45);

      const { dialog: versionsDialog } = await openVersionsModal(
        page,
        page.getByTestId("player-versions-button"),
      );
      const versionRows = versionsDialog.getByTestId("stream-option-row");
      await expect(versionRows).toHaveCount(2);
      const switched = page.waitForResponse((r) =>
        r.url().endsWith("/ResolvePlayback"),
      );
      await versionRows.filter({ hasText: "360p" }).first().click();
      const switchedResp = await switched;
      expect(switchedResp.status()).toBe(200);
      await waitForWebGpuReady(page);
      await page.waitForTimeout(800);
      expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
      await revealHud(page);
      await expect(page.getByTestId("player-play-toggle")).toHaveAttribute(
        "aria-label",
        "Play",
      );
      const pausedAfter = await parsePlayerSeconds(page);
      expect(Math.abs(pausedAfter - pausedBefore)).toBeLessThanOrEqual(2);

      // Zero page or console errors prior to intentional fault injection.
      expect(errors).toEqual([]);

      // Verify seeking under simulated slow network + transient 503 Retry-After recovery.
      await setPaused(page, false);
      delayMs = 120;
      transientErrorsRemaining = 1;
      await seekTimelineToFraction(page, 0.65);
      await expect
        .poll(() => parsePlayerSeconds(page), { timeout: 15_000 })
        .toBeGreaterThanOrEqual(68);
      delayMs = 0;

      // Zero FFmpeg worker transforms triggered when WebGPU playback succeeds!
      const afterWebGpuCounts = await workerCounts(request);
      expect(afterWebGpuCounts.transforms).toBe(beforeCounts.transforms);

      // Zero direct client-to-upstream requests; 100% same-origin /media/ byte-range streaming.
      expect(externalRequests).toEqual([]);
      expect(
        mediaRequests.some((r) => r.url.startsWith("/media/streams/") && r.range),
      ).toBe(true);
      expect(pageErrors).toEqual([]);

      await exitPlayer(page);
      await expect.poll(() => sessions(request)).toBe(0);
    } finally {
      await context.close();
    }

    // 2. Forced progressive FFmpeg fallback when WebGPU is unavailable (HTML5-only client).
    const fallbackCtx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      storageState: path.join(STATE_DIR, "alice-state.json"),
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
      if (watchingFallback && new URL(url).origin !== ORIGIN) {
        fallbackExternal.push(url);
      }
    });
    fallbackPage.on("response", (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.startsWith("/media/assets/") && res.status() === 200) {
        succeededAssets += 1;
      }
    });

    // Inject one transient 503 + Retry-After: 1 on the first /media/assets/ fetch to prove
    // client-web retries progressive subtitle/font assets cleanly through media-relay.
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

      await fallbackPage.goto(ORIGIN, { waitUntil: "networkidle" });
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
      await frames(video);

      // Verify embedded ASS subtitle loads through media-relay after 503 Retry-After recovery.
      await chooseCaption(fallbackPage, /English Styled ASS|ASS/i);
      await expect(
        fallbackPage.locator('[data-testid="ass-overlay"]'),
      ).toBeVisible({ timeout: 20_000 });
      expect(injectedAsset503).toBe(1);
      expect(succeededAssets).toBeGreaterThanOrEqual(1);

      // Verify progressive FFmpeg seeking through media-relay (including 503 Retry-After handling)
      // and full progressive output completion with zero premature output-budget kills.
      const streamHref = new URL(resolved.primaryStream.streamUrl, ORIGIN).href;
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

      // Verify tail byte-range read through media-relay succeeds cleanly (zero premature output-budget kill).
      const tailStart = Math.max(0, streamTotalBytes - 32_768);
      const tailResp = await fallbackCtx.request.get(streamHref, {
        headers: { Range: `bytes=${tailStart}-${streamTotalBytes - 1}` },
      });
      expect(tailResp.status()).toBe(206);
      expect((await tailResp.body()).length).toBe(streamTotalBytes - tailStart);

      // Verify in-browser seeking and continued frame decoding on the progressive FFmpeg fallback stream.
      // If the initial progressive GET started before Content-Length was known (chunked), reload once
      // now that the completed stream serves 206 Partial Content so Chromium exposes the seekable range.
      const initialSeekable = await video.evaluate((el: HTMLVideoElement) =>
        el.seekable.length > 0 ? el.seekable.end(el.seekable.length - 1) : 0,
      );
      if (initialSeekable < 6) {
        await video.evaluate((el: HTMLVideoElement) => {
          el.load();
        });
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
        const seekTarget = Math.min(22, Math.max(4, Math.floor(seekableEnd - 1.5)));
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
  } finally {
    await browser.close();
  }
});
