import { expect, test, type Page } from "@playwright/test";
import { leaveDuringResolution } from "./late-session";
import {
  details,
  domains,
  entries,
  openUser,
  titles,
  type Domain,
  type Reference,
} from "./ecosystem";

type Item = { ref: Reference; metadata: { domain: string } };
type Shelf = { shelfId: string; items?: Item[]; degraded?: boolean };
const labels = { anime: "Anime", show: "Shows", movie: "Movies" } as const;
const placements = {
  Home: "home",
  Anime: "anime_home",
  Shows: "shows_home",
  Movies: "movies_home",
  Discover: "discover",
};
const queries = {
  anime: "Tide Almanac",
  show: "Harbor Signal",
  movie: "Quiet Orbit",
};
const sizes = { anime: 3, show: 4, movie: 3 };

function checkDomain(items: Item[], domain: Domain) {
  const code = "MEDIA_DOMAIN_" + domain.toUpperCase();
  for (const { ref, metadata } of items) {
    expect(ref.domain).toBe(code);
    expect(metadata.domain).toBe(code);
  }
  const ids = items.map((item) => item.ref.canonicalId);
  expect(new Set(ids).size).toBe(ids.length);
  return ids;
}

async function tab(page: Page, name: keyof typeof placements) {
  // The initial Home response can arrive after the next tab becomes clickable.
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith("/GetLayout") &&
      r.request().postDataJSON()?.placement === placements[name],
  );
  await page.getByRole("tab", { name, exact: true }).click();
  const result = await response;
  expect(result.status()).toBe(200);
  return (await result.json()).shelves as Shelf[];
}

async function shelf(
  page: Page,
  layout: Shelf[],
  id: string,
  domain: Domain,
  count: number,
) {
  const row = layout.find((s) => s.shelfId === id);
  expect(row, id).toBeDefined();
  expect(row!.degraded).toBeFalsy();
  const ids = checkDomain(row!.items ?? [], domain);
  expect(ids, id).toHaveLength(count);
  const section = page.locator(`[data-shelf-id="${id}"]`);
  await expect(section).toBeVisible();
  const cards = section.getByTestId("media-card");
  await expect(cards).toHaveCount(count);
  for (const [i, media] of ids.entries()) {
    await expect(cards.nth(i)).toHaveAttribute("data-media-id", media);
  }
  if (count) {
    const image = cards.first().locator("img");
    await image.scrollIntoViewIfNeeded();
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
  }
  return ids;
}

async function search(page: Page, domain: Domain, query: string) {
  const code = "MEDIA_DOMAIN_" + domain.toUpperCase();
  await expect(page.getByLabel("Filter domain")).toBeDisabled();
  await expect(page.getByLabel("Filter domain")).toHaveValue(code);
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith("/SearchMedia") &&
      r.request().postDataJSON()?.query === query,
  );
  const field = page.getByLabel("Search titles");
  await field.fill(query);
  await field.press("Enter");
  const result = await response;
  expect(result.status()).toBe(200);
  expect(result.request().postDataJSON().domain).toBe(code);
  const ids = checkDomain((await result.json()).items ?? [], domain);
  await expect(page.getByTestId("media-card")).toHaveCount(ids.length);
  for (const id of ids) {
    await expect(
      page.locator(`[data-testid=media-card][data-media-id="${id}"]`),
    ).toBeVisible();
  }
  return ids;
}

test("Search, SmartViews, multi-page catalogs and recommendations isolate three domains", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const alice = await openUser(browser, "alice", true);
  try {
    const { page } = alice;
    const ids = await titles(alice);
    const catalogs = {} as Record<Domain, string[]>;
    for (const domain of domains) {
      const layout = await tab(page, labels[domain]);
      const mine = await shelf(page, layout, "library_" + domain, domain, 1);
      expect(mine).toEqual([ids[domain]]);
      const catalog = await shelf(
        page,
        layout,
        "catalog_" + domain,
        domain,
        sizes[domain],
      );
      expect(catalog).toContain(ids[domain]);
      catalogs[domain] = catalog;
      const own = await search(page, domain, queries[domain]);
      expect(own).toContain(ids[domain]);
      for (const other of domains.filter((d) => d !== domain)) {
        expect(await search(page, domain, queries[other])).toEqual([]);
      }
    }
    const distinct = new Set(Object.values(catalogs).flat());
    expect(distinct.size).toBe(10);
    const layout = await tab(page, "Discover");
    for (const domain of domains) {
      const cards = await shelf(
        page,
        layout,
        "discover_" + domain,
        domain,
        sizes[domain],
      );
      expect(cards).toEqual(catalogs[domain]);
    }
    const suggestions = await shelf(
      page,
      layout,
      "suggested_movies",
      "movie",
      2,
    );
    expect(suggestions).toEqual(
      catalogs.movie.filter((id) => id !== ids.movie),
    );

    // A feature-length Anime entry retains its Anime domain when reached by relation.
    const target = (await details(alice, ids.anime)).relations?.find(
      (r) => r.relationType === "RELATION_TYPE_SEQUEL",
    )?.target;
    expect(target?.domain).toBe("MEDIA_DOMAIN_ANIME");
    expect(catalogs.anime).toContain(target?.canonicalId);
    await page
      .locator(`[data-testid=media-card][data-media-id="${ids.anime}"]`)
      .click();
    const link = page.getByRole("button", {
      name: "Sequel: The Tide Almanac Returns",
    });
    await expect(link).toHaveAttribute("data-media-id", target!.canonicalId);
    await link.click();
    await expect(
      page.getByRole("button", { name: "Prequel: The Tide Almanac" }),
    ).toHaveAttribute("data-media-id", ids.anime);
    await page.getByTestId("nav-browse").click();
  } finally {
    await alice.context.close();
  }
});

test("Navigating away releases a late playback response without opening a player", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true);
  try {
    const ids = await titles(alice);
    await tab(alice.page, "Anime");
    await leaveDuringResolution(alice.page, ids.anime);
  } finally {
    await alice.context.close();
  }
});

test("A second owner can add the Anime film without seeing another library or its recommendations", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true);
  const bob = await openUser(browser, "bob", true);
  try {
    const ids = await titles(alice);
    const { page } = bob;
    expect(await entries(bob)).toEqual([]);
    const layout = await tab(page, "Discover");
    await shelf(page, layout, "suggested_movies", "movie", 0);
    const target = (await details(bob, ids.anime)).relations?.find(
      (r) => r.relationType === "RELATION_TYPE_SEQUEL",
    )?.target;
    expect(target?.domain).toBe("MEDIA_DOMAIN_ANIME");
    const add = page.locator(
      `[data-testid=add-to-library][data-media-id="${target!.canonicalId}"]`,
    );
    await add.click();
    await expect(add).toHaveText("In library");
    const home = await tab(page, "Home");
    for (const domain of domains) {
      const mine = await shelf(
        page,
        home,
        "home_" + domain,
        domain,
        domain === "anime" ? 1 : 0,
      );
      expect(mine).toEqual(domain === "anime" ? [target!.canonicalId] : []);
    }
    expect(await titles(alice)).toEqual(ids);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});
