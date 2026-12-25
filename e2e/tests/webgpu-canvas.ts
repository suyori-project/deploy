import { expect, type Page, type Request, type Response } from "@playwright/test";
import { toggleStatsForNerds } from "./ui";
import { parsePlayerSeconds } from "./webgpu-helpers";

export interface CanvasPixelSample {
  width: number;
  height: number;
  nonBlackRatio: number;
  meanLuminance: number;
  chromaRatio: number;
  rgb: number[];
}

export interface CanvasPixelDelta {
  changedPixelRatio: number;
  meanAbsDiff: number;
}

export interface ProgressRpcEvent {
  atMs: number;
  positionSeconds: number;
  paused: boolean;
  playbackSessionId: string;
}

/**
 * Captures the central interior video region of the WebGPU cinema player stage
 * (strictly excluding top/bottom HUD bars, Skip Intro pill, Stats popover, and
 * top/bottom ASS subtitle bands) and computes real luminance, chroma, and RGB
 * samples so a black screen with an advancing clock can never pass CI.
 */
export async function sampleVideoCanvasPixels(
  page: Page,
): Promise<CanvasPixelSample> {
  await toggleStatsForNerds(page, false);
  await expect(page.getByTestId("player-loading")).toHaveCount(0, {
    timeout: 20_000,
  });

  const stage = page.getByTestId("cinema-player");
  await expect(stage).toBeVisible();
  const box = await stage.boundingBox();
  expect(box, "cinema-player stage must have a valid bounding box").toBeTruthy();

  const clip = {
    x: Math.round(box!.x + box!.width * 0.18),
    y: Math.round(box!.y + box!.height * 0.22),
    width: Math.max(32, Math.round(box!.width * 0.64)),
    height: Math.max(24, Math.round(box!.height * 0.5)),
  };
  const pngBuffer = await page.screenshot({ clip, type: "png" });
  const base64 = pngBuffer.toString("base64");

  return page.evaluate(async (encoded) => {
    const res = await fetch(`data:image/png;base64,${encoded}`);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    const width = 80;
    const height = 45;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("2d canvas context unavailable");
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const rgb: number[] = [];
    let nonBlack = 0;
    let chroma = 0;
    let lumSum = 0;
    const total = width * height;
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i]!;
      const g = rgba[i + 1]!;
      const b = rgba[i + 2]!;
      rgb.push(r, g, b);
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumSum += y;
      if (y > 18) nonBlack += 1;
      if (Math.max(r, g, b) - Math.min(r, g, b) > 25) chroma += 1;
    }
    return {
      width,
      height,
      nonBlackRatio: nonBlack / total,
      meanLuminance: lumSum / total,
      chromaRatio: chroma / total,
      rgb,
    };
  }, base64);
}

export function computePixelDelta(
  before: CanvasPixelSample,
  after: CanvasPixelSample,
): CanvasPixelDelta {
  expect(before.rgb.length).toBe(after.rgb.length);
  const pixelCount = before.rgb.length / 3;
  let changed = 0;
  let diffSum = 0;
  for (let i = 0; i < before.rgb.length; i += 3) {
    const diff =
      Math.abs(before.rgb[i]! - after.rgb[i]!) +
      Math.abs(before.rgb[i + 1]! - after.rgb[i + 1]!) +
      Math.abs(before.rgb[i + 2]! - after.rgb[i + 2]!);
    diffSum += diff;
    if (diff > 24) changed += 1;
  }
  return {
    changedPixelRatio: changed / pixelCount,
    meanAbsDiff: diffSum / (pixelCount * 3),
  };
}

export function assertNonBlackVideoFrame(
  sample: CanvasPixelSample,
  label: string,
): void {
  expect(
    sample.nonBlackRatio,
    `${label}: video canvas looks black (nonBlackRatio=${sample.nonBlackRatio.toFixed(3)})`,
  ).toBeGreaterThanOrEqual(0.45);
  expect(
    sample.meanLuminance,
    `${label}: video canvas luminance too low (${sample.meanLuminance.toFixed(1)})`,
  ).toBeGreaterThanOrEqual(45);
  expect(
    sample.chromaRatio,
    `${label}: video canvas lacks color bars/content (chromaRatio=${sample.chromaRatio.toFixed(3)})`,
  ).toBeGreaterThanOrEqual(0.3);
}

