import { randomUUID } from "node:crypto";
import { chown, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import { assertCleanSignIn, assertSignedIn, openSettings } from "./ui";

const origin = "https://client-web:8443";
const upstream = "http://e2e-fixtures:4000/admin/";
export const stateDir = process.env.E2E_STATE_DIR || "/e2e-state";
export const domains = ["anime", "show", "movie"] as const;
export type Domain = (typeof domains)[number];
export type Actor = { request: APIRequestContext; profileId: string };

export type Reference = { canonicalId: string; domain: string };
export type Entry = {
  media: Reference;
  status: string;
  notes?: string;
  scoreNormalized?: number;
  progressCount?: number;
};
type Profile = {
  profileId: string;
  name?: string;
  trackerLinks?: { pluginId: string; lastSyncedAt?: string }[];
};
type Row = {
  mediaId: number;
  status: string;
  notes: string;
  score: number;
  progress: number;
  episodes?: number[][];
};
export type Episode = {
  episodeRef: {
    canonicalEpisodeId: string;
    kind: string;
    seasonNumber?: number;
    episodeNumber: number;
  };
  runtimeSeconds: number;
};

export async function rpc<T>(
  request: APIRequestContext,
  method: string,
  data: object,
): Promise<T> {
  const response = await request.post(origin + "/suyori.api.v1." + method, {
    data,
  });
  expect(response.status(), method).toBe(200);
  return response.json();
}

export async function profile(request: APIRequestContext) {
  const { profiles } = await rpc<{ profiles: Profile[] }>(
    request,
    "ProfileService/ListProfiles",
    {},
  );
  expect(profiles).toHaveLength(1);
  return profiles[0];
}

export async function openUser(
  browser: Browser,
  who: "alice" | "bob",
  restore = false,
  options: { suppressBackgroundPrewarm?: boolean } = {},
) {
  const storage = path.join(stateDir, who + "-ecosystem.json");
  // The isolated Compose stack uses a fresh test CA on every invocation.
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    storageState: restore ? storage : undefined,
  });
  const page = await context.newPage();
  if (options.suppressBackgroundPrewarm) {
    // Prevent HomeView's 800ms background discovery prewarm from firing
    // unintended ListPlaybackOptions RPCs in API-only counter tests.
    await page.route(
      "**/suyori.api.v1.PlaybackService/ListPlaybackOptions",
      (route) => route.abort(),
    );
  }
  await page.goto(origin);
  if (!restore) {
    await assertCleanSignIn(page);
    await page.getByTestId("login-oidc-button").click();
    const grants = process.env.E2E_BRIDGE_DIR;
    const login = grants
      ? page.waitForResponse((r) =>
          r.url().endsWith("/suyori.api.v1.AuthService/FinishLogin"),
        )
      : undefined;
    await page.getByTestId("oidc-login-" + who).click();
    if (login && grants) {
      const { tokens } = await (await login).json();
      if (!tokens?.accessToken) throw new Error("Missing bridge credential");
      // A disposable volume is shared only with the client probe. Browser
      // cookies and refresh credentials never authorize the bridges.
      const file = path.join(grants, who);
      await writeFile(file, tokens.accessToken, { mode: 0o600, flag: "wx" });
      await chown(file, 65532, 65532);
    }
  }
  await assertSignedIn(page, who === "alice" ? "Alice Operator" : "Bob Member");
  const request = context.request;
  const { profileId } = await profile(request);
  if (options.suppressBackgroundPrewarm) {
    await page.close();
  }
  return {
    request,
    profileId,
    page,
    context,
    save: () => context.storageState({ path: storage }),
  };
}

