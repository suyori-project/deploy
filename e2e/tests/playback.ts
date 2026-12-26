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

export async function assertAssCuePixels(
  page: Page,
  expected: "first" | "second",
  timeout = 15_000,
) {
  const overlay = page.getByTestId("ass-overlay");
  await expect(overlay).toBeVisible({ timeout });
  await expect
    .poll(
      () =>
        overlay.evaluate(
          (layer: HTMLCanvasElement, cue: "first" | "second") => {
            const rect = layer.getBoundingClientRect();
            const player = document
              .querySelector("video")
              ?.getBoundingClientRect();
            if (
              !player ||
              rect.width < 100 ||
              rect.height < 50 ||
              Math.min(rect.right, player.right) -
                Math.max(rect.left, player.left) <
                player.width * 0.75
            ) {
              return { ok: false, aligned: false, magenta: 0, cyanGreen: 0 };
            }
            const canvas = document.createElement("canvas");
            canvas.width = layer.width;
            canvas.height = layer.height;
            const ctx = canvas.getContext("2d");
            if (!ctx) {
              return { ok: false, aligned: false, magenta: 0, cyanGreen: 0 };
            }
            ctx.drawImage(layer, 0, 0);
            const rgba = ctx.getImageData(
              0,
              0,
              canvas.width,
              canvas.height,
            ).data;
            let magenta = 0;
            let cyanGreen = 0;
            for (let i = 0; i < rgba.length; i += 4) {
              const r = rgba[i];
              const g = rgba[i + 1];
              const b = rgba[i + 2];
              const a = rgba[i + 3];
              if (a <= 100) continue;
              if (r > 180 && g < 90 && b > 180) magenta++;
              else if (r < 140 && g > 180 && b > 150) cyanGreen++;
            }
            const ok =
              cue === "first"
                ? magenta > 100 && cyanGreen === 0
                : cyanGreen > 100 && magenta === 0;
            return { ok, aligned: true, magenta, cyanGreen };
          },
          expected,
        ),
      {
        timeout,
        message: `Expected ASS overlay to render ${expected} cue cleanly`,
      },
    )
    .toMatchObject({ ok: true, aligned: true });
}

export async function verifyTrackPickerPipIsolation(
  page: Page,
  video: Locator,
) {
  const pipEnabled = await page.evaluate(() =>
    Boolean(document.pictureInPictureEnabled),
  );
  await expect(page.getByTestId("player-pip-button")).toHaveCount(
    pipEnabled ? 1 : 0,
  );
  await expect
    .poll(() =>
      video.evaluate((el: HTMLVideoElement) =>
        el.hasAttribute("disablepictureinpicture"),
      ),
    )
    .toBe(!pipEnabled);

  await video.evaluate(async (el: HTMLVideoElement) => {
    el.muted = true;
    if (el.currentTime > 7) el.currentTime = 1.5;
    if (el.paused) await el.play();
  });
  await expect
    .poll(() =>
      video.evaluate(
        (el: HTMLVideoElement) => !el.seeking && !el.paused && !el.ended,
      ),
    )
    .toBe(true);

  await revealHud(page);
  await page.getByTestId("player-tracks-button").click();
  const popover = page.getByTestId("track-picker-popover");
  await expect(popover).toBeVisible();
  await expect(page.getByTestId("cinema-player")).toHaveAttribute(
    "data-popover-open",
    "true",
  );
  await expect
    .poll(() =>
      video.evaluate((el: HTMLVideoElement) =>
        el.hasAttribute("disablepictureinpicture"),
      ),
    )
    .toBe(true);

  await popover.getByRole("button", { name: "Close tracks" }).click();
  await expect(popover).toHaveCount(0);
  await expect(page.getByTestId("cinema-player")).toHaveAttribute(
    "data-popover-open",
    "false",
  );
  await expect
    .poll(() =>
      video.evaluate((el: HTMLVideoElement) =>
        el.hasAttribute("disablepictureinpicture"),
      ),
    )
    .toBe(!pipEnabled);

  const postClose = await video.evaluate((el: HTMLVideoElement) => ({
    paused: el.paused,
    ended: el.ended,
    pipActive: document.pictureInPictureElement != null,
  }));
  expect(postClose.pipActive).toBe(false);
  expect(postClose.ended).toBe(false);
  expect(postClose.paused).toBe(false);
}

