import { expect, type Page } from "@playwright/test";
import { openTitleDetails, revealHud } from "./ui";

// Hold only the return trip. Core must create the session and supply every
// response byte. The browser still sends the real stop RPC through the gateway.
export async function leaveDuringResolution(page: Page, mediaId: string) {
  await openTitleDetails(
    page,
    page.locator(`[data-testid=media-card][data-media-id="${mediaId}"]`).first(),
  );

  let release!: () => void;
  const deliver = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sessionId: string | undefined;
  let status = 0;
  let completed = false;
  await page.route(
    "**/ResolvePlayback",
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      try {
        status = response.status();
        if (response.ok()) {
          sessionId = (await response.json()).primaryStream?.sessionId;
        }
        if (sessionId) await deliver;
        await route.fulfill({ response });
      } finally {
        await response.dispose();
        completed = true;
      }
    },
    { times: 1 },
  );

  try {
    await page.getByTestId("detail-play-button").click();
    await expect.poll(() => Boolean(sessionId) || completed).toBe(true);
    expect(status).toBe(200);
    expect(Boolean(sessionId)).toBe(true);
    await revealHud(page);
    await page.getByTestId("player-back-button").click();
    await expect(page.getByTestId("detail-play-button")).toBeVisible();
    const stopped = page.waitForResponse(
      (reply) =>
        reply.url().endsWith("/StopPlaybackSession") &&
        reply.request().postDataJSON()?.playbackSessionId === sessionId,
      { timeout: 10_000 },
    );
    release();
    const reply = await stopped;
    expect(reply.status()).toBe(200);
    expect((await reply.json()).released).toBe(true);
    await expect.poll(() => completed).toBe(true);
    await expect(page.locator("video")).toHaveCount(0);
  } finally {
    release();
  }
}
