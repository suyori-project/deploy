import { expect, type Locator, type Page } from "@playwright/test";
import { frames, seek, waitForVideo } from "./playback";
import { openVersionsModal, revealHud } from "./ui";

type Option = {
  optionId: string;
  height: number;
  audioChannels: number;
  dualAudio?: boolean;
};

export async function inspectStreamSelector(
  page: Page,
  video: Locator,
  episodeId: string,
  options: Option[],
) {
  const stereo = options.find((o) => o.audioChannels === 2);
  const dual = options.find((o) => o.dualAudio);
  if (!stereo || !dual || stereo.optionId === dual.optionId) {
    throw new Error("Expected separate stereo and dual-audio releases");
  }
  await seek(video, 11.5);
  await revealHud(page);
  const { dialog } = await openVersionsModal(
    page,
    page.getByTestId("player-versions-button"),
  );
  const rows = dialog.getByTestId("stream-option-row");
  await expect(rows).toHaveCount(2);
  await expect(dialog.getByRole("button", { name: /^Resume from / })).toBeVisible();
  const fromStart = dialog.getByRole("button", { name: "From the start" });
  await expect(fromStart).toBeVisible();

  // Verify manual refresh hits ListPlaybackOptions with bypassDiscoveryCache=true.
  const refreshed = page.waitForResponse(
    (r) =>
      r.url().endsWith("/ListPlaybackOptions") &&
      r.request().postDataJSON()?.bypassDiscoveryCache === true,
  );
  await dialog.getByRole("button", { name: "Refresh versions" }).click();
  expect((await refreshed).status()).toBe(200);

  for (const label of await rows.allInnerTexts()) {
    expect(/:\/\/|[?&]\w+=|\/sessions\//i.test(label)).toBe(false);
  }
  await expect(rows.filter({ hasText: "Dual Audio" })).toHaveCount(1);

  // Select "From the start" and switch to the dual-audio release.
  await fromStart.click();
  await expect(fromStart).toHaveAttribute("aria-pressed", "true");
  const resolving = page.waitForResponse((r) =>
    r.url().endsWith("/ResolvePlayback"),
  );
  await rows.filter({ hasText: `${dual.height}p` }).click();
  const response = await resolving;
  expect(response.status()).toBe(200);
  const request = response.request().postDataJSON();
  expect(request.canonicalEpisodeId).toBe(episodeId);
  expect(request.preferredOptionId).toBe(dual.optionId);
  expect((await response.json()).selectedOptionId).toBe(dual.optionId);
  await waitForVideo(page);
  await expect
    .poll(() =>
      video.evaluate(
        (el: HTMLVideoElement, height) =>
          el.videoHeight === height && el.currentTime < 2,
        dual.height,
      ),
    )
    .toBe(true);
  await frames(video);
}