export async function link(page: Page, key: string) {
  const pluginId = "library_" + key;
  await openSettings(page, "Trackers & Sync");
  await page.getByTestId("tracker-plugin-input").selectOption(pluginId);
  await page.getByTestId("link-tracker-button").click();
  await page.getByTestId(key + "-auth-alice").click();
  await expect(page.getByTestId("tracker-oauth-status")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await openSettings(page, "Trackers & Sync");
  await expect(
    page.locator(`[data-testid=tracker-link][data-plugin-id="${pluginId}"]`),
  ).toBeVisible();
  expect(new URL(page.url()).search).toBe("");
  await expect
    .poll(
      async () => {
        const { trackerLinks } = await profile(page.context().request);
        return !!trackerLinks?.some(
          (row) => row.pluginId === pluginId && row.lastSyncedAt,
        );
      },
      { timeout: 45_000 },
    )
    .toBe(true);
}

export async function sync(page: Page) {
  await openSettings(page, "Trackers & Sync");
  // SIGKILL can leave a 30-second lease on an in-flight tracker write.
  // Retry through the UI only on the explicit lease contention response.
  const deadline = Date.now() + 40_000;
  for (;;) {
    const response = page.waitForResponse((r) =>
      r.url().endsWith("/TriggerLibrarySync"),
    );
    await page.getByTestId("sync-now-button").click();
    const result = await response;
    if (result.status() === 200) break;
    expect(result.status()).toBe(503);
    expect(await result.json()).toMatchObject({
      code: "unavailable",
      message: "tracker is still busy, retry synchronization",
    });
    await expect(
      page.getByRole("alert").filter({
        hasText: "Could not sync your library",
      }),
    ).toBeVisible();
    expect(Date.now()).toBeLessThan(deadline);
  }
  await expect(page.getByTestId("sync-status-message")).toContainText(
    "Sync complete",
  );
}

export async function edit(
  request: APIRequestContext,
  provider: string,
  data: object,
) {
  const reply = await request.post(upstream + provider + "/edit", {
    data: { user: "alice", ...data },
  });
  expect(reply.status(), provider).toBe(200);
}

export async function remote(
  request: APIRequestContext,
  provider: string,
  id: number,
) {
  const response = await request.get(upstream + provider + "/state");
  expect(response.status(), provider).toBe(200);
  const { users }: { users: { alice: Row[]; bob: Row[] } } =
    await response.json();
  expect(users.bob).toEqual([]);
  return users.alice.find((row) => row.mediaId === id);
}

// Movie history and ratings are delivered independently of Show history.
export async function expectMovies(request: APIRequestContext) {
  await Promise.all(
    (
      [
        ["simkl", 302],
        ["trakt", 301],
      ] as const
    ).map(async ([provider, id]) => {
      await test.step(
        "Verify Movie history and rating on " + provider,
        async () => {
          await expect
            .poll(() => remote(request, provider, id), { timeout: 45_000 })
            .toMatchObject({ domain: "movies", status: "completed", score: 9 });
        },
      );
    }),
  );
}

export async function entries({ request, profileId }: Actor) {
  const result = await rpc<{ entries?: Entry[] }>(
    request,
    "LibraryService/ListLibraryEntries",
    { profileId },
  );
  return result.entries ?? [];
}

export async function titles(actor: Actor) {
  const rows = await entries(actor);
  const ids = {} as Record<Domain, string>;
  for (const domain of domains) {
    const found = rows.filter(
      (r) => r.media.domain === "MEDIA_DOMAIN_" + domain.toUpperCase(),
    );
    expect(found, domain).toHaveLength(1);
    ids[domain] = found[0].media.canonicalId;
  }
  expect(new Set(Object.values(ids)).size).toBe(3);
  return ids;
}

export async function details(
  { request, profileId }: Actor,
  canonicalMediaId: string,
) {
  return rpc<{
    episodes: Episode[];
    relations?: { relationType: string; target: Reference }[];
  }>(request, "MediaService/GetMedia", { profileId, canonicalMediaId });
}

export async function change(
  { request, profileId }: Actor,
  id: string,
  fields: object,
) {
  return rpc<{ entry: Entry }>(request, "LibraryService/UpdateLibraryEntry", {
    profileId,
    canonicalMediaId: id,
    idempotencyKey: randomUUID(),
    ...fields,
  });
}

export async function noAccess({ request }: Actor, profileId: string) {
  for (const method of ["ListLibraryEntries", "ListSyncConflicts"]) {
    const r = await request.post(
      origin + "/suyori.api.v1.LibraryService/" + method,
      {
        data: { profileId },
      },
    );
    expect(r.status()).toBe(403);
  }
}
