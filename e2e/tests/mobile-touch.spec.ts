import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { sessions, waitForVideo, watchErrors } from "./playback";
import { assertSignedIn, openTitleDetails } from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

async function scrubTimelineTouch(
  timeline: Locator,
  fromFraction: number,
  toFraction: number,
): Promise<void> {
  await timeline.evaluate(
    (el: HTMLInputElement, { from, to }) => {
      const box = el.getBoundingClientRect();
      const y = box.top + box.height / 2;
      const startX = box.left + box.width * from;
      const midX = box.left + box.width * ((from + to) / 2);
      const endX = box.left + box.width * to;
      const common = {
        bubbles: true,
        cancelable: true,
        pointerId: 7,
        pointerType: "touch",
        isPrimary: true,
        clientY: y,
      };
      el.dispatchEvent(new PointerEvent("pointerdown", { ...common, clientX: startX }));
      el.dispatchEvent(new PointerEvent("pointermove", { ...common, clientX: midX }));
      el.dispatchEvent(new PointerEvent("pointermove", { ...common, clientX: endX }));
      el.dispatchEvent(new PointerEvent("pointerup", { ...common, clientX: endX }));
    },
    { from: fromFraction, to: toFraction },
  );
}

async function getStageBox(page: Page) {
  const stage = page.getByTestId("cinema-player");
  await expect(stage).toBeVisible();
  const box = await stage.boundingBox();
  if (!box || box.width <= 0 || box.height <= 0) {
    throw new Error("Cinema player stage bounding box unavailable");
  }
  return box;
}

