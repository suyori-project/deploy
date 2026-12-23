import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { seek, waitForVideo, watchErrors } from "./playback";
import {
  assertCleanSignIn,
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  openVersionsModal,
  revealHud,
  toggleStatsForNerds,
} from "./ui";
import { captureSurface, navigateApp, VIEWPORTS } from "./visual";

const WEB_URL = process.env.E2E_WEB_URL || "http://client-web:8080";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test.describe("Multi-viewport visual verification gate", () => {
  for (const vp of VIEWPORTS) {
    test(`captures and audits all 7 core surfaces at ${vp.name} (${vp.width}x${vp.height})`, async ({
      browser,
    }) => {
      test.setTimeout(150_000);
      const storagePath = path.join(STATE_DIR, "alice-state.json");
      expect(fs.existsSync(storagePath)).toBeTruthy();

      // 1. Sign-In screen (unauthenticated)
      const unauthCtx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
      });
      try {
        const signInPage = await unauthCtx.newPage();
        const pageErrors: string[] = [];
        signInPage.on("pageerror", (err) => pageErrors.push(err.message));
        await signInPage.goto(WEB_URL);
        await assertCleanSignIn(signInPage);
        await captureSurface(signInPage, vp.name, "sign-in");
        expect(pageErrors).toEqual([]);
      } finally {
        await unauthCtx.close();
      }

      // 2. Authenticated surfaces across the full viewer journey
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        storageState: storagePath,
      });
      try {
        const page = await ctx.newPage();
        const errors = watchErrors(page);
        await page.goto(WEB_URL);
        await assertSignedIn(page, "Alice Operator");

        // Home
        const frierenCard = page
          .getByTestId("media-card")
          .filter({ hasText: "Frieren: Beyond Journey's End" })
          .first();
        await expect(frierenCard).toBeVisible();
        await captureSurface(page, vp.name, "home");

        // Discover & natural search
        await navigateApp(page, "discover");
        const searchField = page.getByLabel("Search titles");
        await expect(searchField).toBeVisible();
        const searched = page.waitForResponse(
          (r) =>
            r.url().endsWith("/SearchMedia") &&
            r.request().postDataJSON()?.query === "Frieren",
        );
        await searchField.fill("Frieren");
        await searchField.press("Enter");
        expect((await searched).status()).toBe(200);
        await expect(page.getByTestId("media-card").first()).toBeVisible();
        await captureSurface(page, vp.name, "discover");

        // Airing Calendar
        const scheduleLoaded = page.waitForResponse((r) =>
          r.url().endsWith("/GetAiringSchedule"),
        );
        await navigateApp(page, "calendar");
        expect((await scheduleLoaded).status()).toBe(200);
        await expect(
          page.getByRole("heading", { name: "Airing Schedule" }),
        ).toBeVisible();
        await captureSurface(page, vp.name, "calendar");

        // Library
        await navigateApp(page, "library");
        await expect(
          page.getByRole("heading", { name: "Library" }),
        ).toBeVisible();
        const libraryCard = page
          .getByTestId("media-card")
          .filter({ hasText: "Frieren: Beyond Journey's End" })
          .first();
        await expect(libraryCard).toBeVisible();
        await captureSurface(page, vp.name, "library");

        // Title Details (explicitly asserts 0 ResolvePlayback calls)
        await openTitleDetails(page, libraryCard);
        await expect(page.getByTestId("episode-button").first()).toBeVisible();
        await captureSurface(page, vp.name, "title-details");

        // Stream Selector via per-episode Versions (0 premature session opens)
        const ep3Versions = page
          .locator('[data-testid="episode-button"][data-episode-number="3"]')
          .getByTestId("episode-versions-button");
        const versionsTrigger =
          (await ep3Versions.count()) > 0
            ? ep3Versions
            : page.getByTestId("episode-versions-button").first();
        const { dialog } = await openVersionsModal(page, versionsTrigger);
        await expect(
          dialog.getByTestId("stream-option-row").first(),
        ).toBeVisible();
        await captureSurface(page, vp.name, "stream-selector");
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(dialog).toBeHidden();

        // Cinema Player — HUD visible (explicitly launch Episode 1 so prior progress doesn't jump to an unmapped episode)
        await page
          .locator(
            '[data-testid="episode-button"][data-episode-number="1"] button.episode-main-btn',
          )
          .click();
        const video = await waitForVideo(page);
        await seek(video, 2);
        await revealHud(page);
        await expect(page.getByTestId("stats-for-nerds")).toHaveCount(0);
        await captureSurface(page, vp.name, "cinema-player-hud-visible");

        // Cinema Player — HUD hidden (auto-hide during active playback)
        await video.evaluate(async (el: HTMLVideoElement) => {
          el.muted = true;
          await el.play();
        });
        await expect(page.getByTestId("cinema-hud")).toHaveAttribute(
          "data-hud-visible",
          "false",
          { timeout: 6_000 },
        );
        await captureSurface(page, vp.name, "cinema-player-hud-hidden");

        // Cinema Player — Stats for Nerds popover
        await seek(video, 2);
        await toggleStatsForNerds(page, true);
        await expect(page.getByTestId("stats-for-nerds")).toContainText(
          "FallbackTrace",
        );
        await captureSurface(page, vp.name, "cinema-player-stats", {
          allowDiagnostics: true,
        });
        await toggleStatsForNerds(page, false);

        await exitPlayer(page);
        expect(errors).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }
});
