import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { chapters } from "./chapters";
import { quickFilters } from "./filters";
import { replayProgress } from "./offline";
import {
  frames,
  seek,
  styledSubtitles,
  waitForVideo,
  watchErrors,
} from "./playback";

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

async function choose(
  page: Page,
  option: Option,
  episodeId: string,
  playing: boolean,
) {
  const player = await waitForVideo(page);
  await seek(player, 6);
  const choices = page.getByTestId("version-option");
  if (!(await choices.first().isVisible()))
    await page.getByTestId("version-picker").click();
  await expect(choices).toHaveCount(2);
  const target = choices.filter({ hasText: String(option.height) });
  await expect(target).toHaveAttribute("aria-pressed", "false");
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

test("Matroska, version changes and offline progress use the original episode and user", async ({
  browser,
}) => {
  const context = await browser.newContext({
    storageState: path.join(state, "alice-state.json"),
  });
  const page = await context.newPage();
  const errors = watchErrors(page);
  await page.goto(origin);
  const opening = resolution(page);
  await page.getByText("Frieren: Beyond Journey's End").first().click();
  const initial = await opening;
  expect(initial.status()).toBe(200);
  const { primaryStream } = await initial.json();
  expect(primaryStream.deliveryMode).toContain("DIRECT");
  expect(primaryStream.container).toMatch(/matroska|mkv/i);
  const video = await waitForVideo(page);
  await expect(page.getByTestId("player-engine")).toContainText(
    /Matroska.*MSE/i,
  );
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

  const change = resolution(page);
  await page
    .locator('[data-testid="episode-button"][data-episode-number="3"]')
    .click();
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
  await choose(page, alternate, payload.canonicalEpisodeId, true);
  await choose(page, original, payload.canonicalEpisodeId, false);
  await quickFilters(page, video, payload.canonicalEpisodeId, options);
  const stale = await context.request.post(
    origin + "/suyori.api.v1.PlaybackService/ResolvePlayback",
    {
      data: { ...payload, preferredOptionId: "no-longer-present" },
    },
  );
  expect(stale.status()).toBe(404);
  expect(errors).toEqual([]);
  await replayProgress(page, video, payload.canonicalEpisodeId);
  await context.close();
});
