import {
  chapters as seekChapters,
  preview as previewTimeline,
} from "./chapters";
import path from "node:path";
import { expect, firefox, test } from "@playwright/test";
import {
  frames,
  sessions,
  seek,
  styledSubtitles,
  waitForVideo,
  watchErrors,
} from "./playback";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const state = process.env.E2E_STATE_DIR || "/e2e-state";

// Restrict the browser itself. Keep application capability detection and all
// playback requests intact, including the fallback from MKV to MP4.
test("Firefox decodes and seeks an indexed MP4 remux and releases the worker", async ({
  request,
}) => {
  const browser = await firefox.launch({
    firefoxUserPrefs: {
      "media.webm.enabled": false,
      "media.mediasource.webm.enabled": false,
      "media.autoplay.default": 0,
      "dom.securecontext.allowlist": "client-web",
      "security.mixed_content.upgrade_display_content": false,
    },
  });
  try {
    expect(await sessions(request)).toBe(0);
    const ctx = await browser.newContext({
      storageState: path.join(state, "alice-state.json"),
    });
    const page = await ctx.newPage();
    const errors = watchErrors(page);
    await page.goto(origin);
    await expect(page.getByTestId("user-display-name")).toContainText(
      "Alice Operator",
    );
    const opening = page.waitForResponse((res) =>
      res.url().endsWith("/ResolvePlayback"),
    );
    await page.getByText("Frieren: Beyond Journey's End").first().click();
    const response = await opening;
    const { directContainers } = response.request().postDataJSON().client;
    expect(directContainers).toContain("mp4");
    expect(directContainers).not.toContain("webm");
    expect(response.status()).toBe(200);
    const resolved = await response.json();
    const {
      primaryStream: stream,
      trace,
      chapters,
      subtitles,
      fontUrls,
      trickplay,
    } = resolved;
    expect(stream.deliveryMode).toBe("DELIVERY_MODE_LOSSLESS_REMUX");
    expect(trace.selectedMode).toBe(stream.deliveryMode);
    expect(trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(stream.container).toBe("mp4");
    const player = await waitForVideo(page);
    expect(await sessions(request)).toBe(1);
    const url = new URL(stream.streamUrl);
    expect(url.origin === origin && url.pathname.startsWith("/sessions/")).toBe(
      true,
    );
    const range = await ctx.request.get(url.href, {
      headers: { Range: "bytes=0-32767" },
    });
    expect(range.status()).toBe(206);
    const bytes = await range.body();
    expect(bytes.length).toBe(32768);
    expect(bytes.toString("ascii", 4, 8)).toBe("ftyp");
    const index = bytes.indexOf("moov");
    expect(index).toBeGreaterThan(0);
    expect(bytes.indexOf("mdat")).toBeGreaterThan(index);
    expect(bytes.indexOf("moof")).toBe(-1);
    await expect
      .poll(() =>
        player.evaluate((video: HTMLVideoElement) => {
          const { duration, seekable } = video;
          return (
            Math.abs(duration - 16) < 0.15 &&
            seekable.length > 0 &&
            seekable.end(seekable.length - 1) >= 15.85
          );
        }),
      )
      .toBe(true);
    expect(
      chapters.map((c: { startSeconds?: number }) =>
        Math.round(c.startSeconds || 0),
      ),
    ).toEqual([0, 7]);
    const styled = subtitles.find(
      (sub: { format: string }) => sub.format === "ass",
    );
    expect(Boolean(styled?.url && styled.fontUrls.includes(fontUrls[0]))).toBe(
      true,
    );
    const assets = [
      styled.url,
      fontUrls[0],
      trickplay.vttUrl,
      trickplay.spriteUrls[0],
    ];
    for (const asset of assets) {
      const target = new URL(asset);
      expect(
        target.origin === origin && target.pathname.startsWith("/sessions/"),
      ).toBe(true);
    }
    const subtitle = await ctx.request.get(assets[0]);
    expect((await subtitle.text()).includes("A second sunrise")).toBe(true);
    const font = await ctx.request.get(assets[1]);
    expect((await font.body()).readUInt32BE(0)).toBe(0x00010000);
    await expect
      .poll(async () => {
        const result = await ctx.request.get(assets[2]);
        return result.ok() && (await result.text()).includes("#xywh=");
      })
      .toBe(true);
    const preview = await ctx.request.get(assets[3]);
    expect((await preview.body()).readUInt16BE(0)).toBe(0xffd8);
    await frames(player);
    await styledSubtitles(page, player);
    await seekChapters(page, player);
    await previewTimeline(page);
    await seek(player, 9);
    await frames(player);
    const close = page.waitForResponse((res) =>
      res.url().endsWith("/StopPlaybackSession"),
    );
    await page.getByTestId("nav-browse").click();
    const stopped = await close;
    expect(stopped.status()).toBe(200);
    expect((await stopped.json()).released).toBe(true);
    await expect.poll(() => sessions(request)).toBe(0);
    for (const target of [url.href, ...assets]) {
      expect((await ctx.request.get(target)).status()).toBe(404);
    }
    expect(errors).toEqual([]);
    await ctx.close();
  } finally {
    await browser.close();
  }
});
