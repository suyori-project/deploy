import { test, expect, type Page } from "@playwright/test";
import { openUser, profile, rpc } from "./ecosystem";
import { openSettings, switchProfileViaMenu } from "./ui";

const plugin = "presence_discord";
const service = "/suyori.api.v1.ProfileService/";
const preferences = service + "UpdatePlaybackPreferences";
const origin = "https://client-web:8443";
type Profile = {
  profileId: string;
  name?: string;
  playbackPreferences?: {
    presencePluginId?: string;
    preferredAudioLanguages?: string[];
  };
  availablePresencePluginIds?: string[];
};

async function save(page: Page, button = "profile-presence-save") {
  const request = page.waitForResponse((r) => r.url().endsWith(preferences));
  await page.getByTestId(button).click();
  const reply = await request;
  expect(reply.status()).toBe(200);
  return (await reply.json()).profile as Profile;
}

test("Owners opt in separately and cannot bind someone else's destination", async ({
  browser,
}) => {
  const alice = await openUser(browser, "alice", true);
  const bob = await openUser(browser, "bob", true);
  try {
    const originalProfile = await profile(alice.request);
    const originalName = originalProfile.name || "Default";
    await openSettings(bob.page, "Playback");
    await expect(bob.page.getByTestId("profile-save")).toBeVisible();
    await expect(bob.page.getByTestId("profile-presence")).toHaveCount(0);
    const denied = await bob.request.post(origin + preferences, {
      data: {
        profileId: alice.profileId,
        preferences: { presencePluginId: plugin },
      },
    });
    expect(denied.status()).toBe(403);
    const own = await bob.request.post(origin + preferences, {
      data: {
        profileId: bob.profileId,
        preferences: { presencePluginId: plugin },
      },
    });
    expect(own.status()).toBe(400);
    expect((await own.json()).code).toBe("invalid_argument");
    const { page } = alice;
    const choice = page.getByTestId("profile-presence");
    const status = page.getByTestId("profile-presence-status");
    await openSettings(page, "Playback");
    await expect(status).toHaveText("Off");
    await expect(choice).toHaveValue("");
    await choice.selectOption(plugin);
    await expect(status).toHaveText("Off");
    const opted = await save(page);
    expect(opted.profileId).toBe(alice.profileId);
    expect(opted.availablePresencePluginIds).toEqual([plugin]);
    expect(opted.playbackPreferences?.presencePluginId).toBe(plugin);
    await expect(status).toHaveText("On");
    await page.getByTestId("profile-audio-languages").fill("ja, en");
    const edited = await save(page, "profile-save");
    expect(edited.availablePresencePluginIds).toEqual([plugin]);
    expect(edited.playbackPreferences?.presencePluginId).toBe(plugin);
    expect(edited.playbackPreferences?.preferredAudioLanguages).toEqual([
      "ja",
      "en",
    ]);
    await openSettings(page, "Profiles");
    await page.getByTestId("profile-new-name").fill("Evening");
    const creating = page.waitForResponse((r) =>
      r.url().endsWith(service + "CreateProfile"),
    );
    await page.getByTestId("profile-create").click();
    const added: Profile = (await (await creating).json()).profile;
    expect(added.profileId).not.toBe(alice.profileId);
    expect(added.playbackPreferences?.presencePluginId).toBeFalsy();
    expect(added.availablePresencePluginIds ?? []).toEqual([]);

    await switchProfileViaMenu(page, "Evening");
    await expect(page.getByTestId("rail-avatar")).toHaveAttribute(
      "title",
      "Evening",
    );
    await openSettings(page, "Playback");
    await expect(page.getByTestId("profile-save")).toBeVisible();
    await expect(choice).toHaveCount(0);

    await switchProfileViaMenu(page, originalName);
    await expect(page.getByTestId("rail-avatar")).toHaveAttribute(
      "title",
      originalName,
    );
    await openSettings(page, "Playback");
    await expect(status).toHaveText("On");
    await openSettings(page, "Profiles");
    const row = page.getByTestId("profile-row").filter({ hasText: "Evening" });
    await row.getByTestId("profile-delete").click();
    await row.getByTestId("profile-delete-confirm").click();
    await expect(row).toHaveCount(0);
    await page.reload();
    await openSettings(page, "Playback");
    await expect(choice).toHaveValue(plugin);
  } finally {
    await alice.context.close();
    await bob.context.close();
  }
});

test("Revocation while Discord is offline preserves playback preferences", async ({
  browser,
  request,
}) => {
  const alice = await openUser(browser, "alice", true);
  const endpoint = "http://e2e-fixtures:4000/admin/interop?action=discord-";
  try {
    expect((await request.post(endpoint + "offline")).ok()).toBe(true);
    const { page } = alice;
    await page.reload();
    await openSettings(page, "Playback");
    const status = page.getByTestId("profile-presence-status");
    await expect(status).toHaveText("Unavailable");
    await expect(page.getByTestId("profile-presence")).toHaveValue(plugin);
    await page.getByTestId("profile-presence").selectOption("");
    const saved = await save(page);
    expect(saved.profileId).toBe(alice.profileId);
    expect(saved.playbackPreferences?.presencePluginId).toBeFalsy();
    expect(saved.playbackPreferences?.preferredAudioLanguages).toEqual([
      "ja",
      "en",
    ]);
  } finally {
    expect((await request.post(endpoint + "ready")).ok()).toBe(true);
    await alice.context.close();
  }
  const fresh = await openUser(browser, "alice", true);
  try {
    const { profiles } = await rpc<{ profiles: Profile[] }>(
      fresh.request,
      "ProfileService/ListProfiles",
      {},
    );
    expect(profiles[0].playbackPreferences?.presencePluginId).toBeFalsy();
    // A failed upstream probe can leave the provider circuit open briefly.
    await expect
      .poll(
        async () => {
          const result = await rpc<{ profiles: Profile[] }>(
            fresh.request,
            "ProfileService/ListProfiles",
            {},
          );
          return result.profiles[0].availablePresencePluginIds;
        },
        { timeout: 30_000 },
      )
      .toEqual([plugin]);
    await fresh.page.reload();
    await openSettings(fresh.page, "Playback");
    await expect(fresh.page.getByTestId("profile-presence-status")).toHaveText(
      "Off",
    );
  } finally {
    await fresh.context.close();
  }
});
