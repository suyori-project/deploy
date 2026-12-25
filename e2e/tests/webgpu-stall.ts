import path from "node:path";
import {
  expect,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import { frames, sessions, waitForVideo } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";
import {
  assertPostSeekPresentation,
  ProgressRpcTracker,
  waitForFramesPresentedAbove,
} from "./webgpu-canvas";
import {
  parsePlayerSeconds,
  seekTimelineToFraction,
  waitForWebGpuReady,
  workerCounts,
} from "./webgpu-helpers";

interface FaultOpenCall {
  url: string;
  startMs: number;
  paused: boolean;
  rate: number;
  volume: number;
  muted: boolean;
}

interface WebGpuFaultState {
  openCalls: FaultOpenCall[];
  stallActive: boolean;
  stallOscillations: number;
  lastPhantomTimeMs: number;
}

const EMBEDDED_WRAPPER_SOURCE = `
import * as real from "/webgpu-player/webgpu-player/EmbeddedPlayer.js?real=1";

export const isEmbeddedPlayerSupported = real.isEmbeddedPlayerSupported;
export const warmUp = real.warmUp;

const faultState = (window.__webgpuFaultState = {
  openCalls: [],
  stallActive: false,
  stallOscillations: 0,
  lastPhantomTimeMs: 0,
});

const activeControllers = new Set();

window.__injectWebGpuZeroFrameStall = () => {
  faultState.stallActive = true;
  for (const ctrl of activeControllers) ctrl.startStall();
};

export function createEmbeddedPlayer(surface, events) {
  let frozenFrames = 0;
  let frozenPresentedMs = null;
  let phantomMs = 0;
  let stallTimer = null;
  let oscillatingToWaiting = true;
  let stallingThisInstance = false;

  const emitOscillation = () => {
    if (!stallingThisInstance) return;
    oscillatingToWaiting = !oscillatingToWaiting;
    faultState.stallOscillations += 1;
    events.onState(oscillatingToWaiting ? "waiting" : "playing");
    phantomMs += 1500;
    faultState.lastPhantomTimeMs = phantomMs;
    events.onTime(phantomMs);
  };

  const wrappedEvents = {
    ...events,
    onState(next) {
      if (stallingThisInstance) return;
      events.onState(next);
    },
    onTime(ms) {
      if (stallingThisInstance) return;
      events.onTime(ms);
    },
  };

  const inner = real.createEmbeddedPlayer(surface, wrappedEvents);

  const beginStall = (baseFrames, basePresentedMs, basePhantomStartMs) => {
    if (stallingThisInstance) return;
    stallingThisInstance = true;
    frozenFrames = baseFrames;
    frozenPresentedMs = basePresentedMs;
    phantomMs = basePhantomStartMs;
    try { inner.pause(); } catch {}
    if (stallTimer !== null) window.clearInterval(stallTimer);
    stallTimer = window.setInterval(emitOscillation, 350);
    emitOscillation();
  };

  const ctrl = {
    startStall() {
      const s = inner.stats();
      const baseFrames = s?.framesPresented ?? 0;
      const basePresentedMs = s?.presentedMs ?? inner.presentedMs() ?? 0;
      beginStall(baseFrames, basePresentedMs, basePresentedMs + 3000);
    },
  };
  activeControllers.add(ctrl);

  return {
    async open(request) {
      faultState.openCalls.push({
        url: request.url,
        startMs: request.startMs,
        paused: Boolean(request.paused),
        rate: request.rate,
        volume: request.volume,
        muted: Boolean(request.muted),
      });
      const result = await inner.open(request);
      if (faultState.stallActive) {
        beginStall(0, null, Math.max(request.startMs, 0) + 4000);
      }
      return result;
    },
    play() { if (!stallingThisInstance) inner.play(); },
    pause() { inner.pause(); },
    seek(ms) { if (!stallingThisInstance) inner.seek(ms); },
    setVolume(v) { inner.setVolume(v); },
    setMuted(m) { inner.setMuted(m); },
    setRate(r) { inner.setRate(r); },
    setPasses(sources) { return inner.setPasses(sources); },
    setHDROutput(enabled) { return inner.setHDROutput(enabled); },
    pictureStream(onPic) { return inner.pictureStream(onPic); },
    setPictureInPicture(open) { inner.setPictureInPicture(open); },
    setAudio(ordinal) { return inner.setAudio(ordinal); },
    presentedMs() {
      return stallingThisInstance ? frozenPresentedMs : inner.presentedMs();
    },
    stats() {
      const base = inner.stats();
      if (!stallingThisInstance) return base;
      if (!base) {
        return {
          route: "webgpu-stalled",
          video: null,
          audio: null,
          dolbyVisionProfile: null,
          toneMapped: false,
          audioOutputLayout: null,
          audioObjects: null,
          audioUnderflows: 0,
          framesPresented: frozenFrames,
          framesDropped: 0,
          passes: [],
          framesLate: 0,
          videoAheadMs: 0,
          audioAheadMs: 0,
          clockMs: phantomMs,
          presentedMs: frozenPresentedMs,
        };
      }
      return {
        ...base,
        framesPresented: frozenFrames,
        presentedMs: frozenPresentedMs,
        videoAheadMs: 0,
        clockMs: phantomMs,
      };
    },
    destroy() {
      activeControllers.delete(ctrl);
      if (stallTimer !== null) {
        window.clearInterval(stallTimer);
        stallTimer = null;
      }
      inner.destroy();
    },
  };
}
`;

export async function installZeroFrameStallInjector(page: Page): Promise<void> {
  await page.route(
    "**/webgpu-player/webgpu-player/EmbeddedPlayer.js*",
    async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("real") === "1") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        headers: { "Cache-Control": "no-store" },
        body: EMBEDDED_WRAPPER_SOURCE,
      });
    },
  );
}

