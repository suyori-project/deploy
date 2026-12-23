import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { chapters } from "./chapters";
import { inspectStreamSelector } from "./filters";
import { replayProgress } from "./offline";
import {
  frames,
  seek,
  styledSubtitles,
  waitForVideo,
  watchErrors,
} from "./playback";
import {
  assertSignedIn,
  closeSettings,
  exitPlayer,
  openSettings,
  openTitleDetails,
  openVersionsModal,
  revealHud,
  toggleStatsForNerds,
} from "./ui";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

type Option = {
  optionId: string;
  releaseTitle: string;
  height: number;
  dualAudio?: boolean;
  audioChannels: number;
  videoCodec: string;
  audioCodec: string;
};

const resolution = (page: Page) =>
  page.waitForResponse((r) => r.url().endsWith("/ResolvePlayback"));

async function chooseInPlayer(
  page: Page,
  option: Option,
  episodeId: string,
  playing: boolean,
) {
  const player = await waitForVideo(page);
  await seek(player, 6);
  await revealHud(page);
  const { dialog } = await openVersionsModal(
    page,
    page.getByTestId("player-versions-button"),
  );
  const choices = dialog.getByTestId("stream-option-row");
  await expect(choices).toHaveCount(2);
  const target = choices.filter({ hasText: `${option.height}p` });
  await expect(target).toContainText(/AV1/i);
  await expect(target).toContainText(/Opus/i);
  for (const label of await choices.allInnerTexts()) {
    expect(/:\/\/|[?&]\w+=|\/sessions\//i.test(label)).toBe(false);
  }
  await player.evaluate(async (el: HTMLVideoElement, active) => {
    el.playbackRate = 1.25;
    if (active) await el.play();
  }, playing);
  const changing = resolution(page);
  await target.click();
  const response = await changing;
  expect(response.status()).toBe(200);
  const request = response.request().postDataJSON();
  expect(request.preferredOptionId).toBe(option.optionId);
  expect(request.canonicalEpisodeId).toBe(episodeId);
  const { selectedOptionId, primaryStream } = await response.json();
  expect(selectedOptionId).toBe(option.optionId);
  expect(
    await page.evaluate(async (url) => {
      const read = await fetch(url, { headers: { Range: "bytes=0-1023" } });
      return read.status;
    }, primaryStream.streamUrl),
  ).toBe(206);
  await waitForVideo(page);
  await expect
    .poll(() => player.evaluate((el: HTMLVideoElement) => el.videoHeight))
    .toBe(option.height);
  await expect
    .poll(() =>
      player.evaluate(
        (el: HTMLVideoElement, active) =>
          el.currentTime >= 5.8 &&
          el.currentTime < (active ? 10 : 6.2) &&
          el.paused === !active &&
          el.playbackRate === 1.25,
        playing,
      ),
    )
    .toBe(true);
  await frames(player);
}

async function setStreamMode(page: Page, mode: "auto" | "choose") {
  const settings = await openSettings(page, "Playback");
  await settings
    .getByTestId(mode === "choose" ? "stream-mode-choose" : "stream-mode-auto")
    .click();
  const saved = page.waitForResponse((r) =>
    r.url().endsWith("/UpdatePlaybackPreferences"),
  );
  await settings.getByTestId("profile-save").click();
  expect((await saved).status()).toBe(200);
  await closeSettings(page);
}

test("Matroska, version switching, ALWAYS_CHOOSE mode and offline progress use the original episode and user", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const context = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });
  const page = await context.newPage();
  const errors = watchErrors(page);
  try {
    await page.goto(origin);
    await assertSignedIn(page, "Alice Operator");
    const card = page
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(page, card);

    const opening = resolution(page);
    await page.getByTestId("detail-play-button").click();
    const initial = await opening;
    expect(initial.status()).toBe(200);
    const { primaryStream } = await initial.json();
    expect(primaryStream.deliveryMode).toContain("DIRECT");
    expect(primaryStream.container).toMatch(/matroska|mkv/i);
    const video = await waitForVideo(page);
    await toggleStatsForNerds(page, true);
    await expect(page.getByTestId("stats-renderer")).toContainText(
      /(Matroska.*MSE|MSE.*Matroska)/i,
    );
    await toggleStatsForNerds(page, false);
    expect(
      await video.evaluate(
        (el: HTMLVideoElement) =>
          el.currentSrc.startsWith("blob:") && "MediaSource" in window,
      ),
    ).toBe(true);
    await frames(video);
    await styledSubtitles(page, video);
    await chapters(page, video);
    await frames(video);
    await exitPlayer(page);

    // Per-episode Versions button opens Stream Selector via ListPlaybackOptions with 0 ResolvePlayback calls.
    const ep3Card = page.locator(
      '[data-testid="episode-button"][data-episode-number="3"]',
    );
    const { dialog: ep3Versions } = await openVersionsModal(
      page,
      ep3Card.getByTestId("episode-versions-button"),
    );
    await expect(ep3Versions.getByTestId("stream-option-row")).toHaveCount(2);
    await ep3Versions
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(ep3Versions).toBeHidden();

    // Default AUTO_BEST launches 1-click best-ranked playback on episode click.
    const change = resolution(page);
    await ep3Card.locator("button.episode-main-btn").click();
    const response = await change;
    expect(response.status()).toBe(200);
    const payload = response.request().postDataJSON();
    expect(payload.canonicalEpisodeId).toBeTruthy();
    const data = await response.json();
    const options: Option[] = data.alternativeOptions;
    expect(options).toHaveLength(2);
    expect(data.fallbackOptions).toHaveLength(1);
    expect(new Set(options.map((option) => option.optionId)).size).toBe(2);
    expect(options.some((o) => o.height === 240 && o.audioChannels === 2)).toBe(
      true,
    );
    expect(options.some((o) => o.height === 360 && o.dualAudio)).toBe(true);
    for (const option of options) {
      expect(option.releaseTitle.includes("://")).toBe(false);
      expect(option.videoCodec).toBe("av1");
      expect(option.audioCodec).toBe("opus");
    }
    const original = options.find((o) => o.optionId === data.selectedOptionId);
    const alternate = options.find((o) => o.optionId !== data.selectedOptionId);
    if (!original || !alternate) throw new Error("Missing ranked options");
    await waitForVideo(page);
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.videoHeight))
      .toBe(original.height);
    await frames(video);
    await chooseInPlayer(page, alternate, payload.canonicalEpisodeId, true);
    await chooseInPlayer(page, original, payload.canonicalEpisodeId, false);
    await inspectStreamSelector(page, video, payload.canonicalEpisodeId, options);

    // STREAM_SELECTION_MODE_ALWAYS_CHOOSE opens Stream Selector instead of immediate playback.
    await exitPlayer(page);
    await setStreamMode(page, "choose");
    try {
      const { dialog: alwaysChooseDialog } = await openVersionsModal(
        page,
        ep3Card.locator("button.episode-main-btn"),
      );
      const pick = resolution(page);
      await alwaysChooseDialog
        .getByTestId("stream-option-row")
        .filter({ hasText: `${original.height}p` })
        .click();
      expect((await pick).status()).toBe(200);
      await waitForVideo(page);
      await exitPlayer(page);
    } finally {
      await setStreamMode(page, "auto");
    }

    const stale = await context.request.post(
      origin + "/suyori.api.v1.PlaybackService/ResolvePlayback",
      {
        data: { ...payload, preferredOptionId: "no-longer-present" },
      },
    );
    expect(stale.status()).toBe(404);

    // Launch Ep 3 once more under AUTO_BEST to verify offline progress queue replay.
    const relaunch = resolution(page);
    await ep3Card.locator("button.episode-main-btn").click();
    expect((await relaunch).status()).toBe(200);
    const activeVideo = await waitForVideo(page);
    expect(errors).toEqual([]);
    await replayProgress(page, activeVideo, payload.canonicalEpisodeId);
  } finally {
    await context.close();
  }
});
