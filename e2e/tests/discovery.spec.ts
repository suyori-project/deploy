import { expect, test, type Page } from "@playwright/test";
import { leaveDuringResolution } from "./late-session";
import {
  details,
  domains,
  entries,
  openUser,
  rpc,
  titles,
  type Domain,
  type Reference,
} from "./ecosystem";
import { openTitleDetails } from "./ui";

type Item = { ref: Reference; metadata: { domain: string } };
type Shelf = { shelfId: string; title: string; items?: Item[]; degraded?: boolean };

const navMap = {
  Home: { testId: "nav-browse", placement: "home" },
  Anime: { testId: "nav-anime", placement: "anime_home" },
  Shows: { testId: "nav-shows", placement: "shows_home" },
  Movies: { testId: "nav-movies", placement: "movies_home" },
} as const;

const labels = { anime: "Anime", show: "Shows", movie: "Movies" } as const;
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

async function navPlacement(page: Page, name: keyof typeof navMap) {
  const { testId, placement } = navMap[name];
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith("/GetLayout") &&
      r.request().postDataJSON()?.placement === placement,
  );
  await page.getByTestId(testId).click();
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
  verifyDom = true,
) {
  const row = layout.find((s) => s.shelfId === id);
  expect(row, id).toBeDefined();
  expect(row!.degraded).toBeFalsy();
  const ids = checkDomain(row!.items ?? [], domain);
  expect(ids, id).toHaveLength(count);
  if (verifyDom && count > 0) {
    const section = page
      .locator("section.shelf-section")
      .filter({ has: page.getByRole("heading", { name: row!.title, exact: true }) })
      .first();
    await expect(section).toBeVisible();
    const cards = section.getByTestId("media-card");
    await expect(cards).toHaveCount(count);
    for (const [i, media] of ids.entries()) {
      await expect(cards.nth(i)).toHaveAttribute("data-media-id", media);
    }
    const image = cards.first().locator("img");
    await image.scrollIntoViewIfNeeded();
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
  }
  return ids;
}

async function discoverSearch(page: Page, domain: Domain, query: string) {
  const code = "MEDIA_DOMAIN_" + domain.toUpperCase();
  const field = page.getByLabel("Search titles");
  await expect(field).toHaveAttribute(
    "placeholder",
    /Search anime, shows, and movies/i,
  );
  const chip = page
    .locator(".filter-strip")
    .getByRole("button", { name: labels[domain], exact: true });
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith("/SearchMedia") &&
      r.request().postDataJSON()?.query === query &&
      r.request().postDataJSON()?.domain === code,
  );
  if ((await field.inputValue()) !== query) {
    await field.fill(query);
    await field.press("Enter");
  }
  if ((await chip.getAttribute("aria-pressed")) !== "true") {
    await chip.click();
  }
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
      const layout = await navPlacement(page, labels[domain]);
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
    }

    // Natural search & domain filter isolation in Discover view.
    await page.getByTestId("nav-discover").click();
    await expect(page.getByLabel("Search titles")).toBeVisible();
    for (const domain of domains) {
      const own = await discoverSearch(page, domain, queries[domain]);
      expect(own).toContain(ids[domain]);
      for (const other of domains.filter((d) => d !== domain)) {
        expect(await discoverSearch(page, domain, queries[other])).toEqual([]);
      }
    }

    const distinct = new Set(Object.values(catalogs).flat());
    expect(distinct.size).toBe(10);
    const discoverLayout = (
      await rpc<{ shelves: Shelf[] }>(alice.request, "ViewService/GetLayout", {
        profileId: alice.profileId,
        placement: "discover",
      })
    ).shelves;
    for (const domain of domains) {
      const cards = await shelf(
        page,
        discoverLayout,
        "discover_" + domain,
        domain,
        sizes[domain],
        false,
      );
      expect(cards).toEqual(catalogs[domain]);
    }
    const suggestions = await shelf(
      page,
      discoverLayout,
      "suggested_movies",
      "movie",
      2,
      false,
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
    await navPlacement(page, "Anime");
    await openTitleDetails(
      page,
      page
        .locator(`[data-testid=media-card][data-media-id="${ids.anime}"]`)
        .first(),
    );
    const link = page.getByRole("button", {
      name: "Sequel: The Tide Almanac Returns",
    });
    await expect(link).toHaveAttribute("data-media-id", target!.canonicalId);
    await openTitleDetails(page, link);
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
    await navPlacement(alice.page, "Anime");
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
    const discoverLayout = (
      await rpc<{ shelves: Shelf[] }>(bob.request, "ViewService/GetLayout", {
        profileId: bob.profileId,
        placement: "discover",
      })
    ).shelves;
    await shelf(page, discoverLayout, "suggested_movies", "movie", 0, false);
    const target = (await details(bob, ids.anime)).relations?.find(
      (r) => r.relationType === "RELATION_TYPE_SEQUEL",
    )?.target;
    expect(target?.domain).toBe("MEDIA_DOMAIN_ANIME");

    await page.getByTestId("nav-discover").click();
    await discoverSearch(page, "anime", "Tide Almanac");
    await openTitleDetails(
      page,
      page
        .locator(`[data-testid=media-card][data-media-id="${target!.canonicalId}"]`)
        .first(),
    );
    await page.getByTestId("detail-status-button").click();
    const updated = page.waitForResponse((r) =>
      r.url().endsWith("/UpdateLibraryEntry"),
    );
    await page
      .getByTestId("library-status-WATCH_STATUS_PLAN_TO_WATCH")
      .click();
    expect((await updated).status()).toBe(200);
    await expect(page.getByTestId("detail-status-button")).toContainText(
      "Plan to Watch",
    );

    const home = await navPlacement(page, "Home");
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
