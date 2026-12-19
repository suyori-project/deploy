import { expect, type Locator, type Page } from "@playwright/test";
import { seek } from "./playback";

const fixtures = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";

type Progress = {
  profileId: string;
  canonicalEpisodeId: string;
  playbackSessionId: string;
  positionSeconds: number;
  idempotencyKey: string;
};

// Only interrupt network traffic. Keep all successful responses on the real
// transport through to Core, the database and the linked tracker.
export async function replayProgress(
  page: Page,
  video: Locator,
  episodeId: string,
) {
  const context = page.context();
  const endpoint = "**/ReportPlaybackProgress";
  let restoredKey: string | undefined;
  let retriedAfterReload = false;
  const rejected = new Map<string, Progress>();
  await context.route(endpoint, (route) => {
    const body: Progress = route.request().postDataJSON();
    if (body.canonicalEpisodeId === episodeId && body.positionSeconds > 14) {
      rejected.set(body.idempotencyKey, body);
      if (restoredKey === body.idempotencyKey) retriedAfterReload = true;
    }
    return route.abort("internetdisconnected");
  });
  await seek(video, 14.85);
  await expect.poll(() => rejected.size).toBeGreaterThan(0);
  const first = [...rejected.values()][0];
  expect(first.idempotencyKey.length).toBeGreaterThan(0);
  const indicator = page.getByTestId("pending-progress");
  await expect(indicator).toBeVisible();
  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await context.setOffline(false);
  const stop = page.waitForResponse((r) =>
    r.url().endsWith("/StopPlaybackSession"),
  );
  await page.getByTestId("nav-browse").click();
  expect((await (await stop).json()).released).toBe(true);

  // Keep the RPC unavailable through a reload. A reconnect must deliver the
  // original event with its original identity, even after the player closed.
  restoredKey = first.idempotencyKey;
  await page.reload();
  await expect(page.getByTestId("user-display-name")).toContainText(
    "Alice Operator",
  );
  await expect(
    page.getByText("Frieren: Beyond Journey's End").first(),
  ).toBeVisible();
  await expect(indicator).toBeVisible();
  await expect.poll(() => retriedAfterReload).toBe(true);
  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await context.unroute(endpoint);
  const report = page.waitForResponse(
    (r) =>
      r.url().endsWith("/ReportPlaybackProgress") &&
      r.request().postDataJSON().idempotencyKey === first.idempotencyKey,
  );
  await context.setOffline(false);
  const response = await report;
  expect(response.status()).toBe(200);
  const replay: Progress = response.request().postDataJSON();
  expect(replay).toEqual(first);
  expect((await response.json()).autoMarkedWatched).toBe(true);
  const duplicate = await context.request.post(response.url(), { data: first });
  expect(duplicate.status()).toBe(200);
  expect(Boolean((await duplicate.json()).autoMarkedWatched)).toBe(false);
  await expect(indicator).toBeHidden();
  await expect
    .poll(async () => {
      const state = await context.request.get(
        fixtures + "/admin/anilist/state",
      );
      const { recordedPushes } = await state.json();
      return recordedPushes.some(
        (item: { user: string; mediaId: number; progress: number }) =>
          item.user === "alice_al" &&
          item.mediaId === 154587 &&
          item.progress >= 3,
      );
    })
    .toBe(true);
}
