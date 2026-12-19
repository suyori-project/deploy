import path from "node:path";
import {
  expect,
  type Browser,
  type Page,
  type Locator,
} from "@playwright/test";
import { seek, waitForVideo, watchErrors } from "./playback";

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
  await expect(guest.getByTestId("user-display-name")).toContainText(
    "Bob Member",
  );
  await guest.getByText("Frieren: Beyond Journey's End").first().click();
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
  await host.getByTestId("room-create").click();
  await expect(host.getByTestId("room-status")).toContainText("Live");
  const id = await host.getByTestId("room-id").textContent();
  if (!id) throw new Error("No room ID");
  await guest.getByTestId("room-input").fill(id);
  await guest.getByTestId("room-join").click();
  await expect(guest.getByTestId("room-status")).toContainText("Live");
  await expect(host.getByText(/2 watching/)).toBeVisible();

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

  await guest.getByTestId("room-leave").click();
  await expect(guest.getByTestId("room-create")).toBeVisible();
  await host.getByTestId("room-leave").click();
  await expect(host.getByTestId("room-create")).toBeVisible();
  const closed = guest.waitForResponse((r) =>
    r.url().endsWith("/StopPlaybackSession"),
  );
  await guest.getByTestId("nav-settings").click();
  const response = await closed;
  expect((await response.json()).released).toBe(true);
  await guest.getByLabel("Automatically skip intro segments").check();
  await guest.getByLabel("Automatically skip outro segments").check();
  await guest.getByRole("button", { name: "Save Preferences" }).click();
  await expect(guest.getByText("Playback preferences updated.")).toBeVisible();
  await guest.getByTestId("nav-now-playing").click();
  await waitForVideo(guest);
  await seek(other, 0);
  await other.evaluate((el: HTMLVideoElement) => el.play());
  await expect
    .poll(() => time(other), { timeout: 4000 })
    .toBeGreaterThanOrEqual(5);
  // Deliberately rewinding into an intro should not force another skip.
  await other.evaluate((el: HTMLVideoElement) => {
    el.currentTime = 1;
  });
  await expect(guest.getByTestId("skip-segment")).toHaveText("Skip Intro");
  await expect
    .poll(
      async () => {
        const position = await time(other);
        return position > 1.5 && position < 4.8;
      },
      { timeout: 3000 },
    )
    .toBe(true);
  // At quarter speed natural progress cannot reach the end within this window.
  await other.evaluate((el: HTMLVideoElement) => {
    el.playbackRate = 0.25;
    el.currentTime = 13.2;
  });
  await expect
    .poll(() => time(other), { timeout: 4000 })
    .toBeGreaterThanOrEqual(15.5);
  await other.evaluate((el: HTMLVideoElement) => el.pause());
  const stopped = guest.waitForResponse((r) =>
    r.url().endsWith("/StopPlaybackSession"),
  );
  await guest.getByTestId("nav-browse").click();
  expect((await (await stopped).json()).released).toBe(true);
  expect(errors).toEqual([]);
  await guestContext.close();
}
