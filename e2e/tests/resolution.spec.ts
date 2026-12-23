import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  details,
  entries,
  expectMovies,
  noAccess,
  openUser,
  remote,
  rpc,
  sync,
  titles,
} from "./ecosystem";
import { assertReleaseRanking } from "./ranking";
import { openSettings } from "./ui";

test("Pending field choices survive restart and converge on AniList and MAL", async ({
  browser,
  request,
}) => {
  test.setTimeout(150_000);
  const alice = await openUser(browser, "alice", true);
  const bob = await openUser(browser, "bob", true);
  try {
    const { page } = alice;
    const ids = await titles(alice);
    await noAccess(bob, alice.profileId);
    await openSettings(page, "Trackers & Sync");
    await expect(page.getByTestId("sync-conflict-item")).toHaveCount(3);
    await expect(page.getByTestId("tracker-link")).toHaveCount(4);
    for (const [field, button, local, upstream] of [
      ["Notes", "Keep mine", "Local choice", "Remote choice"],
      ["Episodes watched", "Merge", "2", "3"],
      ["Score", "Use MyAnimeList", "80", "90"],
    ]) {
      const row = page.getByRole("group", {
        name: "Review " + field + " conflict",
      });
      await expect(row.locator("dd")).toHaveText([local, upstream]);
      expect((await remote(request, "mal", 102))?.notes).toBe("Remote choice");
      const response = page.waitForResponse((r) =>
        r.url().endsWith("/ResolveSyncConflict"),
      );
      await row.getByRole("button", { name: button }).click();
      expect((await response).status()).toBe(200);
      await expect(row).toHaveCount(0);
    }
    await expect(page.getByTestId("no-conflicts-message")).toBeVisible();
    for (const [provider, id, score] of [
      ["mal", 102, 9],
      ["anilist", 101, 90],
    ] as const) {
      await expect
        .poll(() => remote(request, provider, id), { timeout: 45_000 })
        .toMatchObject({
          notes: "Local choice",
          progress: 3,
          score,
        });
    }
    await sync(page);
    await expect(page.getByTestId("no-conflicts-message")).toBeVisible();
    const anime = (await entries(alice)).find(
      (row) => row.media.canonicalId === ids.anime,
    );
    expect(anime).toMatchObject({
      progressCount: 3,
      scoreNormalized: 90,
      notes: "Local choice",
    });
    expect(await entries(bob)).toEqual([]);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test("Simkl and Trakt keep history in the right season and separate movies from shows", async ({
  browser,
  request,
}) => {
  test.setTimeout(160_000);
  const alice = await openUser(browser, "alice", true);
  try {
    const ids = await titles(alice);
    const { episodes } = await details(alice, ids.show);
    expect(episodes).toHaveLength(4);
    const next = episodes.find(
      ({ episodeRef: ref }) =>
        ref.seasonNumber === 1 && ref.episodeNumber === 2,
    );
    expect(next?.runtimeSeconds).toBe(2640);
    await rpc(alice.request, "LibraryService/MarkEpisodeWatched", {
      profileId: alice.profileId,
      canonicalMediaId: ids.show,
      canonicalEpisodeId: next!.episodeRef.canonicalEpisodeId,
      watched: true,
      idempotencyKey: randomUUID(),
    });
    for (const [provider, show, offset] of [
      ["simkl", 202, 10],
      ["trakt", 201, 20],
    ] as const) {
      await expect
        .poll(() => remote(request, provider, show), { timeout: 45_000 })
        .toMatchObject({
          domain: "shows",
          episodes: [
            [1, offset + 1],
            [1, offset + 2],
          ],
        });
    }
    await expectMovies(request);
  } finally {
    await alice.context.close();
  }
});

test("Prowlarr, Torznab and Newznab rank mapped releases and deliver all movie options", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const alice = await openUser(browser, "alice", true);
  const bob = await openUser(browser, "bob", true);
  try {
    const ids = await titles(alice);
    const anime = await details(alice, ids.anime);
    const show = await details(alice, ids.show);
    const regular = anime.episodes.filter(
      ({ episodeRef: ref }) => ref.kind === "EPISODE_KIND_REGULAR",
    );
    expect(
      regular.map((e) => e.episodeRef.episodeNumber).sort((a, b) => a - b),
    ).toEqual(Array.from({ length: 12 }, (_, n) => n + 1));
    expect(anime.episodes).toHaveLength(13);
    const animeRef = regular.find(
      (e) => e.episodeRef.episodeNumber === 2,
    )!.episodeRef;
    const showRef = show.episodes.find(
      ({ episodeRef: ref }) =>
        ref.seasonNumber === 1 && ref.episodeNumber === 1,
    )!.episodeRef;
    await assertReleaseRanking({
      chosen: alice,
      control: bob,
      media: {
        anime: {
          canonicalMediaId: ids.anime,
          canonicalEpisodeId: animeRef.canonicalEpisodeId,
          seasonNumber: animeRef.seasonNumber,
        },
        show: {
          canonicalMediaId: ids.show,
          canonicalEpisodeId: showRef.canonicalEpisodeId,
        },
        movie: { canonicalMediaId: ids.movie },
      },
    });
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
