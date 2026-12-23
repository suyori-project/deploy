import path from "node:path";
import { expect, type BrowserContext, type Page, test } from "@playwright/test";
import { watchErrors } from "./playback";
import {
  assertSignedIn,
  closeSettings,
  openSettings,
  switchProfileViaMenu,
} from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const peer = process.env.E2E_PEER_URL || "http://client-peer:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";
const service = "/suyori.api.v1.ProfileService/";

type Profile = {
  profileId: string;
  name: string;
  isDefault?: boolean;
  defaultDomain?: string;
  playbackPreferences?: {
    preferredAudioLanguages?: string[];
    preferredSubtitleLanguages?: string[];
  };
};

async function list(context: BrowserContext, base: string) {
  const result = await context.request.post(base + service + "ListProfiles", {
    data: {},
  });
  expect(result.status()).toBe(200);
  return (await result.json()).profiles as Profile[];
}

async function save(page: Page) {
  const response = page.waitForResponse((r) =>
    r.url().endsWith(service + "UpdateProfile"),
  );
  await page.getByTestId("profile-save").click();
  const result = await response;
  expect(result.status()).toBe(200);
  return (await result.json()).profile as Profile;
}

test("one owner manages profile defaults and another user cannot read, rename or remove them", async ({
  browser,
}) => {
  const alice = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });
  const bob = await browser.newContext({
    storageState: path.join(state, "bob-state.json"),
  });
  try {
    const page = await alice.newPage();
    const errors = watchErrors(page);
    await page.goto(origin);
    const row = (name: string) =>
      page.getByTestId("profile-row").filter({ hasText: name });
    await assertSignedIn(page, "Alice Operator");
    await openSettings(page, "Profiles");
    await expect(page.getByTestId("manage-profiles")).toBeVisible();
    const [original] = await list(alice, origin);
    expect(original.isDefault).toBe(true);
    await page.getByTestId("profile-new-name").fill("Evening");
    const creating = page.waitForResponse((r) =>
      r.url().endsWith(service + "CreateProfile"),
    );
    await page.getByTestId("profile-create").click();
    const response = await creating;
    expect(response.status()).toBe(200);
    const extra: Profile = (await response.json()).profile;
    expect(extra.name).toBe("Evening");
    expect(extra.profileId).not.toBe(original.profileId);
    await row("Evening").getByTestId("profile-edit").click();
    await page.getByTestId("profile-name").fill("Film nights");
    await page.getByTestId("profile-domain").selectOption("MEDIA_DOMAIN_MOVIE");
    await page.getByTestId("profile-audio-languages").fill("ja, en");
    await page.getByTestId("profile-subtitle-languages").fill("en, fr");
    await page.getByTestId("profile-default").check();
    const updated = await save(page);
    expect(updated.profileId).toBe(extra.profileId);
    expect(updated.name).toBe("Film nights");
    expect(updated.isDefault).toBe(true);
    expect(updated.defaultDomain).toBe("MEDIA_DOMAIN_MOVIE");
    expect(updated.playbackPreferences?.preferredAudioLanguages).toEqual([
      "ja",
      "en",
    ]);
    expect(updated.playbackPreferences?.preferredSubtitleLanguages).toEqual([
      "en",
      "fr",
    ]);

    for (const rpc of ["UpdateProfile", "DeleteProfile"]) {
      const result = await bob.request.post(peer + service + rpc, {
        data:
          rpc === "UpdateProfile"
            ? { profileId: extra.profileId, name: "Other user" }
            : { profileId: extra.profileId },
      });
      expect(result.status()).toBe(403);
    }
    const peers = await list(bob, peer);
    expect(peers).toHaveLength(1);
    expect(peers[0].profileId).not.toBe(extra.profileId);
    const profiles = await list(alice, origin);
    expect(profiles.filter((p) => p.isDefault)).toEqual([updated]);

    await switchProfileViaMenu(page, "Film nights");
    await expect(page.getByTestId("rail-avatar")).toHaveAttribute(
      "title",
      "Film nights",
    );
    await page.reload();
    await expect(page.getByTestId("rail-avatar")).toHaveAttribute(
      "title",
      "Film nights",
    );
    await openSettings(page, "Profiles");
    await expect(row("Film nights")).toBeVisible();

    await switchProfileViaMenu(page, original.name);
    await expect(page.getByTestId("rail-avatar")).toHaveAttribute(
      "title",
      original.name,
    );
    await openSettings(page, "Profiles");
    await row(original.name).getByTestId("profile-edit").click();
    await page.getByTestId("profile-default").check();
    expect((await save(page)).isDefault).toBe(true);
    await row("Film nights").getByTestId("profile-delete").click();
    const deleting = page.waitForResponse((r) =>
      r.url().endsWith(service + "DeleteProfile"),
    );
    await page.getByTestId("profile-delete-confirm").click();
    const deletion = await deleting;
    expect(deletion.status()).toBe(200);
    expect(deletion.request().postDataJSON().profileId).toBe(extra.profileId);
    await expect(row("Film nights")).toHaveCount(0);
    expect((await list(alice, origin)).map((p) => p.profileId)).toEqual([
      original.profileId,
    ]);
    await closeSettings(page);
    await page.getByTestId("nav-browse").click();
    await expect(
      page.getByText("Frieren: Beyond Journey's End").first(),
    ).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await alice.close();
    await bob.close();
  }
});
