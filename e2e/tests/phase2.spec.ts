import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const WEB_URL = process.env.E2E_WEB_URL || "http://client-web:8080";
const OPS_URL = process.env.E2E_OPS_URL || "http://ops-ui:8090";
const FIXTURES_URL = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test.describe("Milestone 1 Phase 2: Post-restart persistence, playback, sync-back & ops-ui", () => {
  test("session & library survive core restart, video decodes with subtitles, progress syncs to AniList, and ops-ui reflects circuit breaker", async ({
    browser,
    request,
  }) => {
    const storagePath = path.join(STATE_DIR, "alice-state.json");
    expect(fs.existsSync(storagePath)).toBeTruthy();

    // 1. Restore Alice's HttpOnly session after hard `core` container restart
    const aliceCtx = await browser.newContext({ storageState: storagePath });
    const alicePage = await aliceCtx.newPage();
    alicePage.on("pageerror", (err) => console.error("[alice-p2 pageerror]", err));
    alicePage.on("console", (msg) => {
      if (msg.type() === "error") console.error("[alice-p2 console.error]", msg.text());
    });
    await alicePage.goto(WEB_URL);

    await expect(alicePage.getByTestId("user-display-name")).toContainText("Alice Operator");
    await expect(alicePage.getByText("Frieren: Beyond Journey's End").first()).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling")).toHaveCount(0);

    // 2. Open Frieren, verify real Chromium HTML5 <video> decoding, seeking, and WebVTT subtitles
    await alicePage.getByText("Frieren: Beyond Journey's End").first().click();

    const video = alicePage.locator("video").first();
    await expect(video).toBeVisible();

    await alicePage.waitForFunction(() => {
      const el = document.querySelector("video");
      return Boolean(el && el.readyState >= 2 && el.videoWidth > 0 && el.videoHeight > 0);
    });

    const dims = await video.evaluate((el) => ({
      width: (el as HTMLVideoElement).videoWidth,
      height: (el as HTMLVideoElement).videoHeight,
      duration: (el as HTMLVideoElement).duration,
      src: (el as HTMLVideoElement).currentSrc,
    }));
    expect(dims.width).toBeGreaterThan(0);
    expect(dims.height).toBeGreaterThan(0);
    expect(dims.duration).toBeGreaterThan(3);
    expect(dims.src).toContain("/plugins/storage_local/files/");

    // Start muted playback and verify currentTime genuinely advances
    await video.evaluate(async (el) => {
      const v = el as HTMLVideoElement;
      v.muted = true;
      await v.play();
    });
    await alicePage.waitForFunction(() => {
      const el = document.querySelector("video");
      return Boolean(el && el.currentTime >= 0.4);
    });

    // Seek into subtitle window (2.0s) and verify live subtitle cue renders
    await video.evaluate((el) => {
      const v = el as HTMLVideoElement;
      v.currentTime = 2.0;
    });
    await expect(alicePage.getByTestId("active-subtitle-cue")).toContainText(
      "Frieren E2E Subtitle Cue",
    );

    // Seek past 90% completion threshold and pause so ReportPlaybackProgress auto-marks watched & syncs back
    await video.evaluate((el) => {
      const v = el as HTMLVideoElement;
      v.currentTime = Math.max(0.5, v.duration * 0.92);
      v.pause();
    });

    // Wait briefly and navigate back to Browse so PlayerView unmounts and calls StopPlaybackSession
    await alicePage.waitForTimeout(1500);
    await alicePage.getByTestId("nav-browse").click();

    // 3. Verify real outbound progress sync-back recorded on AniList fixture
    await expect
      .poll(
        async () => {
          const stateResp = await request.get(`${FIXTURES_URL}/admin/anilist/state`);
          const data = await stateResp.json();
          const pushes = (data.recordedPushes || []) as Array<{
            user: string;
            mediaId: number;
            progress: number;
          }>;
          return pushes.some(
            (p) => p.user === "alice_al" && p.mediaId === 154587 && p.progress >= 1,
          );
        },
        { timeout: 20_000 },
      )
      .toBeTruthy();

    // 4. Fault injection: fail AniList GraphQL to trip circuit breaker (threshold=2, cooldown=5s)
    await request.post(`${FIXTURES_URL}/admin/faults`, {
      data: { failAniListGraphql: true },
    });

    await alicePage.getByTestId("nav-settings").click();
    for (let i = 0; i < 3; i += 1) {
      await alicePage.getByTestId("sync-now-button").click();
      await alicePage.waitForTimeout(600);
    }

    // Open isolated ops-ui and verify live diagnostics + degraded/open circuit breaker visibility
    const opsCtx = await browser.newContext();
    const opsPage = await opsCtx.newPage();
    await opsPage.goto(OPS_URL);

    await expect(opsPage.getByText("Suyori Ops")).toBeVisible();
    await expect(opsPage.getByTestId("ops-error-banner")).toHaveCount(0);
    await opsPage.getByRole("tab", { name: "Plugin Health" }).click();
    await expect(opsPage.getByText("library_anilist", { exact: true })).toBeVisible();
    await expect(opsPage.getByText("storage_local", { exact: true })).toBeVisible();
    await expect(opsPage.getByText(/OPEN|DEGRADED|UNHEALTHY/i).first()).toBeVisible();

    // 5. Restore upstream AniList, wait out 5s circuit-breaker cooldown, verify clean recovery
    await request.post(`${FIXTURES_URL}/admin/faults`, {
      data: { failAniListGraphql: false },
    });
    await alicePage.waitForTimeout(6000);

    await alicePage.getByTestId("sync-now-button").click();
    await expect(alicePage.getByTestId("sync-status-message")).toContainText("Sync complete");

    await opsCtx.close();
    await aliceCtx.close();
  });
});