export function assertVisualSeekChange(
  before: CanvasPixelSample,
  after: CanvasPixelSample,
  label: string,
  minChangedRatio = 0.01,
  minMeanAbsDiff = 1.5,
): CanvasPixelDelta {
  assertNonBlackVideoFrame(after, label);
  const delta = computePixelDelta(before, after);
  expect(
    delta.changedPixelRatio,
    `${label}: canvas pixels did not change after seek (changedPixelRatio=${delta.changedPixelRatio.toFixed(4)})`,
  ).toBeGreaterThanOrEqual(minChangedRatio);
  expect(
    delta.meanAbsDiff,
    `${label}: canvas pixel delta too small after seek (meanAbsDiff=${delta.meanAbsDiff.toFixed(2)})`,
  ).toBeGreaterThanOrEqual(minMeanAbsDiff);
  return delta;
}

export async function readFramesPresented(page: Page): Promise<number> {
  await toggleStatsForNerds(page, true);
  const text = (await page.getByTestId("stats-frames").textContent()) ?? "";
  const match = /^(\d+)\s+presented/.exec(text.trim());
  return match ? Number(match[1]) : 0;
}

export async function waitForFramesPresentedAbove(
  page: Page,
  baseline: number,
  timeout = 25_000,
): Promise<number> {
  await toggleStatsForNerds(page, true);
  await page.waitForFunction(
    (prev) => {
      const text =
        document.querySelector('[data-testid="stats-frames"]')?.textContent ??
        "";
      const match = /^(\d+)\s+presented/.exec(text.trim());
      return Boolean(match && Number(match[1]) > prev);
    },
    baseline,
    { timeout },
  );
  return readFramesPresented(page);
}

export interface PostSeekOptions {
  label: string;
  action: () => Promise<void>;
  minTargetSec: number;
  maxTargetSec: number;
  paused?: boolean;
  timeout?: number;
  afterTargetSettled?: () => Promise<void>;
  progressTracker?: ProgressRpcTracker;
  maxProgressRpcs?: number;
}

/**
 * Verifies a WebGPU seek/skip action end-to-end:
 * 1. Captures pre-seek framesPresented and non-black video canvas pixels.
 * 2. Executes the seek action and waits for target timestamp + buffering clear.
 * 3. Proves framesPresented strictly advances AFTER seek completion (twice when playing).
 * 4. Proves post-seek video canvas pixels are non-black and visually changed from pre-seek.
 */
export async function assertPostSeekPresentation(
  page: Page,
  opts: PostSeekOptions,
): Promise<{
  framesBefore: number;
  framesAfter: number;
  settledSeconds: number;
  delta: CanvasPixelDelta;
}> {
  const timeout = opts.timeout ?? 20_000;
  const canvasBefore = await sampleVideoCanvasPixels(page);
  assertNonBlackVideoFrame(canvasBefore, `${opts.label} (before)`);
  const framesBefore = await readFramesPresented(page);
  await toggleStatsForNerds(page, false);
  const progressBefore = opts.progressTracker?.count ?? 0;

  await opts.action();

  await expect
    .poll(() => parsePlayerSeconds(page), { timeout })
    .toBeGreaterThanOrEqual(opts.minTargetSec);
  await expect
    .poll(() => parsePlayerSeconds(page), { timeout })
    .toBeLessThanOrEqual(opts.maxTargetSec);
  await expect(page.getByTestId("player-loading")).toHaveCount(0, { timeout });
  if (opts.afterTargetSettled) {
    await opts.afterTargetSettled();
  }

  let framesAfter = await waitForFramesPresentedAbove(
    page,
    framesBefore,
    timeout,
  );
  if (!opts.paused) {
    framesAfter = await waitForFramesPresentedAbove(page, framesAfter, timeout);
  }
  if (opts.progressTracker && opts.maxProgressRpcs !== undefined) {
    const deltaRpcs = opts.progressTracker.count - progressBefore;
    expect(
      deltaRpcs,
      `${opts.label}: progress RPC storm (${deltaRpcs} > ${opts.maxProgressRpcs})`,
    ).toBeLessThanOrEqual(opts.maxProgressRpcs);
  }
  const settledSeconds = await parsePlayerSeconds(page);
  expect(settledSeconds).toBeGreaterThanOrEqual(opts.minTargetSec);
  expect(settledSeconds).toBeLessThanOrEqual(opts.maxTargetSec + 10);

  const canvasAfter = await sampleVideoCanvasPixels(page);
  const delta = assertVisualSeekChange(canvasBefore, canvasAfter, opts.label);
  expect(
    await page.getByTestId("cinema-player").getAttribute("data-engine"),
  ).toBe("webgpu");

  return { framesBefore, framesAfter, settledSeconds, delta };
}

