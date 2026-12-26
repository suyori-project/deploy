import { expect, type Locator, type Page } from "@playwright/test";
import { seek } from "./playback";
import { assertSignedIn, exitPlayer } from "./ui";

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

  // Pause and drain any initial playback progress event before interrupting the
  // network so only the post-seek completion event enters the offline queue.
  await video.evaluate(
    (el: HTMLVideoElement) =>
      new Promise<void>((resolve) => {
        el.muted = true;
        if (el.paused) {
          resolve();
          return;
        }
        el.addEventListener("pause", () => resolve(), { once: true });
        el.pause();
      }),
  );
  await page.waitForTimeout(100);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          Object.keys(localStorage).filter((k) =>
            k.startsWith("suyori.progress.v1:"),
          ).length,
      ),
    )
    .toBe(0);

  let afterReload = false;
  let reloadedHead: Progress | undefined;
  const rejected = new Map<string, Progress>();
  const persistedByKey = new Map<string, Progress>();
  await context.route(endpoint, (route) => {
    const body: Progress = route.request().postDataJSON();
    if (body.canonicalEpisodeId === episodeId && body.positionSeconds > 14) {
      rejected.set(body.idempotencyKey, body);
      if (
        afterReload &&
        !reloadedHead &&
        persistedByKey.has(body.idempotencyKey)
      ) {
        reloadedHead = body;
      }
    }
    return route.abort("internetdisconnected");
  });
  await seek(video, 14.85);
  await expect.poll(() => rejected.size).toBeGreaterThan(0);
  const first = [...rejected.values()][0];
  expect(first.idempotencyKey.length).toBeGreaterThan(0);
  await exitPlayer(page);

  const indicator = page.getByRole("button", {
    name: /updates waiting to sync/i,
  });
  await expect(indicator).toBeVisible();
  const persisted = await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith("suyori.progress.v1:"))
      .map((k) => JSON.parse(localStorage.getItem(k) ?? "null")),
  );
  expect(persisted.length).toBeGreaterThan(0);
  for (const item of persisted as Progress[]) {
    expect(item.canonicalEpisodeId).toBe(episodeId);
    expect(item.positionSeconds).toBeGreaterThan(14);
    expect(item.idempotencyKey.length).toBeGreaterThan(0);
    persistedByKey.set(item.idempotencyKey, item);
  }
  expect(persistedByKey.has(first.idempotencyKey)).toBe(true);

  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await context.setOffline(false);

  // Keep the RPC unavailable through a reload. A reconnect must deliver the
  // original event with its original identity, even after the player closed.
  afterReload = true;
  await page.reload();
  await assertSignedIn(page, "Alice Operator");
  await expect(
    page.getByText("Frieren: Beyond Journey's End").first(),
  ).toBeVisible();
  await expect(indicator).toBeVisible();
  await expect.poll(() => reloadedHead !== undefined).toBe(true);
  const target = reloadedHead!;
  expect(target).toEqual(persistedByKey.get(target.idempotencyKey));
  await context.setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await context.unroute(endpoint);
  const report = page.waitForResponse(
    (r) =>
      r.url().endsWith("/ReportPlaybackProgress") &&
      r.request().postDataJSON().idempotencyKey === target.idempotencyKey,
  );
  await context.setOffline(false);
  const response = await report;
  expect(response.status()).toBe(200);
  const replay: Progress = response.request().postDataJSON();
  expect(replay).toEqual(target);
  expect((await response.json()).autoMarkedWatched).toBe(true);
  const duplicate = await context.request.post(response.url(), {
    data: target,
  });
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
