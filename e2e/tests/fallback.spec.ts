import path from "node:path";
import { expect, test } from "@playwright/test";
import { frames, seek, sessions, waitForVideo } from "./playback";
import {
  assertSignedIn,
  exitPlayer,
  openTitleDetails,
  toggleStatsForNerds,
} from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

test("failed client-side Matroska range reads recover with a real lossless remux", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });
  try {
    expect(await sessions(request)).toBe(0);
    const page = await context.newPage();
    await page.goto(origin);
    await assertSignedIn(page, "Alice Operator");
    const card = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, card);

    const media = "**/media/streams/**";
    let interrupted = 0;
    await context.route(media, (route) => {
      const input = route.request();
      if (
        input.resourceType() === "fetch" &&
        input.headers().range?.startsWith("bytes=0-")
      ) {
        interrupted++;
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    const direct = page.waitForResponse((r) =>
      r.url().endsWith("/ResolvePlayback"),
    );
    const retry = page.waitForResponse(
      (r) =>
        r.url().endsWith("/ResolvePlayback") &&
        !r.request().postDataJSON().client.directContainers.includes("mkv"),
    );
    const released = page.waitForResponse((r) =>
      r.url().endsWith("/StopPlaybackSession"),
    );
    await page.getByTestId("detail-play-button").click();
    const original = await direct;
    expect(original.request().postDataJSON().client.directContainers).toContain(
      "mkv",
    );
    const first = await original.json();
    expect(first.primaryStream.container).toBe("mkv");
    expect(first.primaryStream.deliveryMode).toContain("DIRECT");
    const fallback = await retry;
    expect(interrupted).toBe(1);
    expect(fallback.status()).toBe(200);
    const stopped = await released;
    expect(stopped.request().postDataJSON().playbackSessionId).toBe(
      first.primaryStream.sessionId,
    );
    expect((await stopped.json()).released).toBe(true);
    const resolved = await fallback.json();
    expect(resolved.selectedOptionId).toBe(first.selectedOptionId);
    expect(resolved.primaryStream.deliveryMode).toBe(
      "DELIVERY_MODE_LOSSLESS_REMUX",
    );
    expect(resolved.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    const video = await waitForVideo(page);
    await toggleStatsForNerds(page, true);
    await expect(page.getByTestId("stats-renderer")).toContainText("HTML5");
    await toggleStatsForNerds(page, false);
    expect(await sessions(request)).toBe(1);
    await seek(video, 8.5);
    await frames(video);
    await exitPlayer(page);
    await expect.poll(() => sessions(request)).toBe(0);
    expect([404, 410]).toContain(
      (
        await context.request.get(
          new URL(resolved.primaryStream.streamUrl, origin).href,
        )
      ).status(),
    );
  } finally {
    await context.close();
  }
});
