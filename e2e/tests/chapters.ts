import { expect, type Locator, type Page } from "@playwright/test";
import { revealHud } from "./ui";

export async function chapters(page: Page, video: Locator) {
  await revealHud(page);
  const markers = page.getByTestId("chapter-marker");
  await expect(markers).toHaveCount(2);
  await expect(markers.first()).toHaveAttribute("title", "First light");
  await expect(markers.last()).toHaveAttribute("title", "The journey");
  const position = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await markers.last().click();
  await expect.poll(position).toBeCloseTo(7, 1);
  await markers.first().click();
  await expect.poll(position).toBeCloseTo(0, 1);
  await markers.last().click();
  await expect.poll(position).toBeCloseTo(7, 1);
}

export async function preview(page: Page) {
  await revealHud(page);
  const timeline = page.getByTestId("player-timeline");
  const canvas = page.getByTestId("trickplay-preview");
  await timeline.scrollIntoViewIfNeeded();
  const bounds = await timeline.boundingBox();
  if (!bounds) throw new Error("Missing timeline");
  await timeline.hover({
    position: { x: bounds.width * 0.6, y: bounds.height / 2 },
  });
  await expect(canvas).toBeVisible();
  await expect
    .poll(() =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const pixels = el
          .getContext("2d")!
          .getImageData(0, 0, el.width, el.height).data;
        let colored = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] > 150 && Math.abs(pixels[i] - pixels[i + 2]) > 65)
            colored++;
        }
        return colored;
      }),
    )
    .toBeGreaterThan(100);
  await page.mouse.move(0, 0);
  await expect(canvas).toBeHidden();
}
