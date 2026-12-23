import fs from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

export interface ViewportSpec {
  name: "mobile" | "desktop" | "ultrawide";
  width: number;
  height: number;
}

export const VIEWPORTS: readonly ViewportSpec[] = [
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
  { name: "ultrawide", width: 2560, height: 1080 },
];

export const VISUAL_DIR = process.env.E2E_VISUAL_DIR || "/e2e-artifacts";

const ALWAYS_BANNED = [
  /\bPKCE\b/i,
  /Server Public API URL/i,
  /Search canonical library/i,
  /\bCanonicalMedia\b/,
  /\bConnectRPC\b/i,
];

const DEFAULT_VIEW_BANNED = [
  /\bFallbackTrace\b/i,
  /\b(?:MEDIA_DOMAIN|WATCH_STATUS|DELIVERY_MODE|STREAM_SELECTION_MODE|HDR_PROFILE|AVAILABILITY_STATE|EPISODE_KIND|RELATION_TYPE)_[A-Z_]+\b/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
];

export interface SurfaceAuditOptions {
  allowDiagnostics?: boolean;
}

export async function assertSurfaceQuality(
  page: Page,
  label: string,
  options: SurfaceAuditOptions = {},
) {
  // 1. Wait for visible images to decode and assert naturalWidth > 0 on every rendered image.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll("img")).filter(
            (img) => {
              const style = getComputedStyle(img);
              if (style.display === "none" || style.visibility === "hidden") {
                return false;
              }
              const rect = img.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            },
          );
          return imgs
            .filter((img) => !img.complete || img.naturalWidth === 0)
            .map((img) => img.currentSrc || img.getAttribute("src") || "(empty)");
        }),
      { message: `Broken or unloaded images on ${label}`, timeout: 15_000 },
    )
    .toEqual([]);

  // 2. Assert zero horizontal viewport overflow.
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    overflow.scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
  ).toBeLessThanOrEqual(overflow.clientWidth);

  // 3. Assert zero banned internal jargon, raw enums, or leaked UUIDs.
  const bodyText = await page.locator("body").innerText();
  const patterns = options.allowDiagnostics
    ? ALWAYS_BANNED
    : [...ALWAYS_BANNED, ...DEFAULT_VIEW_BANNED];
  for (const pattern of patterns) {
    const match = bodyText.match(pattern);
    expect(
      match,
      `Banned internal copy (${pattern}) leaked on ${label}: ${match?.[0] ?? ""}`,
    ).toBeNull();
  }
}

export async function captureSurface(
  page: Page,
  viewportName: ViewportSpec["name"],
  surfaceName: string,
  options: SurfaceAuditOptions = {},
) {
  const label = `${viewportName}/${surfaceName}`;
  await assertSurfaceQuality(page, label, options);
  const dir = path.join(VISUAL_DIR, viewportName);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${surfaceName}.png`);
  await page.screenshot({ path: filePath, fullPage: false });
  try {
    fs.chmodSync(filePath, 0o644);
  } catch {
    // Ignore permission adjustments on filesystems that disallow chmod.
  }
  expect(fs.statSync(filePath).size, `Empty screenshot ${label}`).toBeGreaterThan(
    1024,
  );
  return filePath;
}

export async function navigateApp(
  page: Page,
  dest: "home" | "discover" | "calendar" | "library",
) {
  const viewport = page.viewportSize();
  const isMobile = Boolean(viewport && viewport.width < 768);
  if (isMobile) {
    const labels = {
      home: "Home",
      discover: "Discover",
      calendar: "Calendar",
      library: "Library",
    } as const;
    await page
      .getByRole("navigation", { name: "Mobile navigation" })
      .getByRole("button", { name: labels[dest], exact: true })
      .click();
    return;
  }
  const testIds = {
    home: "nav-browse",
    discover: "nav-discover",
    calendar: "nav-calendar",
    library: "nav-library",
  } as const;
  await page.getByTestId(testIds[dest]).click();
}
