import { expect, test } from "@playwright/test";
import { openUser, profile, titles } from "./ecosystem";
import { openSettings } from "./ui";

test("Unlinking each tracker preserves the library and other account links", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true);
  try {
    const { page, request } = alice;
    const before = await titles(alice);
    const remaining = new Set([
      "library_trakt",
      "library_simkl",
      "library_mal",
      "library_anilist",
    ]);
    await openSettings(page, "Trackers & Sync");
    for (const plugin of [...remaining]) {
      const row = page.locator(
        `[data-testid=tracker-link][data-plugin-id="${plugin}"]`,
      );
      const response = page.waitForResponse((r) =>
        r.url().endsWith("/UnlinkProfileTracker"),
      );
      await row.getByRole("button", { name: "Unlink" }).click();
      expect((await response).status()).toBe(200);
      remaining.delete(plugin);
      await expect(row).toHaveCount(0);
      await expect(page.getByTestId("tracker-link")).toHaveCount(
        remaining.size,
      );
      const { trackerLinks } = await profile(request);
      expect((trackerLinks ?? []).map((l) => l.pluginId).sort()).toEqual(
        [...remaining].sort(),
      );
    }
    await page.reload();
    await openSettings(page, "Trackers & Sync");
    await expect(
      page.getByTestId("tracker-plugin-input").locator("option"),
    ).toHaveCount(4);
    expect(await titles(alice)).toEqual(before);
  } finally {
    await alice.context.close();
  }
});