export async function assertAssOverlayLockedToVideo(
  page: Page,
  video: Locator,
) {
  const overlay = page.getByTestId("ass-overlay");
  const playerStage = page.getByTestId("cinema-player");
  await expect(overlay).toBeVisible();

  const readGeometry = () =>
    page.evaluate(() => {
      const layer = document.querySelector<HTMLCanvasElement>(
        '[data-testid="ass-overlay"]',
      );
      const vid = document.querySelector<HTMLVideoElement>(
        '[data-testid="player-video"]',
      );
      if (!layer || !vid) return null;
      const o = layer.getBoundingClientRect();
      const v = vid.getBoundingClientRect();
      const style = getComputedStyle(layer);
      let content = {
        left: v.left,
        top: v.top,
        width: v.width,
        height: v.height,
      };
      if (vid.videoWidth > 0 && vid.videoHeight > 0 && v.width > 0 && v.height > 0) {
        const videoAspect = vid.videoWidth / vid.videoHeight;
        const boxAspect = v.width / v.height;
        if (videoAspect > boxAspect) {
          const renderedHeight = v.width / videoAspect;
          content = {
            left: v.left,
            top: v.top + (v.height - renderedHeight) / 2,
            width: v.width,
            height: renderedHeight,
          };
        } else {
          const renderedWidth = v.height * videoAspect;
          content = {
            left: v.left + (v.width - renderedWidth) / 2,
            top: v.top,
            width: renderedWidth,
            height: v.height,
          };
        }
      }
      return {
        overlay: { left: o.left, top: o.top, width: o.width, height: o.height },
        video: { left: v.left, top: v.top, width: v.width, height: v.height },
        content,
        objectFit: style.objectFit,
        zIndex: style.zIndex,
      };
    });

  const assertAlignedToVideo = (
    geom: NonNullable<Awaited<ReturnType<typeof readGeometry>>>,
    label: string,
  ) => {
    expect(geom.objectFit, `${label}: object-fit`).toBe("contain");
    expect(geom.zIndex, `${label}: z-index`).toBe("3");
    expect(geom.overlay.width).toBeGreaterThan(100);
    expect(geom.overlay.height).toBeGreaterThan(50);
    const matchesTarget = (target: typeof geom.video) =>
      (["left", "top", "width", "height"] as const).every(
        (key) => Math.abs(geom.overlay[key] - target[key]) <= 1.0,
      );
    expect(
      matchesTarget(geom.content) || matchesTarget(geom.video),
      `${label}: ASS overlay ${JSON.stringify(geom.overlay)} diverged from video frame ${JSON.stringify(geom.content)} / ${JSON.stringify(geom.video)}`,
    ).toBe(true);
  };

  // 1. HUD hidden during active playback.
  await video.evaluate(async (el: HTMLVideoElement) => {
    el.muted = true;
    if (el.currentTime > 6) el.currentTime = 1.5;
    if (el.paused) await el.play();
  });
  await expect(playerStage).toHaveAttribute("data-popover-open", "false");
  await expect(playerStage).toHaveAttribute("data-hud-visible", "false", {
    timeout: 8_000,
  });
  const hiddenGeom = await readGeometry();
  expect(hiddenGeom).not.toBeNull();
  assertAlignedToVideo(hiddenGeom!, "HUD hidden");

  // 2. HUD visible (paused so HUD stays open): strict 0px shift.
  await video.evaluate((el: HTMLVideoElement) => {
    el.pause();
  });
  await revealHud(page);
  await expect(playerStage).toHaveAttribute("data-hud-visible", "true");
  await expect(playerStage).toHaveAttribute("data-popover-open", "false");
  const visibleGeom = await readGeometry();
  expect(visibleGeom).not.toBeNull();
  assertAlignedToVideo(visibleGeom!, "HUD visible");
  for (const key of ["left", "top", "width", "height"] as const) {
    expect(
      Math.abs(visibleGeom!.overlay[key] - hiddenGeom!.overlay[key]),
      `ASS overlay ${key} shifted when HUD revealed`,
    ).toBeLessThanOrEqual(0.5);
  }

  // 3. TrackPickerPopover open: still strict 1:1 video lock (0px shift).
  await page.getByTestId("player-tracks-button").click();
  const popover = page.getByTestId("track-picker-popover");
  await expect(popover).toBeVisible();
  await expect(playerStage).toHaveAttribute("data-popover-open", "true");
  const popoverGeom = await readGeometry();
  expect(popoverGeom).not.toBeNull();
  assertAlignedToVideo(popoverGeom!, "TrackPickerPopover open");
  for (const key of ["left", "top", "width", "height"] as const) {
    expect(
      Math.abs(popoverGeom!.overlay[key] - hiddenGeom!.overlay[key]),
      `ASS overlay ${key} shifted when TrackPickerPopover opened`,
    ).toBeLessThanOrEqual(0.5);
  }

  await popover.getByRole("button", { name: "Close tracks" }).click();
  await expect(popover).toHaveCount(0);
  await expect(playerStage).toHaveAttribute("data-popover-open", "false");
}

export async function styledSubtitles(
  page: Page,
  video: Locator,
  options?: { verifyLock?: boolean },
) {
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
  if (options?.verifyLock) {
    await assertAssOverlayLockedToVideo(page, video);
  }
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
