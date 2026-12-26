import { verifyRecovery } from "./health";
import { recoverAfterRestart } from "./outbox";
import {
  chooseCaption,
  clearLibraryFields,
  frames,
  styledSubtitles,
  verifyTrackPickerPipIsolation,
  waitForVideo,
  watchErrors,
} from "./playback";
import { roomSync } from "./rooms";
import {
  assertSignedIn,
  exitPlayer,
  openEpisodeVersionsModal,
  openSettings,
  openTitleDetails,
  revealHud,
  toggleStatsForNerds,
} from "./ui";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const WEB_URL = process.env.E2E_WEB_URL || "http://client-web:8080";
const OPS_URL = process.env.E2E_OPS_URL || "http://ops-ui:8090";
const FIXTURES_URL = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test.describe("Phase 2: Post-restart persistence, playback, sync-back & ops-ui", () => {
  test("session & library survive core restart, Title Details & Cinema Player HUD work end-to-end, progress syncs to AniList, and ops-ui reflects circuit breaker", async ({
    browser,
    request,
  }) => {
    test.setTimeout(165_000);
    await recoverAfterRestart(request);
    const storagePath = path.join(STATE_DIR, "alice-state.json");
    expect(fs.existsSync(storagePath)).toBeTruthy();

    // 1. Restore Alice's HttpOnly session after hard `core` container restart
    const aliceCtx = await browser.newContext({ storageState: storagePath });
    const alicePage = await aliceCtx.newPage();
    const errors = watchErrors(alicePage);
    await alicePage.goto(WEB_URL);

    await assertSignedIn(alicePage, "Alice Operator");
    const frierenCard = alicePage
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await expect(frierenCard).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling")).toHaveCount(0);

    const poster = frierenCard.locator("img");
    await expect
      .poll(() => poster.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    await verifyRecovery(request);

    // 2. Card click opens Title Details with 0 ResolvePlayback calls
    await openTitleDetails(alicePage, frierenCard);

    // 3. Per-episode Versions menu calls ListPlaybackOptions without opening a playback session
    const { dialog: versionsDialog } = await openEpisodeVersionsModal(
      alicePage,
      alicePage.getByTestId("episode-button").first(),
    );
    await expect(versionsDialog.getByTestId("stream-option-row").first()).toBeVisible();
    await versionsDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(versionsDialog).toBeHidden();

    // 4. Inline library notes & score edit on Title Details
    await clearLibraryFields(alicePage);

    // 5. 1-click best-ranked playback opens Cinema Player (zero native controls, hidden diagnostics)
    await alicePage.getByTestId("detail-play-button").click();

    const video = await waitForVideo(alicePage);
    expect(
      await video.evaluate((el: HTMLVideoElement) =>
        el.currentSrc.includes("/media/streams/"),
      ),
    ).toBe(true);
    await expect(alicePage.getByTestId("stats-for-nerds")).toHaveCount(0);
    expect(
      (await alicePage.locator("body").innerText()).includes("FallbackTrace"),
    ).toBe(false);

    // Verify Stats for Nerds opens only via the secondary settings gear menu
    await toggleStatsForNerds(alicePage, true);
    await expect(alicePage.getByTestId("stats-for-nerds")).toContainText(
      "FallbackTrace",
    );
    await expect(alicePage.getByTestId("stats-renderer")).toContainText(
      /HTML5|HLS|Matroska|WebGPU/i,
    );
    await toggleStatsForNerds(alicePage, false);

    // Verify HUD auto-hides while playing and reveals on pointer motion
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      await el.play();
    });
    await expect(alicePage.getByTestId("cinema-hud")).toHaveAttribute(
      "data-hud-visible",
      "false",
      { timeout: 6_000 },
    );
    await revealHud(alicePage);

    // Verify disablePictureInPicture isolation while TrackPickerPopover is open
    // (and when document.pictureInPictureEnabled is false), plus clean close via ×.
    await verifyTrackPickerPipIsolation(alicePage, video);

    await frames(video);
    await styledSubtitles(alicePage, video, { verifyLock: true });
    await roomSync(browser, alicePage, video, STATE_DIR);
    await chooseCaption(alicePage, /SRT/i);
    await video.evaluate((v: HTMLVideoElement) => {
      v.currentTime = 2;
    });
    await expect(alicePage.getByTestId("active-subtitle-cue")).toContainText(
      "Un autre voyage",
    );
    await expect
      .poll(() =>
        video.evaluate((v: HTMLVideoElement) => {
          const cue = v.textTracks[0]?.activeCues?.[0];
          return cue instanceof VTTCue ? cue.text : "";
        }),
      )
      .toContain("Un autre voyage");
    expect(errors).toEqual([]);
    await chooseCaption(alicePage, /VTT/i);
    await video.evaluate((el) => {
      const v = el as HTMLVideoElement;
      v.pause();
      v.currentTime = 2.0;
    });
    await expect(alicePage.getByTestId("active-subtitle-cue")).toContainText(
      "Frieren E2E Subtitle Cue",
    );

    const watched = alicePage.waitForResponse(
      (r) =>
        r.url().endsWith("/ReportPlaybackProgress") &&
        r.request().postDataJSON().positionSeconds >= 14,
    );
    await video.evaluate((el) => {
      const v = el as HTMLVideoElement;
      v.currentTime = Math.max(0.5, v.duration * 0.92);
      v.pause();
    });

    const watchedResp = await watched;
    expect(watchedResp.status()).toBe(200);
    expect((await watchedResp.json()).autoMarkedWatched).toBe(true);
    await exitPlayer(alicePage);

    // Verify immediate live scrobble reflection on Title Details without reload
    await expect(
      alicePage
        .locator('[data-testid="episode-button"][data-episode-number="1"]')
        .getByLabel("Watched"),
    ).toBeVisible();
    await expect(alicePage.getByTestId("detail-play-button")).toContainText(
      /Resume\s+(?:Ep\s*2|S\d+E0*2)/i,
    );

    // 6. Verify real outbound progress sync-back recorded on AniList fixture
    await expect
      .poll(
        async () => {
          const stateResp = await request.get(
            `${FIXTURES_URL}/admin/anilist/state`,
          );
          const data = await stateResp.json();
          const pushes = (data.recordedPushes || []) as Array<{
            user: string;
            mediaId: number;
            progress: number;
          }>;
          return pushes.some(
            (p) =>
              p.user === "alice_al" && p.mediaId === 154587 && p.progress >= 1,
          );
        },
        { timeout: 20_000 },
      )
      .toBeTruthy();

    // 7. Fault injection: fail AniList GraphQL to trip circuit breaker (threshold=5, cooldown=5s)
    await request.post(`${FIXTURES_URL}/admin/faults`, {
      data: { failAniListGraphql: true },
    });

    await openSettings(alicePage, "Trackers & Sync");
    for (let i = 0; i < 6; i += 1) {
      const syncing = alicePage.waitForResponse((r) =>
        r.url().endsWith("/TriggerLibrarySync"),
      );
      await alicePage.getByTestId("sync-now-button").click();
      const failed = await syncing;
      expect(failed.status()).toBe(503);
      expect((await failed.json()).code).toBe("unavailable");
    }

    // Open isolated ops-ui and verify live diagnostics + degraded/open circuit breaker visibility
    const opsCtx = await browser.newContext();
    const opsPage = await opsCtx.newPage();
    await opsPage.goto(OPS_URL);

    await expect(opsPage.getByText("Suyori Ops")).toBeVisible();
    await expect(opsPage.getByTestId("ops-error-banner")).toHaveCount(0);
    await opsPage.getByRole("tab", { name: "Plugin Health" }).click();
    await expect(
      opsPage.getByText("library_anilist", { exact: true }),
    ).toBeVisible();
    await expect(
      opsPage.getByText("storage_local", { exact: true }),
    ).toBeVisible();
    const trackerRow = opsPage.getByRole("row").filter({
      has: opsPage.getByText("library_anilist", { exact: true }),
    });
    await expect(trackerRow).toContainText(/OPEN|DEGRADED|UNHEALTHY/i);

    // 8. Restore upstream AniList, wait out 5s circuit-breaker cooldown, verify clean recovery
    await request.post(`${FIXTURES_URL}/admin/faults`, {
      data: { failAniListGraphql: false },
    });
    await verifyRecovery(request);
    const resumed = alicePage.waitForResponse((r) =>
      r.url().endsWith("/TriggerLibrarySync"),
    );
    await alicePage.getByTestId("sync-now-button").click();
    expect((await resumed).status()).toBe(200);
    await expect(alicePage.getByTestId("sync-status-message")).toContainText(
      "Sync complete",
    );

    await verifyRecovery(request);
    await opsCtx.close();
    await aliceCtx.close();
  });
});
