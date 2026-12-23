import path from "node:path";
import {
  expect,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { seek, waitForVideo, watchErrors } from "./playback";
import {
  assertSignedIn,
  closeSettings,
  exitPlayer,
  openSettings,
  openTitleDetails,
  revealHud,
} from "./ui";

async function openWatchTogether(page: Page) {
  await revealHud(page);
  const popover = page.getByTestId("watch-together-popover");
  if (!(await popover.isVisible())) {
    await page.getByTestId("player-wt-button").click();
    await expect(popover).toBeVisible();
  }
  return popover;
}

export async function roomSync(
  browser: Browser,
  host: Page,
  player: Locator,
  stateDir: string,
) {
  const guestContext = await browser.newContext({
    storageState: path.join(stateDir, "bob-state.json"),
  });
  const guest = await guestContext.newPage();
  const errors = watchErrors(guest);
  const peerUrl = process.env.E2E_PEER_URL || "http://client-peer:8080";
  await guest.goto(peerUrl);
  await assertSignedIn(guest, "Bob Member");
  const guestCard = guest
    .getByTestId("media-card")
    .filter({ hasText: "Frieren: Beyond Journey's End" })
    .first();
  await openTitleDetails(guest, guestCard);
  await guest.getByTestId("detail-play-button").click();
  const other = await waitForVideo(guest);
  await seek(other, 0.25);
  const received = [0, 0];
  for (const [index, page] of [host, guest].entries()) {
    page.on("websocket", (ws) => {
      if (!new URL(ws.url()).pathname.startsWith("/ws/watch-together/")) return;
      ws.on("framereceived", () => {
        received[index]++;
      });
    });
  }

  const hostPopover = await openWatchTogether(host);
  await hostPopover.getByTestId("room-create").click();
  await expect(hostPopover.getByTestId("room-status")).toContainText("Live");
  const id = (await hostPopover.getByTestId("room-id").textContent())?.trim();
  if (!id) throw new Error("No room ID");

  const guestPopover = await openWatchTogether(guest);
  await guestPopover.getByTestId("room-input").fill(id);
  await guestPopover.getByTestId("room-join").click();
  await expect(guestPopover.getByTestId("room-status")).toContainText("Live");
  await expect(host.getByTestId("hud-room-pill")).toContainText(/2 watching/);

  const time = (video: Locator) =>
    video.evaluate((el: HTMLVideoElement) => el.currentTime);
  const paused = (video: Locator) =>
    video.evaluate((el: HTMLVideoElement) => el.paused);
  await seek(player, 6.5);
  await expect.poll(() => time(other)).toBeCloseTo(6.5, 0);
  await player.evaluate((el: HTMLVideoElement) => el.play());
  await expect.poll(() => paused(other)).toBe(false);
  await expect.poll(() => time(other)).toBeGreaterThan(7.1);
  await player.evaluate((el: HTMLVideoElement) => el.pause());
  await expect.poll(() => paused(other)).toBe(true);
  await expect
    .poll(async () => Math.abs((await time(player)) - (await time(other))))
    .toBeLessThan(0.45);
  await seek(player, 11.25);
  await expect.poll(() => time(other)).toBeCloseTo(11.25, 0);
  for (const count of received) expect(count).toBeGreaterThanOrEqual(4);

  await guestPopover.getByTestId("room-leave").click();
  await expect(guestPopover.getByTestId("room-create")).toBeVisible();
  await hostPopover.getByTestId("room-leave").click();
  await expect(hostPopover.getByTestId("room-create")).toBeVisible();
  await hostPopover
    .getByRole("button", { name: "Close Watch Together" })
    .click();
  await expect(hostPopover).toHaveCount(0);

  await exitPlayer(guest);
  const settings = await openSettings(guest, "Playback");
  await settings.getByLabel("Auto-skip intro").check();
  await settings.getByLabel("Auto-skip outro").check();
  await settings.getByRole("button", { name: "Save Preferences" }).click();
  await expect(settings.getByText("Playback preferences updated.")).toBeVisible();
  await closeSettings(guest);

  await guest.getByTestId("detail-play-button").click();
  const replayed = await waitForVideo(guest);
  await seek(replayed, 0);
  await replayed.evaluate((el: HTMLVideoElement) => el.play());
  await expect
    .poll(() => time(replayed), { timeout: 4000 })
    .toBeGreaterThanOrEqual(5);
  // Deliberately rewinding into an intro should not force another skip.
  await replayed.evaluate((el: HTMLVideoElement) => {
    el.currentTime = 1;
  });
  await expect(guest.getByTestId("skip-segment")).toContainText("Skip Intro");
  await expect
    .poll(
      async () => {
        const position = await time(replayed);
        return position > 1.5 && position < 4.8;
      },
      { timeout: 3000 },
    )
    .toBe(true);
  // At quarter speed natural progress cannot reach the end within this window.
  await replayed.evaluate((el: HTMLVideoElement) => {
    el.playbackRate = 0.25;
    el.currentTime = 13.2;
  });
  await expect
    .poll(() => time(replayed), { timeout: 4000 })
    .toBeGreaterThanOrEqual(15.5);
  await replayed.evaluate((el: HTMLVideoElement) => el.pause());
  await exitPlayer(guest);
  expect(errors).toEqual([]);
  await guestContext.close();
}
