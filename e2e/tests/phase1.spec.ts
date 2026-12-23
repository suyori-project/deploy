import { queueDuringOutage } from "./outbox";
import {
  assertCleanSignIn,
  assertSignedIn,
  closeSettings,
  openSettings,
} from "./ui";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const WEB_URL = "https://client-web:8443";
const FIXTURES_URL = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

async function pullFromTracker(page: Page) {
  await openSettings(page, "Trackers & Sync");
  const syncing = page.waitForResponse((r) =>
    r.url().endsWith("/TriggerLibrarySync"),
  );
  await page.getByTestId("sync-now-button").click();
  const sync = await syncing;
  expect(sync.status()).toBe(200);
  await expect(page.getByTestId("sync-status-message")).toContainText(
    "Sync complete",
  );
  return sync.json();
}

test.describe("Phase 1: Multi-user OIDC isolation & AniList sync", () => {
  test("unauthenticated API call is denied, Alice and Bob stay isolated, and remote deletions propagate", async ({
    browser,
    request,
  }) => {
    fs.mkdirSync(STATE_DIR, { recursive: true });

    // 1. Unauthenticated protected RPC must be rejected
    const base = process.env.E2E_WEB_URL || "http://client-web:8080";
    const unauthResp = await request.post(
      `${base}/suyori.api.v1.ProfileService/ListProfiles`,
      {
        headers: { "Content-Type": "application/json" },
        data: {},
      },
    );
    expect(unauthResp.status()).toBe(401);

    const internal = await request.post(
      base +
        "/plugins/source_http/suyori.plugin.v1.SourcePluginService/GetSourceCapabilities",
      { data: {} },
    );
    expect(internal.status()).toBe(404);
    const ops = await request.post(
      base + "/suyori.ops.v1.OpsService/ListPluginStatuses",
      { data: {} },
    );
    expect(ops.ok()).toBe(false);

    // 2. Alice signs in via clean OIDC flow (auto-detected server, zero protocol jargon)
    const aliceCtx = await browser.newContext({ ignoreHTTPSErrors: true });
    const alicePage = await aliceCtx.newPage();
    await alicePage.goto(WEB_URL);
    await assertCleanSignIn(alicePage);
    await alicePage.getByTestId("login-oidc-button").click();

    await expect(alicePage.getByTestId("oidc-login-alice")).toBeVisible();
    await alicePage.getByTestId("oidc-login-alice").click();

    await assertSignedIn(alicePage, "Alice Operator");
    const profiles = await aliceCtx.request.post(
      WEB_URL + "/suyori.api.v1.ProfileService/ListProfiles",
      { data: {} },
    );
    expect(profiles.ok()).toBeTruthy();
    const aliceProfileId = (await profiles.json()).profiles[0].profileId;
    expect(aliceProfileId).toMatch(/^[0-9a-f-]{36}$/i);

    // 3. Alice links AniList via self-service OAuth and runs Sync Now
    await openSettings(alicePage, "Trackers & Sync");
    await expect(alicePage.getByTestId("link-tracker-button")).toBeVisible();
    await alicePage
      .getByTestId("tracker-plugin-input")
      .selectOption("library_anilist");
    await alicePage.getByTestId("link-tracker-button").click();

    await expect(alicePage.getByTestId("anilist-auth-alice")).toBeVisible();
    await alicePage.getByTestId("anilist-auth-alice").click();

    await expect(alicePage.getByTestId("tracker-oauth-status")).toBeVisible();
    await expect(
      alicePage.getByRole("dialog", { name: "Settings" }),
    ).toBeVisible();
    await pullFromTracker(alicePage);

    await closeSettings(alicePage);
    await alicePage.getByTestId("nav-library").click();
    await expect(
      alicePage.getByText("Frieren: Beyond Journey's End").first(),
    ).toBeVisible();
    await alicePage.getByTestId("nav-browse").click();
    await expect(
      alicePage.getByText("Frieren: Beyond Journey's End").first(),
    ).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling").first()).toBeVisible();

    const aliceLibrary = async () => {
      const result = await aliceCtx.request.post(
        WEB_URL + "/suyori.api.v1.LibraryService/ListLibraryEntries",
        { data: { profileId: aliceProfileId } },
      );
      expect(result.status()).toBe(200);
      return (await result.json()).entries as {
        media: { canonicalId: string };
      }[];
    };
    const before = await aliceLibrary();
    expect(before).toHaveLength(2);

    // A background pull can apply the change before the manual sync starts.
    // Assert both the manual sync's actual count and the committed library state.
    const delResp = await request.post(`${FIXTURES_URL}/admin/anilist/delete`, {
      data: { user: "alice", mediaId: 166240 },
    });
    expect(delResp.ok()).toBeTruthy();
    expect((await delResp.json()).deleted).toBe(true);

    const summary = await pullFromTracker(alicePage);
    const deleted = summary.deletedEntries ?? 0;
    expect([0, 1]).toContain(deleted);
    expect(summary.openConflicts ?? 0).toBe(0);
    await expect(alicePage.getByTestId("sync-summary")).toContainText(
      "Last synced:",
    );
    const remaining = await aliceLibrary();
    expect(remaining).toHaveLength(1);
    expect(before.map((row) => row.media.canonicalId)).toContain(
      remaining[0].media.canonicalId,
    );
    const upstream = await request.get(FIXTURES_URL + "/admin/anilist/state");
    expect(
      (await upstream.json()).users.alice.map(
        (entry: { mediaId: number }) => entry.mediaId,
      ),
    ).toEqual([154587]);

    await closeSettings(alicePage);
    await alicePage.getByTestId("nav-library").click();
    await expect(
      alicePage.getByText("Frieren: Beyond Journey's End").first(),
    ).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling")).toHaveCount(0);
    await alicePage.getByTestId("nav-browse").click();
    await expect(
      alicePage.getByText("Frieren: Beyond Journey's End").first(),
    ).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling")).toHaveCount(0);

    // Persist Alice's HttpOnly session cookies for Phase 2 (after hard `core` restart)
    await aliceCtx.storageState({
      path: path.join(STATE_DIR, "alice-state.json"),
    });

    // 5. Bob signs in in a completely separate browser context & cannot read Alice's data
    const bobCtx = await browser.newContext({ ignoreHTTPSErrors: true });
    const bobPage = await bobCtx.newPage();
    const peerUrl = "https://client-peer:8443";
    await bobPage.goto(peerUrl);
    await assertCleanSignIn(bobPage);
    await bobPage.getByTestId("login-oidc-button").click();

    await expect(bobPage.getByTestId("oidc-login-bob")).toBeVisible();
    await bobPage.getByTestId("oidc-login-bob").click();

    await assertSignedIn(bobPage, "Bob Member");
    await expect(
      bobPage.getByText("Frieren: Beyond Journey's End"),
    ).toHaveCount(0);

    // The second replica receives Bob's own cookie. No cross-user read, update or deletion is allowed.
    const target = { profileId: aliceProfileId };
    for (const [rpc, data] of [
      ["LibraryService/ListLibraryEntries", target],
      ["ProfileService/UpdateProfile", { ...target, name: "Wrong user" }],
      ["ProfileService/DeleteProfile", target],
      [
        "ProfileService/CreateProfile",
        { name: "Above the member profile limit" },
      ],
    ] as const) {
      const result = await bobCtx.request.post(
        peerUrl + "/suyori.api.v1." + rpc,
        { data },
      );
      expect(result.status()).toBe(403);
    }
    const last = await aliceCtx.request.post(
      WEB_URL + "/suyori.api.v1.ProfileService/DeleteProfile",
      { data: target },
    );
    expect(last.status()).toBe(400);
    expect((await last.json()).code).toBe("failed_precondition");

    // Bob links his own AniList and imports only his own show (Jujutsu Kaisen)
    await openSettings(bobPage, "Trackers & Sync");
    await bobPage
      .getByTestId("tracker-plugin-input")
      .selectOption("library_anilist");
    await bobPage.getByTestId("link-tracker-button").click();
    await expect(bobPage.getByTestId("anilist-auth-bob")).toBeVisible();
    await bobPage.getByTestId("anilist-auth-bob").click();

    await expect(bobPage.getByTestId("tracker-oauth-status")).toBeVisible();
    await expect(
      bobPage.getByRole("dialog", { name: "Settings" }),
    ).toBeVisible();
    await pullFromTracker(bobPage);

    await closeSettings(bobPage);
    await bobPage.getByTestId("nav-library").click();
    await expect(bobPage.getByText("Jujutsu Kaisen").first()).toBeVisible();
    await bobPage.getByTestId("nav-browse").click();
    await expect(bobPage.getByText("Jujutsu Kaisen").first()).toBeVisible();
    await expect(
      bobPage.getByText("Frieren: Beyond Journey's End"),
    ).toHaveCount(0);

    // Only after the isolation assertions, Bob adds the same title for a two-user room.
    const titles = await aliceLibrary();
    expect(titles).toHaveLength(1);
    const [title] = titles;
    expect(title.media.canonicalId).toBe(remaining[0].media.canonicalId);
    const bobProfiles = await bobCtx.request.post(
      peerUrl + "/suyori.api.v1.ProfileService/ListProfiles",
      { data: {} },
    );
    const profileId = (await bobProfiles.json()).profiles[0].profileId;
    expect(profileId).not.toBe(aliceProfileId);
    const added = await bobCtx.request.post(
      peerUrl + "/suyori.api.v1.LibraryService/UpdateLibraryEntry",
      {
        data: {
          profileId,
          canonicalMediaId: title.media.canonicalId,
          updateMask: "notes",
          notes: "Bob's independent copy",
          idempotencyKey: randomUUID(),
        },
      },
    );
    expect(added.status()).toBe(200);
    expect((await added.json()).entry.notes).toBe("Bob's independent copy");
    await bobCtx.storageState({ path: path.join(STATE_DIR, "bob-state.json") });
    await queueDuringOutage(
      aliceCtx.request,
      aliceProfileId,
      title.media.canonicalId,
    );
    await aliceCtx.close();
    await bobCtx.close();
  });
});
