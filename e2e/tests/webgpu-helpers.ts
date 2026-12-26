import path from "node:path";
import {
  chromium,
  expect,
  type APIRequestContext,
  type Browser,
  type Page,
} from "@playwright/test";
import { assertSignedIn, exitPlayer, openTitleDetails, revealHud } from "./ui";

export async function launchWebGpuBrowser(): Promise<Browser> {
  return chromium.launch({
    channel: "chromium",
    headless: true,
    ignoreDefaultArgs: ["--disable-gpu"],
    args: [
      "--headless=new",
      "--disable-dev-shm-usage",
      "--unsafely-treat-insecure-origin-as-secure=http://client-web:8080,http://client-peer:8080",
      "--enable-unsafe-webgpu",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
      "--ignore-gpu-blocklist",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
}

export async function workerFontsDroppedTotal(
  request: APIRequestContext,
): Promise<number> {
  const res = await request.get("http://worker-ffmpeg:8081/metrics");
  expect(res.status()).toBe(200);
  const text = await res.text();
  for (const line of text.split("\n")) {
    if (line.startsWith('suyori_worker_fonts_dropped_total{reason="budget"}')) {
      const value = Number(line.trim().split(/\s+/).at(-1));
      if (Number.isFinite(value)) return value;
    }
  }
  return 0;
}

export async function workerCounts(request: APIRequestContext) {
  const res = await request.get("http://e2e-fixtures:4101/counts");
  expect(res.status()).toBe(200);
  return (await res.json()) as {
    probes: number;
    transforms: number;
    inspections: number;
    previews: number;
    stops: number;
  };
}

export async function relayBytesRelayed(request: APIRequestContext) {
  const res = await request.get("http://media-relay:8082/metrics");
  expect(res.status()).toBe(200);
  const text = await res.text();
  let total = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("suyori_media_relay_bytes_relayed")) {
      const value = Number(line.trim().split(/\s+/).at(-1));
      if (Number.isFinite(value)) total += value;
    }
  }
  return total;
}

export async function waitForWebGpuReady(page: Page, timeout = 30_000) {
  const playerEl = page.getByTestId("cinema-player");
  await expect(playerEl).toBeVisible();
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="cinema-player"]');
      return (
        el?.getAttribute("data-engine") === "webgpu" &&
        Boolean(el?.getAttribute("data-webgpu-route"))
      );
    },
    null,
    { timeout },
  );
  return playerEl;
}