/**
 * Verifies zero-frame stall & alternating waiting/playing oscillation recovery
 * against the real client-web + Core + media-relay + worker-ffmpeg stack:
 * - Watchdog fires despite rapid waiting <-> playing bounces.
 * - Exactly ONE clean WebGPU reopen preserving position & playback rate.
 * - Bounded fallback to HTML5/FFmpeg after persistent post-reopen stall.
 * - ZERO phantom progress RPCs sent or persisted while stalled.
 */
export async function verifyZeroFrameStallRecovery(
  browser: Browser,
  request: APIRequestContext,
  origin: string,
  stateDir: string,
): Promise<void> {
  const ctx = await browser.newContext({
    viewport: { width: 960, height: 540 },
    storageState: path.join(stateDir, "alice-state.json"),
  });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", () => pageErrors.push("uncaught exception"));
  const progress = new ProgressRpcTracker(page);

  await installZeroFrameStallInjector(page);

  try {
    const beforeTransforms = (await workerCounts(request)).transforms;
    await page.goto(origin, { waitUntil: "networkidle" });
    await assertSignedIn(page, "Alice Operator");

    const frierenCard = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, frierenCard);

    await page.getByTestId("detail-play-button").click();
    const playerEl = await waitForWebGpuReady(page);
    await waitForFramesPresentedAbove(page, 2, 60_000);

    // Move to a known confirmed position (~12s) and set playback rate 1.25x to verify state preservation.
    await assertPostSeekPresentation(page, {
      label: "Pre-stall baseline seek (~12s)",
      action: () => seekTimelineToFraction(page, 0.1),
      minTargetSec: 8,
      maxTargetSec: 20,
    });

    await revealHud(page);
    await page.getByTestId("player-settings-button").click();
    const settingsMenu = page.getByTestId("player-settings-menu");
    await expect(settingsMenu).toBeVisible();
    await settingsMenu.getByRole("button", { name: /^1\.25/ }).click();
    await page.getByTestId("player-settings-button").click();

    await expect
      .poll(() => progress.count, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(1);
    const confirmedPosBeforeStall = await parsePlayerSeconds(page);
    expect(confirmedPosBeforeStall).toBeGreaterThanOrEqual(8);
    expect(confirmedPosBeforeStall).toBeLessThanOrEqual(30);

    const progressIndexAtStall = progress.count;
    const fallbackResolvePromise = page.waitForResponse(
      (res) =>
        res.url().endsWith("/ResolvePlayback") &&
        res.request().postDataJSON()?.client?.supportsWebgpu === false,
      { timeout: 45_000 },
    );

    await page.evaluate(() => {
      (
        window as unknown as { __injectWebGpuZeroFrameStall: () => void }
      ).__injectWebGpuZeroFrameStall();
    });

    // 1. Watchdog fires (~8s) despite waiting <-> playing oscillations and attempts exactly one reopen.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as { __webgpuFaultState: WebGpuFaultState }
              ).__webgpuFaultState.openCalls.length,
          ),
        { timeout: 20_000 },
      )
      .toBe(2);

    const afterReopenState = await page.evaluate(
      () =>
        (window as unknown as { __webgpuFaultState: WebGpuFaultState })
          .__webgpuFaultState,
    );
    expect(afterReopenState.openCalls[1]!.rate).toBe(1.25);
    expect(
      Math.abs(
        afterReopenState.openCalls[1]!.startMs / 1000 - confirmedPosBeforeStall,
      ),
    ).toBeLessThanOrEqual(5);

    // 2. Persistent stall after reopen triggers state-preserving HTML5/FFmpeg fallback (never a 3rd open).
    const fallbackResp = await fallbackResolvePromise;
    expect(fallbackResp.status()).toBe(200);
    const progressDuringStall = progress.since(progressIndexAtStall);
    const fallbackResolved = await fallbackResp.json();
    expect(fallbackResolved.trace.transformWorkerPluginId).toBe(
      "worker_ffmpeg",
    );

    await expect(playerEl).toHaveAttribute("data-engine", "html5", {
      timeout: 20_000,
    });

    const finalFaultState = await page.evaluate(
      () =>
        (window as unknown as { __webgpuFaultState: WebGpuFaultState })
          .__webgpuFaultState,
    );
    expect(finalFaultState.openCalls.length).toBe(2);
    expect(finalFaultState.stallOscillations).toBeGreaterThanOrEqual(10);
    expect(finalFaultState.lastPhantomTimeMs / 1000).toBeGreaterThan(
      confirmedPosBeforeStall + 15,
    );

    // 3. ZERO phantom progress saved while stalled & oscillating.
    expect(
      progressDuringStall.length,
      `Buffering oscillations while stalled triggered progress RPCs: ${JSON.stringify(progressDuringStall)}`,
    ).toBeLessThanOrEqual(1);
    for (const ev of progressDuringStall) {
      expect(
        ev.positionSeconds,
        `Phantom stalled timestamp leaked to ReportPlaybackProgress: ${ev.positionSeconds}s (confirmed=${confirmedPosBeforeStall}s, phantom=${finalFaultState.lastPhantomTimeMs / 1000}s)`,
      ).toBeLessThanOrEqual(confirmedPosBeforeStall + 4);
    }

    const fallbackReqPayload = fallbackResp.request().postDataJSON() as {
      profileId: string;
      canonicalMediaId: string;
    };
    const storedEntryResp = await ctx.request.post(
      `${origin}/suyori.api.v1.LibraryService/GetLibraryEntry`,
      {
        data: {
          profileId: fallbackReqPayload.profileId,
          canonicalMediaId: fallbackReqPayload.canonicalMediaId,
        },
      },
    );
    expect(storedEntryResp.status()).toBe(200);
    const storedResumeSec = Number(
      (await storedEntryResp.json()).entry?.resume?.positionSeconds ?? 0,
    );
    expect(
      storedResumeSec,
      `Core persisted phantom stalled position ${storedResumeSec}s (confirmed=${confirmedPosBeforeStall}s, phantom=${finalFaultState.lastPhantomTimeMs / 1000}s)`,
    ).toBeLessThanOrEqual(confirmedPosBeforeStall + 6);

    // 4. Fallback HTML5 player preserves playback rate, renders real frames, and reports recovery in Stats.
    const video = await waitForVideo(page);
    expect(
      await video.evaluate((el: HTMLVideoElement) => el.playbackRate),
    ).toBeCloseTo(1.25, 2);
    await frames(video);

    await toggleStatsForNerds(page, true);
    const recoveryText =
      (await page.getByTestId("stats-recovery").textContent()) ?? "";
    expect(recoveryText).toContain("Fallback");
    expect(recoveryText).toContain("stalled");
    expect(recoveryText).toContain("1 reopen");
    await toggleStatsForNerds(page, false);

    expect((await workerCounts(request)).transforms).toBeGreaterThanOrEqual(
      beforeTransforms + 1,
    );
    expect(pageErrors).toEqual([]);

    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
  } finally {
    progress.detach();
    await ctx.close();
  }
}