test("Mobile touch cinema UX works in portrait (390x844) and landscape (844x390)", async ({
  browser,
  browserName,
  request,
}) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    ...(browserName === "chromium" ? { isMobile: true } : {}),
    storageState: path.join(state, "alice-state.json"),
  });

  try {
    const page = await ctx.newPage();
    const errors = watchErrors(page);

    await page.goto(origin);
    await assertSignedIn(page, "Alice Operator");
    const card = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, card);

    // Explicitly launch Episode 1 (16s direct WebM) so prior resume state cannot interfere.
    await page
      .locator(
        '[data-testid="episode-button"][data-episode-number="1"] button.episode-main-btn',
      )
      .click();
    const video = await waitForVideo(page);
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      el.currentTime = 1.0;
      await el.play();
    });
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused))
      .toBe(true);

    const hud = page.getByTestId("cinema-hud");
    // Wait for initial auto-hide while playing so HUD starts deterministically hidden.
    await expect(hud).toHaveAttribute("data-hud-visible", "false", {
      timeout: 8_000,
    });

    // Reset near start for ample headroom during touch gesture checks.
    await video.evaluate((el: HTMLVideoElement) => {
      el.currentTime = 1.5;
    });
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) => !el.seeking && el.currentTime <= 3.5,
        ),
      )
      .toBe(true);

    const portraitBox = await getStageBox(page);
    const centerX = portraitBox.x + portraitBox.width * 0.5;
    const centerY = portraitBox.y + portraitBox.height * 0.5;
    const upperStageY = portraitBox.y + portraitBox.height * 0.25;

    // 1. Single touch tap toggles HUD visibility ON without pausing playback.
    await page.touchscreen.tap(centerX, centerY);
    await expect(hud).toHaveAttribute("data-hud-visible", "true", {
      timeout: 3_000,
    });
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
    await expect(page.getByTestId("mobile-center-transport")).toBeVisible();
    await expect(page.getByTestId("mobile-skip-back")).toBeVisible();
    await expect(page.getByTestId("mobile-play-toggle")).toBeVisible();
    await expect(page.getByTestId("mobile-skip-forward")).toBeVisible();
    await expect(page.getByTestId("player-play-toggle")).toBeHidden();

    // Single touch tap on empty stage area toggles HUD OFF without pausing playback.
    await page.touchscreen.tap(centerX, upperStageY);
    await expect(hud).toHaveAttribute("data-hud-visible", "false", {
      timeout: 3_000,
    });
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);

    // 2. Touch double-tap right 33% seeks +10s without pausing or flashing HUD.
    await video.evaluate((el: HTMLVideoElement) => {
      el.currentTime = 1.5;
    });
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) => !el.seeking && el.currentTime <= 3.5,
        ),
      )
      .toBe(true);
    const rightX = portraitBox.x + portraitBox.width * 0.85;
    const leftX = portraitBox.x + portraitBox.width * 0.15;
    await page.touchscreen.tap(rightX, centerY);
    await page.touchscreen.tap(rightX, centerY);

    const ripple = page.getByTestId("seek-ripple-feedback");
    await expect(ripple).toBeVisible({ timeout: 3_000 });
    await expect(ripple).toHaveAttribute("data-side", "right");
    await expect(ripple).toContainText("+10s");
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThanOrEqual(9.5);
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
    await expect(hud).toHaveAttribute("data-hud-visible", "false");
    await expect(ripple).toHaveCount(0, { timeout: 3_000 });

    // 3. Touch double-tap left 33% seeks -10s without pausing or flashing HUD.
    await page.touchscreen.tap(leftX, centerY);
    await page.touchscreen.tap(leftX, centerY);

    await expect(ripple).toBeVisible({ timeout: 3_000 });
    await expect(ripple).toHaveAttribute("data-side", "left");
    await expect(ripple).toContainText("-10s");
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeLessThanOrEqual(4.5);
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
    await expect(hud).toHaveAttribute("data-hud-visible", "false");
    await expect(ripple).toHaveCount(0, { timeout: 3_000 });

    // 4. Centered -10s / Play-Pause / +10s buttons work when HUD is visible.
    await page.touchscreen.tap(centerX, centerY);
    await expect(hud).toHaveAttribute("data-hud-visible", "true", {
      timeout: 3_000,
    });
    await expect(page.getByTestId("mobile-center-transport")).toBeVisible();

    await video.evaluate((el: HTMLVideoElement) => {
      el.currentTime = 2.0;
    });
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) => !el.seeking && el.currentTime <= 4.0,
        ),
      )
      .toBe(true);
    await page.getByTestId("mobile-skip-forward").tap();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThanOrEqual(10.0);

    await page.getByTestId("mobile-skip-back").tap();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeLessThanOrEqual(4.5);

    await page.getByTestId("mobile-play-toggle").tap();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.paused))
      .toBe(true);
    await expect(page.getByTestId("mobile-play-toggle")).toHaveAttribute(
      "aria-label",
      "Play",
    );

    // 5. Touch timeline scrubbing updates video time cleanly (while paused so HUD stays pinned).
    const timeline = page.getByTestId("player-timeline");
    await expect(timeline).toBeVisible();
    await scrubTimelineTouch(timeline, 0.2, 0.55);
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThanOrEqual(7.0);
    expect(
      await video.evaluate((el: HTMLVideoElement) => el.currentTime),
    ).toBeLessThanOrEqual(10.5);
    const timeReadout = (await page.getByTestId("player-time").textContent()) ?? "";
    expect(timeReadout).not.toContain("--:--");
    expect(timeReadout).toMatch(/00:0[789]|00:10/);

    // Resume playback via centered play button.
    await page.getByTestId("mobile-play-toggle").tap();
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused))
      .toBe(true);

    // 6. Landscape mobile viewport (844x390): zero overflow, single-tap HUD toggle & double-tap seek.
    await page.setViewportSize({ width: 844, height: 390 });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    await video.evaluate((el: HTMLVideoElement) => {
      el.currentTime = 1.5;
    });
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement) => !el.seeking && el.currentTime <= 3.5,
        ),
      )
      .toBe(true);
    const landBox = await getStageBox(page);
    const landCenterX = landBox.x + landBox.width * 0.5;
    const landCenterY = landBox.y + landBox.height * 0.5;
    const landClearX = landBox.x + landBox.width * 0.2;
    const landRightX = landBox.x + landBox.width * 0.85;

    if ((await hud.getAttribute("data-hud-visible")) === "true") {
      await page.touchscreen.tap(landClearX, landCenterY);
      await expect(hud).toHaveAttribute("data-hud-visible", "false", {
        timeout: 3_000,
      });
    }
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);

    await page.touchscreen.tap(landRightX, landCenterY);
    await page.touchscreen.tap(landRightX, landCenterY);
    await expect(ripple).toBeVisible({ timeout: 3_000 });
    await expect(ripple).toHaveAttribute("data-side", "right");
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThanOrEqual(9.5);
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
    await expect(hud).toHaveAttribute("data-hud-visible", "false");
    await expect(ripple).toHaveCount(0, { timeout: 3_000 });

    // Reveal HUD via touch tap and exit cleanly.
    await page.touchscreen.tap(landCenterX, landCenterY);
    await expect(hud).toHaveAttribute("data-hud-visible", "true", {
      timeout: 3_000,
    });
    const stopped = page.waitForResponse((r) =>
      r.url().endsWith("/StopPlaybackSession"),
    );
    await page.getByTestId("player-back-button").tap();
    const reply = await stopped;
    expect(reply.status()).toBe(200);
    expect((await reply.json()).released).toBe(true);
    await expect(page.getByTestId("detail-play-button")).toBeVisible();
    await expect.poll(() => sessions(request)).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await ctx.close();
  }
});