export class ProgressRpcTracker {
  readonly events: ProgressRpcEvent[] = [];
  readonly failedStatuses: number[] = [];
  private readonly onReq: (req: Request) => void;
  private readonly onRes: (res: Response) => void;

  constructor(private readonly page: Page) {
    this.onReq = (req) => {
      if (!req.url().endsWith("/ReportPlaybackProgress")) return;
      let payload: Record<string, unknown> = {};
      try {
        payload = (req.postDataJSON() ?? {}) as Record<string, unknown>;
      } catch {
        payload = {};
      }
      this.events.push({
        atMs: Date.now(),
        positionSeconds: Number(payload.positionSeconds ?? Number.NaN),
        paused: Boolean(payload.paused),
        playbackSessionId: String(payload.playbackSessionId ?? ""),
      });
    };
    this.onRes = (res) => {
      if (!res.url().endsWith("/ReportPlaybackProgress")) return;
      if (res.status() !== 200) {
        this.failedStatuses.push(res.status());
      }
    };
    this.page.on("request", this.onReq);
    this.page.on("response", this.onRes);
  }

  get count(): number {
    return this.events.length;
  }

  since(index: number): ProgressRpcEvent[] {
    return this.events.slice(index);
  }

  maxBurstInWindow(windowMs: number): number {
    let maxBurst = 0;
    let left = 0;
    for (let right = 0; right < this.events.length; right++) {
      while (
        this.events[right]!.atMs - this.events[left]!.atMs >
        windowMs
      ) {
        left += 1;
      }
      maxBurst = Math.max(maxBurst, right - left + 1);
    }
    return maxBurst;
  }

  assertBounded(bounds: {
    minTotal: number;
    maxTotal: number;
    maxBurst2s: number;
  }): void {
    expect(this.failedStatuses).toEqual([]);
    expect(
      this.count,
      `ReportPlaybackProgress count ${this.count} below expected minimum ${bounds.minTotal}`,
    ).toBeGreaterThanOrEqual(bounds.minTotal);
    expect(
      this.count,
      `ReportPlaybackProgress storm detected: ${this.count} > ${bounds.maxTotal}`,
    ).toBeLessThanOrEqual(bounds.maxTotal);
    const burst = this.maxBurstInWindow(2_000);
    expect(
      burst,
      `ReportPlaybackProgress burst storm detected: ${burst} calls in 2s > ${bounds.maxBurst2s}`,
    ).toBeLessThanOrEqual(bounds.maxBurst2s);
    for (const ev of this.events) {
      expect(Number.isFinite(ev.positionSeconds)).toBe(true);
      expect(ev.positionSeconds).toBeGreaterThanOrEqual(0);
    }
  }

  detach(): void {
    this.page.off("request", this.onReq);
    this.page.off("response", this.onRes);
  }
}
