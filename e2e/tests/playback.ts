import {
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { revealHud } from "./ui";

export async function waitForVideo(page: Page) {
  const video = page.getByTestId("player-video");
  await expect(video).toBeVisible();
  await expect
    .poll(() =>
      video.evaluate(
        (el: HTMLVideoElement) =>
          !el.controls &&
          el.readyState >= 2 &&
          el.videoHeight > 0 &&
          el.videoWidth > 0 &&
          !el.error &&
          Number(getComputedStyle(el).opacity) > 0.95,
      ),
    )
    .toBe(true);
  return video;
}

export async function seek(video: Locator, seconds: number, timeout = 20_000) {
  await video.evaluate((el: HTMLVideoElement, time) => {
    el.pause();
    el.muted = true;
    el.currentTime = time;
  }, seconds);
  await expect
    .poll(
      () =>
        video.evaluate(
          (el: HTMLVideoElement, time) =>
            !el.seeking &&
            Math.abs(el.currentTime - time) < 0.25 &&
            el.readyState >= 2,
          seconds,
        ),
      { timeout },
    )
    .toBe(true);
}

export async function frames(video: Locator) {
  const uniqueFrames = await video.evaluate(async (el: HTMLVideoElement) => {
    el.muted = true;
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 27;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const hashes = new Set<number>();
    const started = el.currentTime;
    const deadline = performance.now() + 5000;
    await el.play();
    while (el.currentTime - started < 0.65 && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 75));
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      const rgb = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let hash = 0;
      let bright = 0;
      for (let i = 0; i < rgb.length; i += 4) {
        if (rgb[i] + rgb[i + 1] + rgb[i + 2] > 220) bright++;
        hash =
          ((hash * 31) ^ rgb[i] ^ (rgb[i + 1] << 8) ^ (rgb[i + 2] << 16)) | 0;
      }
      if (bright > 150) hashes.add(hash);
    }
    el.pause();
    return el.currentTime - started >= 0.5 ? hashes.size : 0;
  });
  expect(uniqueFrames).toBeGreaterThanOrEqual(3);
}

export async function chooseCaption(page: Page, format: RegExp | null) {
  await revealHud(page);
  const popover = page.getByTestId("track-picker-popover");
  if (!(await popover.isVisible())) {
    await page.getByTestId("player-tracks-button").click();
    await expect(popover).toBeVisible();
  }
  if (format === null) {
    await popover.getByTestId("subtitle-option-off").click();
  } else {
    const option = popover
      .getByTestId("subtitle-option-item")
      .filter({ hasText: format })
      .first();
    await expect(option).toBeVisible();
    await option.click();
  }
  await popover.getByRole("button", { name: "Close tracks" }).click();
  await expect(popover).toHaveCount(0);
}

export async function styledSubtitles(page: Page, video: Locator) {
  await chooseCaption(page, /ASS/i);
  await seek(video, 2);
  const overlay = page.getByTestId("ass-overlay");
  await expect(overlay).toBeVisible();
  await expect
    .poll(() =>
      overlay.evaluate((layer: HTMLCanvasElement) => {
        const rect = layer.getBoundingClientRect();
        const player = document.querySelector("video")!.getBoundingClientRect();
        if (
          rect.width < 100 ||
          rect.height < 50 ||
          Math.min(rect.right, player.right) -
            Math.max(rect.left, player.left) <
            player.width * 0.75
        )
          return 0;
        const canvas = document.createElement("canvas");
        canvas.width = layer.width;
        canvas.height = layer.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(layer, 0, 0);
        const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let magenta = 0;
        for (let i = 0; i < rgba.length; i += 4) {
          if (
            rgba[i] > 180 &&
            rgba[i + 1] < 90 &&
            rgba[i + 2] > 180 &&
            rgba[i + 3] > 100
          )
            magenta++;
        }
        return magenta;
      }),
    )
    .toBeGreaterThan(100);
  const skip = page.getByTestId("skip-segment");
  await expect(skip).toContainText("Skip Intro");
  await skip.click();
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeCloseTo(5, 1);
  await expect(skip).toBeHidden();
  await chooseCaption(page, null);
  await expect(overlay).toHaveCount(0);
}

export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", () => errors.push("uncaught exception"));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push("console error");
  });
  return errors;
}

export async function clearLibraryFields(page: Page) {
  async function save(note: string, value: string) {
    await page.getByTestId("detail-edit-button").click();
    const dialog = page.getByRole("dialog", { name: "Edit library details" });
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("library-notes-input").fill(note);
    await dialog.getByTestId("library-score-input").fill(value);
    const pending = page.waitForResponse((res) =>
      res.url().endsWith("/UpdateLibraryEntry"),
    );
    await dialog.getByTestId("library-save-button").click();
    const response = await pending;
    expect(response.status()).toBe(200);
    await expect(dialog).toBeHidden();
    return (await response.json()).entry;
  }
  const written = await save("Revisit this chapter", "40");
  expect(written.notes).toBe("Revisit this chapter");
  expect(written.scoreNormalized).toBe(40);
  const cleared = await save("", "");
  expect(cleared.notes || "").toBe("");
  expect(cleared.scoreNormalized).toBeUndefined();
}

export async function sessions(request: APIRequestContext) {
  const result = await request.post(
    "http://worker-ffmpeg:8081/suyori.plugin.v1.PlaybackTransformPluginService/GetTransformCapabilities",
    { data: {} },
  );
  expect(result.status()).toBe(200);
  return Number((await result.json()).capabilities.activeSessions || 0);
}
