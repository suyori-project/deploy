import { expect, type Page, type Locator } from "@playwright/test";

export async function chapters(page: Page, video: Locator) {
  const menu = page.getByTestId("chapter-select");
  const markers = page.getByTestId("chapter-marker");
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("First light");
  await expect(menu).toContainText("The journey");
  await expect(markers).toHaveCount(2);
  const position = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await menu.selectOption("7");
  await expect.poll(position).toBeCloseTo(7, 1);
  await markers.first().click();
  await expect.poll(position).toBeCloseTo(0, 1);
  await markers.last().click();
  await expect.poll(position).toBeCloseTo(7, 1);
}

export async function preview(page: Page) {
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
