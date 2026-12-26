import path from "node:path";
import { expect, test } from "@playwright/test";
import { sessions } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  openVersionsModal,
  revealHud,
} from "./ui";
import {
  assertNonBlackVideoFrame,
  assertPostSeekPresentation,
  assertVisualSeekChange,
  ProgressRpcTracker,
  readFramesPresented,
  sampleVideoCanvasPixels,
  waitForFramesPresentedAbove,
} from "./webgpu-canvas";
import { verifyForcedFfmpegFallback } from "./webgpu-fallback";
import { verifyWorkerFontBudgetAndFallbackTrace } from "./webgpu-fonts";
import {
  launchWebGpuBrowser,
  parsePlayerSeconds,
  seekTimelineToFraction,
  setPaused,
  verifyWebGpuWatchTogether,
  waitForWebGpuReady,
  workerCounts,
} from "./webgpu-helpers";
import { verifyZeroFrameStallRecovery } from "./webgpu-stall";

const ORIGIN = process.env.E2E_WEB_URL || "http://client-web:8080";
const OPS_URL = process.env.E2E_OPS_URL || "http://ops-ui:8090";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test.describe.serial("WebGPU playback reliability, stall recovery & worker budgets", () => {
  test("Real Chromium WebGPU playback with post-seek frame/pixel proof, bounded progress RPCs, and forced FFmpeg fallback", async ({
    request,
  }) => {
    test.setTimeout(240_000);
    const browser = await launchWebGpuBrowser();

    try {
      // Verify legacy /plugins/ proxy route is removed on client-web.
      const blockedPlugin = await request.get(
        `${ORIGIN}/plugins/storage_local/files/test`,
      );
      expect(blockedPlugin.status()).toBe(404);

      const beforeCounts = await workerCounts(request);
      expect(await sessions(request)).toBe(0);

      // 1. WebGPU happy path: HEVC 10-bit + FLAC + multi-audio + styled ASS + embedded font.
      const context = await browser.newContext({
        viewport: { width: 960, height: 540 },
        storageState: path.join(STATE_DIR, "alice-state.json"),
      });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      const errors: string[] = [];
      const sanitizedConsoleErrors: string[] = [];
      page.on("pageerror", (err) => {
        pageErrors.push("uncaught exception");
        errors.push("uncaught exception");
        sanitizedConsoleErrors.push(`pageerror: ${String(err.name || "Error")}`);
      });
      page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const text = msg.text();
        const locUrl = msg.location().url ?? "";
        // @aiostreams/webgpu-player warmUp() probes optional local WASM decoders with
        // fetch(..., { cache: "only-if-cached" }); Chromium logs net::ERR_CACHE_MISS
        // for uncached optional decoders even though the promise rejection is caught.
        if (
          text.includes("net::ERR_CACHE_MISS") &&
          locUrl.includes("/webgpu-player/wgpud/")
        ) {
          return;
        }
        errors.push("console error");
        const clean = text
          .replace(/https?:\/\/\S+/g, "<url>")
          .replace(/\/media\/\S+/g, "/media/<redacted>")
          .replace(
            /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
            "<uuid>",
          )
          .slice(0, 140);
        sanitizedConsoleErrors.push(`console.error: ${clean}`);
      });
      const progressTracker = new ProgressRpcTracker(page);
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
          (req.resourceType() === "image" ||
            req.resourceType() === "other" ||
            req.resourceType() === "fetch") &&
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
        expect(
          resolved.primaryStream.streamUrl.startsWith("/media/streams/"),
        ).toBe(true);
        expect(resolved.primaryStream.container).toBe("mkv");
        expect(resolved.primaryStream.videoCodec).toBe("hevc");
        expect(resolved.primaryStream.audioCodec).toBe("flac");
        expect(resolved.alternativeOptions.length).toBeGreaterThanOrEqual(2);

        const playerEl = await waitForWebGpuReady(page);

        // Verify actual GPU-rendered non-black frames advance over time.
        const count1 = await waitForFramesPresentedAbove(page, 1, 60_000);
        const sample1 = await sampleVideoCanvasPixels(page);
        assertNonBlackVideoFrame(sample1, "Initial WebGPU presentation");
        const secAfterSample1 = await parsePlayerSeconds(page);
        const framesAfterSample1 = await readFramesPresented(page);

        // Wait for both presented frames AND player clock to advance >= 2s AFTER sample1
        // so FFmpeg's testsrc 1-second counter is guaranteed to have visibly changed.
        const count2 = await waitForFramesPresentedAbove(
          page,
          Math.max(count1, framesAfterSample1) + 5,
          30_000,
        );
        expect(count2).toBeGreaterThan(framesAfterSample1);
        await expect
          .poll(() => parsePlayerSeconds(page), { timeout: 20_000 })
          .toBeGreaterThanOrEqual(
            Number.isFinite(secAfterSample1) ? secAfterSample1 + 2 : 2,
          );
        expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
        const sample2 = await sampleVideoCanvasPixels(page);
        assertVisualSeekChange(
          sample1,
          sample2,
          "Continuous WebGPU playback",
          0.005,
          0.8,
        );

        // Verify embedded ASS + TrueType font mounts JASSUB and multi-audio switching works.
        await revealHud(page);
        await page.getByTestId("player-tracks-button").click();
        const trackPopover = page.getByTestId("track-picker-popover");
        await expect(
          trackPopover.getByText(/English Styled ASS/i),
        ).toBeVisible();
        await trackPopover.getByText(/English Styled ASS/i).click();
        const assOverlay = page.locator('[data-testid="ass-overlay"]');
        await expect(assOverlay).toBeAttached({
          timeout: 10_000,
        });
        expect(
          await assOverlay.evaluate((el) => getComputedStyle(el).objectFit),
        ).toBe("contain");

        await page.getByRole("tab", { name: "Audio" }).click();
        await expect(trackPopover.getByText(/Japanese FLAC/i)).toBeVisible();
        await trackPopover.getByText(/English Opus/i).click();
        await page.waitForTimeout(400);
        expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
        await page.getByLabel("Close tracks").click();
        await expect(trackPopover).toHaveCount(0);
        await expect(assOverlay).toBeAttached();
        assertNonBlackVideoFrame(
          await sampleVideoCanvasPixels(page),
          "WebGPU frame with JASSUB ASS overlay mounted",
        );

        // Hardened Skip Intro ('S' hotkey): requires post-seek framesPresented advancement,
        // non-black visual pixel change, and bounded ReportPlaybackProgress RPCs.
        const skipPill = page.getByTestId("skip-segment");
        await seekTimelineToFraction(page, 0.01);
        await expect
          .poll(() => parsePlayerSeconds(page), { timeout: 15_000 })
          .toBeLessThanOrEqual(4);
        await expect(page.getByTestId("player-loading")).toHaveCount(0, {
          timeout: 15_000,
        });
        await expect(skipPill).toBeVisible();
        await expect(skipPill).toContainText("Skip Intro");

        await assertPostSeekPresentation(page, {
          label: "Skip Intro ('S' hotkey)",
          action: () => page.keyboard.press("s"),
          minTargetSec: 11,
          maxTargetSec: 25,
          afterTargetSettled: () => expect(skipPill).toBeHidden(),
          progressTracker,
          maxProgressRpcs: 3,
        });

        // Hardened Skip Intro (pill click): same strict frame + pixel delta + RPC bound proof.
        await seekTimelineToFraction(page, 0.01);
        await expect
          .poll(() => parsePlayerSeconds(page), { timeout: 15_000 })
          .toBeLessThanOrEqual(4);
        await expect(page.getByTestId("player-loading")).toHaveCount(0, {
          timeout: 15_000,
        });
        await expect(skipPill).toBeVisible();
        await expect(skipPill).toContainText("Skip Intro");

        await assertPostSeekPresentation(page, {
          label: "Skip Intro (pill click)",
          action: () => skipPill.click(),
          minTargetSec: 11,
          maxTargetSec: 25,
          afterTargetSettled: () => expect(skipPill).toBeHidden(),
          progressTracker,
          maxProgressRpcs: 3,
        });

        // Verify Watch Together sync across Alice and Bob while in WebGPU playback.
        await verifyWebGpuWatchTogether(browser, page, STATE_DIR);

        // Hardened paused timeline seek (45%) + version switch preserving position, paused state,
        // and real non-black rendered frame.
        await setPaused(page, true);
        await assertPostSeekPresentation(page, {
          label: "Paused timeline seek (45%)",
          action: () => seekTimelineToFraction(page, 0.45),
          minTargetSec: 45,
          maxTargetSec: 63,
          paused: true,
        });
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
        await waitForFramesPresentedAbove(page, 0, 20_000);
        expect(await playerEl.getAttribute("data-engine")).toBe("webgpu");
        await revealHud(page);
        await expect(page.getByTestId("player-play-toggle")).toHaveAttribute(
          "aria-label",
          "Play",
        );
        const pausedAfter = await parsePlayerSeconds(page);
        expect(Math.abs(pausedAfter - pausedBefore)).toBeLessThanOrEqual(2);
        // Allow SwiftShader swapchain one settle tick after paused version switch.
        let postSwitchSample = await sampleVideoCanvasPixels(page);
        if (postSwitchSample.nonBlackRatio < 0.45) {
          await expect
            .poll(
              async () => {
                postSwitchSample = await sampleVideoCanvasPixels(page);
                return postSwitchSample.nonBlackRatio;
              },
              { timeout: 8_000, intervals: [300, 500] },
            )
            .toBeGreaterThanOrEqual(0.45);
        }
        assertNonBlackVideoFrame(
          postSwitchSample,
          "Post-version-switch paused WebGPU frame",
        );

        // Zero page or console errors prior to intentional fault injection.
        if (errors.length > 0) {
          test.info().annotations.push({
            type: "sanitized-diag",
            description: sanitizedConsoleErrors.join(" | "),
          });
        }
        expect(errors).toEqual([]);

        // Hardened timeline seek (65%) under simulated slow network + transient 503 Retry-After.
        await setPaused(page, false);
        delayMs = 120;
        transientErrorsRemaining = 1;
        await assertPostSeekPresentation(page, {
          label: "Slow-network + 503 timeline seek (65%)",
          action: () => seekTimelineToFraction(page, 0.65),
          minTargetSec: 68,
          maxTargetSec: 95,
          timeout: 25_000,
          progressTracker,
          maxProgressRpcs: 4,
        });
        delayMs = 0;

        // Verify ReportPlaybackProgress stayed strictly bounded across the full WebGPU session.
        progressTracker.assertBounded({
          minTotal: 2,
          maxTotal: 25,
          maxBurst2s: 4,
        });

        // Zero FFmpeg worker transforms triggered when WebGPU playback succeeds.
        const afterWebGpuCounts = await workerCounts(request);
        expect(afterWebGpuCounts.transforms).toBe(beforeCounts.transforms);

        // Zero direct client-to-upstream requests; 100% same-origin /media/ byte-range streaming.
        expect(externalRequests).toEqual([]);
        expect(
          mediaRequests.some(
            (r) => r.url.startsWith("/media/streams/") && r.range,
          ),
        ).toBe(true);
        expect(pageErrors).toEqual([]);

        await exitPlayer(page);
        await expect.poll(() => sessions(request)).toBe(0);
      } finally {
        progressTracker.detach();
        await context.close();
      }

      // 2. Forced progressive FFmpeg fallback when WebGPU is unavailable (HTML5-only client).
      await verifyForcedFfmpegFallback(browser, request, ORIGIN, STATE_DIR);
    } finally {
      await browser.close();
    }
  });

  test("Zero-frame WebGPU stall with waiting/playing oscillations recovers via single reopen then state-preserving fallback with zero phantom progress", async ({
    request,
  }) => {
    test.setTimeout(180_000);
    const browser = await launchWebGpuBrowser();
    try {
      await verifyZeroFrameStallRecovery(browser, request, ORIGIN, STATE_DIR);
    } finally {
      await browser.close();
    }
  });

  test("worker-ffmpeg over-budget embedded fonts enforce strict rejection into Core FallbackTrace and degrade gracefully when preserve_ass_subtitles=false", async ({
    request,
  }) => {
    test.setTimeout(120_000);
    const browser = await launchWebGpuBrowser();
    try {
      await verifyWorkerFontBudgetAndFallbackTrace(
        browser,
        request,
        ORIGIN,
        OPS_URL,
        STATE_DIR,
      );
    } finally {
      await browser.close();
    }
  });
});
