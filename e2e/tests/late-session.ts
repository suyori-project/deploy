import { expect, type Page } from "@playwright/test";

// Hold only the return trip. Core must create the session and supply every
// response byte. The browser still sends the real stop RPC through the gateway.
export async function leaveDuringResolution(page: Page, mediaId: string) {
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
    await page
      .locator(`[data-testid=media-card][data-media-id="${mediaId}"]`)
      .first()
      .click();
    await expect.poll(() => Boolean(sessionId) || completed).toBe(true);
    expect(status).toBe(200);
    expect(Boolean(sessionId)).toBe(true);
    await page.getByTestId("nav-browse").click();
    await expect(page.getByTestId("media-card").first()).toBeVisible();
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
