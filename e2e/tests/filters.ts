import { expect, type Locator, type Page } from "@playwright/test";
import { frames, seek, waitForVideo } from "./playback";

type Option = {
  optionId: string;
  height: number;
  audioChannels: number;
  dualAudio?: boolean;
};

export async function quickFilters(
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
  const current = await video.evaluate(
    (el: HTMLVideoElement) => el.videoHeight,
  );
  const choices = page.getByTestId("version-option");
  const picker = page.getByTestId("version-picker");
  const modes = [
    { id: "quick-stereo", target: stereo },
    { id: "quick-dual", target: dual },
  ];
  if (current === stereo.height) modes.reverse();
  for (const { id, target } of modes) {
    if (await choices.first().isVisible()) await picker.click();
    await seek(video, 8.5);
    const toggler = page.getByTestId(id);
    await expect(toggler).toHaveAttribute("aria-pressed", "false");
    const resolving = page.waitForResponse((r) =>
      r.url().endsWith("/ResolvePlayback"),
    );
    await toggler.click();
    const response = await resolving;
    expect(response.status()).toBe(200);
    const request = response.request().postDataJSON();
    expect(request.canonicalEpisodeId).toBe(episodeId);
    expect(request.preferredOptionId).toBe(target.optionId);
    expect((await response.json()).selectedOptionId).toBe(target.optionId);
    await waitForVideo(page);
    await expect
      .poll(() =>
        video.evaluate(
          (el: HTMLVideoElement, height) =>
            el.videoHeight === height &&
            !el.seeking &&
            el.paused &&
            Math.abs(el.currentTime - 8.5) < 0.2,
          target.height,
        ),
      )
      .toBe(true);
    await expect(toggler).toHaveAttribute("aria-pressed", "true");
    await frames(video);
    if (!(await choices.first().isVisible())) await picker.click();
    await expect(choices).toHaveCount(1);
    await expect(choices).toContainText(String(target.height));
    await expect(choices).toHaveAttribute("aria-pressed", "true");
    expect(/:\/\/|[?&]\w+=|\/sessions\//i.test(await choices.innerText())).toBe(
      false,
    );
    await picker.click();
    await toggler.click();
    await expect(toggler).toHaveAttribute("aria-pressed", "false");
    await picker.click();
    await expect(choices).toHaveCount(2);
    await picker.click();
  }
  for (const id of ["quick-direct", "quick-sdr", "quick-hide-remux"]) {
    const button = page.getByTestId(id);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "false");
  }
}
