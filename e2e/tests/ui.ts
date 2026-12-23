import { expect, type Locator, type Page, type Request } from "@playwright/test";

export type SettingsTabName = "Playback" | "Profiles" | "Trackers & Sync";

const SIGN_IN_BANNED = /\bPKCE\b|Server Public API URL|ConnectRPC|Search canonical library/i;

export async function assertCleanSignIn(page: Page) {
  await expect(page.getByTestId("login-oidc-button")).toBeVisible();
  await expect(page.locator("input")).toHaveCount(0);
  const text = await page.locator("body").innerText();
  expect(SIGN_IN_BANNED.test(text), `Unexpected jargon on Sign-In: ${text}`).toBe(false);
}

export async function assertSignedIn(page: Page, expectedName: string) {
  const viewport = page.viewportSize();
  const isMobile = Boolean(viewport && viewport.width < 768);
  if (isMobile) {
    await expect(page.getByRole("navigation", { name: "Mobile navigation" })).toBeVisible();
  } else {
    await expect(page.getByTestId("rail-avatar")).toBeVisible();
  }
  const origin = new URL(page.url()).origin;
  const res = await page.context().request.post(
    origin + "/suyori.api.v1.AuthService/GetCurrentUser",
    { data: {} },
  );
  expect(res.status()).toBe(200);
  const { user } = await res.json();
  expect(String(user?.displayName ?? "")).toContain(expectedName);
}

export async function openSettings(page: Page, tab: SettingsTabName = "Playback") {
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const alreadyOpen =
    (await dialog.isVisible()) ||
    (await dialog
      .waitFor({ state: "visible", timeout: 500 })
      .then(() => true)
      .catch(() => false));
  if (!alreadyOpen) {
    const viewport = page.viewportSize();
    if (viewport && viewport.width < 768) {
      await page
        .getByRole("navigation", { name: "Mobile navigation" })
        .getByRole("button", { name: "Profile" })
        .click();
    } else {
      await page.getByTestId("nav-settings").click();
    }
    await expect(dialog).toBeVisible();
  }
  const tabButton = dialog.getByRole("tab", { name: tab, exact: true });
  await tabButton.click();
  await expect(tabButton).toHaveAttribute("aria-selected", "true");
  return dialog;
}

export async function closeSettings(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Settings" });
  if (await dialog.isVisible()) {
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
}

export async function openTitleDetails(page: Page, card: Locator) {
  let resolveCalls = 0;
  const onRequest = (req: Request) => {
    if (req.url().endsWith("/ResolvePlayback")) resolveCalls += 1;
  };
  page.on("request", onRequest);
  try {
    const mediaLoaded = page.waitForResponse((r) =>
      r.url().endsWith("/GetMedia") && r.status() === 200,
    );
    await card.click();
    await mediaLoaded;
    await expect(page.getByTestId("detail-play-button")).toBeVisible();
    // Give any stray client effect a tick to fire before asserting 0 ResolvePlayback RPCs.
    await page.waitForTimeout(250);
    expect(resolveCalls, "Card click must never call ResolvePlayback").toBe(0);
  } finally {
    page.off("request", onRequest);
  }
}

export async function openVersionsModal(page: Page, trigger: Locator) {
  let resolveCalls = 0;
  const onRequest = (req: Request) => {
    if (req.url().endsWith("/ResolvePlayback")) resolveCalls += 1;
  };
  page.on("request", onRequest);
  try {
    const listed = page.waitForResponse((r) =>
      r.url().endsWith("/ListPlaybackOptions"),
    );
    await trigger.click();
    const response = await listed;
    expect(response.status()).toBe(200);
    const dialog = page.getByRole("dialog", { name: /^Versions for /i });
    await expect(dialog).toBeVisible();
    await page.waitForTimeout(200);
    expect(
      resolveCalls,
      "Opening Versions must call ListPlaybackOptions without opening a playback session",
    ).toBe(0);
    return { response, dialog };
  } finally {
    page.off("request", onRequest);
  }
}

export async function openEpisodeVersionsModal(page: Page, episodeCard: Locator) {
  await episodeCard
    .locator('button[aria-label^="More actions for episode"]')
    .click();
  return openVersionsModal(
    page,
    episodeCard.getByRole("menuitem", { name: "Choose version" }),
  );
}

export async function revealHud(page: Page) {
  const stage = page.getByTestId("cinema-player");
  await expect(stage).toBeVisible();
  const box = await stage.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.move(box.x + box.width * 0.52, box.y + box.height * 0.52);
  }
  await expect(page.getByTestId("cinema-hud")).toHaveAttribute(
    "data-hud-visible",
    "true",
  );
}

export async function toggleStatsForNerds(page: Page, shouldShow: boolean) {
  await revealHud(page);
  const stats = page.getByTestId("stats-for-nerds");
  const currentlyOpen = await stats.isVisible();
  if (currentlyOpen === shouldShow) return;
  await page.getByTestId("player-settings-button").click();
  await expect(page.getByTestId("player-settings-menu")).toBeVisible();
  await page.getByTestId("toggle-stats-for-nerds").click();
  if (shouldShow) {
    await expect(stats).toBeVisible();
  } else {
    await expect(stats).toHaveCount(0);
  }
}

export async function exitPlayer(page: Page) {
  await revealHud(page);
  const stopped = page.waitForResponse((r) =>
    r.url().endsWith("/StopPlaybackSession"),
  );
  await page.getByTestId("player-back-button").click();
  const reply = await stopped;
  expect(reply.status()).toBe(200);
  expect((await reply.json()).released).toBe(true);
  await expect(page.getByTestId("detail-play-button")).toBeVisible();
}

export async function switchProfileViaMenu(page: Page, profileName: string) {
  await closeSettings(page);
  await page.getByTestId("rail-avatar").click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: profileName, exact: true }).click();
}
