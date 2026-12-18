import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

const WEB_URL = process.env.E2E_WEB_URL || "http://client-web:8080";
const FIXTURES_URL = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";
const STATE_DIR = process.env.E2E_STATE_DIR || "/e2e-state";

test.describe("Milestone 1 Phase 1: Multi-user OIDC isolation & AniList sync", () => {
  test("unauthenticated API call is denied, Alice and Bob stay isolated, and remote deletions propagate", async ({
    browser,
    request,
  }) => {
    fs.mkdirSync(STATE_DIR, { recursive: true });

    // 1. Unauthenticated protected RPC must be rejected
    const unauthResp = await request.post(`${WEB_URL}/suyori.api.v1.ProfileService/ListProfiles`, {
      headers: { "Content-Type": "application/json" },
      data: {},
    });
    expect(unauthResp.status()).toBe(401);

    // 2. Alice signs in via real OIDC PKCE + RS256 JWKS flow
    const aliceCtx = await browser.newContext();
    const alicePage = await aliceCtx.newPage();
    alicePage.on("pageerror", (err) => console.error("[alice pageerror]", err));
    alicePage.on("console", (msg) => {
      if (msg.type() === "error") console.error("[alice console.error]", msg.text());
    });
    await alicePage.goto(WEB_URL);
    await expect(alicePage.getByTestId("login-oidc-button")).toBeVisible();
    await alicePage.getByTestId("login-oidc-button").click();

    await expect(alicePage.getByTestId("oidc-login-alice")).toBeVisible();
    await alicePage.getByTestId("oidc-login-alice").click();

    await expect(alicePage.getByTestId("user-display-name")).toContainText("Alice Operator");
    const aliceProfileId = await alicePage.getByTestId("profile-selector").inputValue();
    expect(aliceProfileId).toMatch(/^[0-9a-f-]{36}$/i);

    // 3. Alice links AniList via self-service OAuth and runs Sync Now
    await alicePage.getByTestId("nav-settings").click();
    await expect(alicePage.getByTestId("link-tracker-button")).toBeVisible();
    await alicePage.getByTestId("link-tracker-button").click();

    await expect(alicePage.getByTestId("anilist-auth-alice")).toBeVisible();
    await alicePage.getByTestId("anilist-auth-alice").click();

    await expect(alicePage.getByTestId("tracker-oauth-status")).toBeVisible();
    await alicePage.getByTestId("sync-now-button").click();
    await expect(alicePage.getByTestId("sync-status-message")).toContainText("Sync complete");

    await alicePage.getByTestId("nav-browse").click();
    await expect(alicePage.getByText("Frieren: Beyond Journey's End").first()).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling").first()).toBeVisible();

    // 4. Remote deletion on AniList propagates cleanly without resurrecting the deleted entry
    const delResp = await request.post(`${FIXTURES_URL}/admin/anilist/delete`, {
      data: { user: "alice", mediaId: 166240 },
    });
    expect(delResp.ok()).toBeTruthy();

    await alicePage.getByTestId("nav-settings").click();
    await alicePage.getByTestId("sync-now-button").click();
    await expect(alicePage.getByTestId("sync-summary")).toContainText("deleted: 1");

    await alicePage.getByTestId("nav-browse").click();
    await expect(alicePage.getByText("Frieren: Beyond Journey's End").first()).toBeVisible();
    await expect(alicePage.getByText("Solo Leveling")).toHaveCount(0);

    // Persist Alice's HttpOnly session cookies for Phase 2 (after hard `core` restart)
    await aliceCtx.storageState({ path: path.join(STATE_DIR, "alice-state.json") });
    fs.writeFileSync(
      path.join(STATE_DIR, "alice-meta.json"),
      JSON.stringify({ aliceProfileId }, null, 2),
    );

    // 5. Bob signs in in a completely separate browser context & cannot read Alice's data
    const bobCtx = await browser.newContext();
    const bobPage = await bobCtx.newPage();
    await bobPage.goto(WEB_URL);
    await expect(bobPage.getByTestId("login-oidc-button")).toBeVisible();
    await bobPage.getByTestId("login-oidc-button").click();

    await expect(bobPage.getByTestId("oidc-login-bob")).toBeVisible();
    await bobPage.getByTestId("oidc-login-bob").click();

    await expect(bobPage.getByTestId("user-display-name")).toContainText("Bob Member");
    await expect(bobPage.getByText("Frieren: Beyond Journey's End")).toHaveCount(0);

    // Direct cross-user access attempt using Bob's authenticated cookie against Alice's profileId
    const crossStatus = await bobPage.evaluate(
      async ({ url, targetProfileId }) => {
        const res = await fetch(`${url}/suyori.api.v1.LibraryService/ListLibraryEntries`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profileId: targetProfileId }),
        });
        return res.status;
      },
      { url: WEB_URL, targetProfileId: aliceProfileId },
    );
    expect(crossStatus).toBe(403);

    // Bob links his own AniList and imports only his own show (Jujutsu Kaisen)
    await bobPage.getByTestId("nav-settings").click();
    await bobPage.getByTestId("link-tracker-button").click();
    await expect(bobPage.getByTestId("anilist-auth-bob")).toBeVisible();
    await bobPage.getByTestId("anilist-auth-bob").click();

    await expect(bobPage.getByTestId("tracker-oauth-status")).toBeVisible();
    await bobPage.getByTestId("sync-now-button").click();
    await expect(bobPage.getByTestId("sync-status-message")).toContainText("Sync complete");

    await bobPage.getByTestId("nav-browse").click();
    await expect(bobPage.getByText("Jujutsu Kaisen").first()).toBeVisible();
    await expect(bobPage.getByText("Frieren: Beyond Journey's End")).toHaveCount(0);

    await aliceCtx.close();
    await bobCtx.close();
  });
});
