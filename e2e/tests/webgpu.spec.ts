import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import { frames, sessions, waitForVideo, watchErrors } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";

const ORIGIN = process.env.E2E_WEB_URL || "http://client-web:8080";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

async function workerCounts(request: import("@playwright/test").APIRequestContext) {
  const res = await request.get("http://e2e-fixtures:4101/counts");
  expect(res.status()).toBe(200);
  return (await res.json()) as {
    probes: number;
    transforms: number;
    inspections: number;
    previews: number;
    stops: number;
  };
}

async function relayBytesRelayed(request: import("@playwright/test").APIRequestContext) {
  const res = await request.get("http://media-relay:8082/metrics");
  expect(res.status()).toBe(200);
  const text = await res.text();
  let total = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("suyori_media_relay_bytes_relayed")) {
      const value = Number(line.trim().split(/\s+/).at(-1));
      if (Number.isFinite(value)) total += value;
    }
  }
  return total;
}

test("Real Chromium WebGPU playback of HEVC 10-bit FLAC multi-audio ASS MKV with zero FFmpeg transforms, plus forced progressive fallback via media-relay", async ({
  request,
}) => {
  test.setTimeout(180_000);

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

    // 1. WebGPU happy path: real HEVC 10-bit MKV + FLAC + multi-audio + styled ASS + embedded font.
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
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

    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("blob:") || url.startsWith("data:")) return;
      const parsed = new URL(url);
      if (watchingPlayback && parsed.origin !== ORIGIN) {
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
          headers: { "Retry-After": "1" },
          body: "transient slow-network fault",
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

      const playerEl = page.getByTestId("cinema-player");
      await expect(playerEl).toBeVisible();
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="cinema-player"]');
          return (
            el?.getAttribute("data-engine") === "webgpu" &&
            Boolean(el?.getAttribute("data-webgpu-route"))
          );
        },
        null,
        { timeout: 30_000 },
      );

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
      const shot1 = await page.screenshot();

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
      const count2 = Number(
        /^(\d+)/.exec(
          (await page.getByTestId("stats-frames").textContent()) ?? "",
        )?.[1] ?? 0,
      );
      expect(count2).toBeGreaterThan(count1);
      const shot2 = await page.screenshot();
      expect(shot1.equals(shot2)).toBe(false);

      await toggleStatsForNerds(page, false);

      // Verify embedded ASS subtitle track + TrueType font mounts JASSUB overlay,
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

      // Zero page or console errors prior to intentional fault injection.
      expect(errors).toEqual([]);

      // Verify seeking under simulated slow network + transient 503 recovery.
      delayMs = 120;
      transientErrorsRemaining = 1;
      await revealHud(page);
      const timeline = page.getByRole("slider", { name: /Seek/i });
      const box = await timeline.boundingBox();
      expect(box).toBeTruthy();
      await page.mouse.click(
        box!.x + box!.width * 0.55,
        box!.y + box!.height / 2,
      );
      await page.waitForTimeout(1200);
      delayMs = 0;
      const timeReadout = await page.getByTestId("player-time").textContent();
      expect(timeReadout ?? "").toMatch(/00:(0[5-9]|1[0-9]|2[0-5])/);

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
    let watchingFallback = false;
    fallbackPage.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("blob:") || url.startsWith("data:")) return;
      if (watchingFallback && new URL(url).origin !== ORIGIN) fallbackExternal.push(url);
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

      const video = await waitForVideo(fallbackPage);
      await frames(video);
      await frames(video);
      expect(
        await video.evaluate((el: HTMLVideoElement) => el.currentTime),
      ).toBeGreaterThan(1.1);

      const afterFallback = await workerCounts(request);
      expect(afterFallback.transforms).toBe(beforeFallback.transforms + 1);
      expect(await relayBytesRelayed(request)).toBeGreaterThan(relayBytesBefore);
      expect(fallbackExternal).toEqual([]);

      await exitPlayer(fallbackPage);
      await expect.poll(() => sessions(request)).toBe(0);
    } finally {
      await fallbackCtx.close();
    }
  } finally {
    await browser.close();
  }
});