export async function parsePlayerSeconds(page: Page): Promise<number> {
  const text = (await page.getByTestId("player-time").textContent()) ?? "";
  const match = /(\d+):(\d{2})(?::(\d{2}))?/.exec(text);
  if (!match) return Number.NaN;
  if (match[3] !== undefined) {
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export async function seekTimelineToFraction(page: Page, fraction: number) {
  await revealHud(page);
  const timeline = page.getByRole("slider", { name: /Seek/i });
  await expect(timeline).toBeVisible();
  const box = await timeline.boundingBox();
  expect(box).toBeTruthy();
  await page.mouse.click(
    box!.x + box!.width * fraction,
    box!.y + box!.height / 2,
  );
}

export async function setPaused(page: Page, wantPaused: boolean) {
  await revealHud(page);
  const toggle = page.getByTestId("player-play-toggle");
  const loading = page.getByTestId("player-loading");
  const targetLabel = wantPaused ? "Play" : "Pause";
  // Wait for any transient post-seek buffering ("waiting") state to settle before toggling
  // so togglePlay() never misinterprets a buffering stream as paused.
  await expect(loading).toHaveCount(0, { timeout: 20_000 });
  await revealHud(page);
  if ((await toggle.getAttribute("aria-label")) !== targetLabel) {
    await toggle.click();
    await expect(loading).toHaveCount(0, { timeout: 20_000 });
    await revealHud(page);
    if ((await toggle.getAttribute("aria-label")) !== targetLabel) {
      await toggle.click();
    }
  }
  await expect(toggle).toHaveAttribute("aria-label", targetLabel, {
    timeout: 20_000,
  });
}

async function openWatchTogether(page: Page) {
  await revealHud(page);
  const popover = page.getByTestId("watch-together-popover");
  if (!(await popover.isVisible())) {
    await page.getByTestId("player-wt-button").click();
    await expect(popover).toBeVisible();
  }
  return popover;
}

async function closeWatchTogether(page: Page) {
  const popover = page.getByTestId("watch-together-popover");
  if (await popover.isVisible()) {
    await popover.getByRole("button", { name: "Close Watch Together" }).click();
    await expect(popover).toHaveCount(0);
  }
}

export async function verifyWebGpuWatchTogether(
  browser: Browser,
  host: Page,
  stateDir: string,
) {
  const peerUrl = process.env.E2E_PEER_URL || "http://client-peer:8080";
  const guestCtx = await browser.newContext({
    viewport: { width: 960, height: 540 },
    storageState: path.join(stateDir, "bob-state.json"),
  });
  const guest = await guestCtx.newPage();
  const guestPageErrors: string[] = [];
  guest.on("pageerror", () => guestPageErrors.push("uncaught exception"));

  try {
    // Pause host before opening the second browser context so background tab throttling
    // cannot starve host's SwiftShader WebGPU render loop while guest boots and joins.
    await host.bringToFront();
    await setPaused(host, true);

    await guest.goto(peerUrl, { waitUntil: "networkidle" });
    await assertSignedIn(guest, "Bob Member");
    const guestCard = guest
      .getByTestId("media-card")
      .filter({ hasText: "Frieren: Beyond Journey's End" })
      .first();
    await openTitleDetails(guest, guestCard);
    await guest.getByTestId("detail-play-button").click();
    await waitForWebGpuReady(guest);

    const received = [0, 0];
    for (const [index, p] of [host, guest].entries()) {
      p.on("websocket", (ws) => {
        if (!new URL(ws.url()).pathname.startsWith("/ws/watch-together/")) return;
        ws.on("framereceived", () => {
          received[index] += 1;
        });
      });
    }

    await host.bringToFront();
    const hostPopover = await openWatchTogether(host);
    await hostPopover.getByTestId("room-create").click();
    await expect(hostPopover.getByTestId("room-status")).toContainText("Live");
    const roomId = (
      await hostPopover.getByTestId("room-id").textContent()
    )?.trim();
    expect(roomId).toBeTruthy();

    await guest.bringToFront();
    const guestPopover = await openWatchTogether(guest);
    await guestPopover.getByTestId("room-input").fill(roomId!);
    await guestPopover.getByTestId("room-join").click();
    await expect(guestPopover.getByTestId("room-status")).toContainText("Live");
    await closeWatchTogether(guest);

    await host.bringToFront();
    await expect(host.getByTestId("hud-room-pill")).toContainText(/2 watching/);
    await closeWatchTogether(host);

    // Host seeks to ~30s (25% of 120s) while paused; guest syncs both position and paused state in WebGPU mode.
    await seekTimelineToFraction(host, 0.25);
    await expect
      .poll(() => parsePlayerSeconds(host), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(22);
    const hostPausedAt = await parsePlayerSeconds(host);

    await guest.bringToFront();
    await expect(guest.getByTestId("player-play-toggle")).toHaveAttribute(
      "aria-label",
      "Play",
      { timeout: 15_000 },
    );
    await expect
      .poll(
        async () => {
          await revealHud(guest);
          const guestPos = await parsePlayerSeconds(guest);
          return Math.abs(guestPos - hostPausedAt);
        },
        { timeout: 15_000 },
      )
      .toBeLessThanOrEqual(4);

    // Confirm guest has settled in paused state before host resumes.
    await guest.waitForTimeout(400);
    await expect(guest.getByTestId("player-play-toggle")).toHaveAttribute(
      "aria-label",
      "Play",
      { timeout: 10_000 },
    );

    // Host resumes; guest resumes and advances in sync with host in WebGPU mode.
    await host.bringToFront();
    await setPaused(host, false);
    await guest.bringToFront();
    await expect
      .poll(
        async () => {
          await revealHud(guest);
          return parsePlayerSeconds(guest);
        },
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(hostPausedAt + 2);
    expect(await guest.getByTestId("cinema-player").getAttribute("data-engine")).toBe(
      "webgpu",
    );
    expect(received[0]).toBeGreaterThanOrEqual(2);
    expect(received[1]).toBeGreaterThanOrEqual(2);
    expect(guestPageErrors).toEqual([]);

    const guestLeave = await openWatchTogether(guest);
    await guestLeave.getByTestId("room-leave").click();
    await expect(guestLeave.getByTestId("room-create")).toBeVisible();
    await closeWatchTogether(guest);

    await host.bringToFront();
    await setPaused(host, true);
    const hostLeave = await openWatchTogether(host);
    await hostLeave.getByTestId("room-leave").click();
    await expect(hostLeave.getByTestId("room-create")).toBeVisible();
    await closeWatchTogether(host);

    await guest.bringToFront();
    await exitPlayer(guest);
    await host.bringToFront();
  } finally {
    await guestCtx.close();
  }
}
