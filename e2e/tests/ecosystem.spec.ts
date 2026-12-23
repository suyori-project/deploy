import { expect, test } from "@playwright/test";
import {
  change,
  edit,
  entries,
  expectMovies,
  link,
  noAccess,
  openUser,
  remote,
  sync,
  titles,
} from "./ecosystem";
import { openSettings } from "./ui";

test("Four tracker grants import three distinct domains and show three pending decisions", async ({
  browser,
  request,
}) => {
  test.setTimeout(200_000);
  await edit(request, "anilist", {
    mediaId: 101,
    status: "CURRENT",
    progress: 1,
    score: 70,
    notes: "original",
  });
  await edit(request, "mal", {
    mediaId: 102,
    status: "watching",
    progress: 1,
    score: 7,
    notes: "original",
  });
  await edit(request, "simkl", {
    mediaId: 202,
    domain: "shows",
    status: "watching",
    episodes: [[1, 11]],
  });
  await edit(request, "simkl", {
    mediaId: 302,
    domain: "movies",
    status: "completed",
    score: 9,
  });

  const alice = await openUser(browser, "alice");
  const bob = await openUser(browser, "bob");
  try {
    expect(alice.profileId).not.toBe(bob.profileId);
    const { page } = alice;
    for (const key of ["anilist", "mal", "simkl", "trakt"]) {
      await test.step("Link " + key, async () => link(page, key));
    }
    await expect(page.getByTestId("tracker-link")).toHaveCount(4);
    await sync(page);
    await expect(page.getByTestId("no-conflicts-message")).toBeVisible();
    const ids = await titles(alice);
    expect(await entries(bob)).toHaveLength(0);
    await noAccess(bob, alice.profileId);
    const anime = (await entries(alice)).find(
      (row) => row.media.canonicalId === ids.anime,
    );
    expect(anime).toMatchObject({
      progressCount: 1,
      scoreNormalized: 70,
      notes: "original",
    });

    for (const [provider, id, score] of [
      ["mal", 102, 7],
      ["anilist", 101, 70],
    ] as const) {
      expect(await remote(request, provider, id)).toMatchObject({
        notes: "original",
        progress: 1,
        score,
      });
    }

    await expectMovies(request);

    // Change both sides from a common snapshot before the next sync.
    await edit(request, "mal", {
      mediaId: 102,
      status: "watching",
      progress: 3,
      score: 9,
      notes: "Remote choice",
    });
    const { entry } = await change(alice, ids.anime, {
      progressCount: 2,
      scoreNormalized: 80,
      notes: "Local choice",
      updateMask: "progressCount,scoreNormalized,notes",
    });
    expect(entry).toMatchObject({ notes: "Local choice", progressCount: 2 });
    await sync(page);
    await expect(page.getByTestId("sync-conflict-item")).toHaveCount(3);
    for (const fieldLabel of ["Notes", "Episodes watched", "Score"]) {
      const row = page.getByRole("group", {
        name: "Review " + fieldLabel + " conflict",
      });
      await expect(row).toContainText("MyAnimeList");
      await expect(row).toContainText("The Tide Almanac");
      await expect(row).not.toContainText(ids.anime);
    }
    expect(await remote(request, "mal", 102)).toMatchObject({
      notes: "Remote choice",
      progress: 3,
      score: 9,
    });
    await openSettings(bob.page, "Trackers & Sync");
    await expect(bob.page.getByTestId("no-conflicts-message")).toBeVisible();
    await alice.save();
    await bob.save();
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
