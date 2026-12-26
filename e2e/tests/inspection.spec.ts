import { expect, test } from "@playwright/test";
import { details, openUser, rpc, titles } from "./ecosystem";

type Sheet = {
  columns: number;
  rows: number;
  spriteUrls: string[];
  vttUrl: string;
};

async function previewCues(text: string) {
  const video = document.createElement("video");
  const element = document.createElement("track");
  element.kind = "metadata";
  const url = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
  try {
    await new Promise<void>((resolve, reject) => {
      element.onload = () => resolve();
      element.onerror = () => reject(Error("Invalid preview track"));
      element.src = url;
      video.append(element);
      element.track.mode = "hidden";
    });
    return Array.from(element.track.cues ?? [], (cue) => ({
      start: cue.startTime,
      end: cue.endTime,
      tile: (cue as VTTCue).text,
    }));
  } finally {
    element.remove();
    URL.revokeObjectURL(url);
  }
}

test("Probe two audio tracks and ASS, decode distinct preview tiles, then revoke both assets", async ({
  browser,
  page,
  request,
}) => {
  async function transform(method: string, body: object) {
    const res = await request.post(
      "http://worker-ffmpeg:8081/suyori.plugin.v1.PlaybackTransformPluginService/" +
        method,
      {
        headers: { "Connect-Protocol-Version": "1" },
        data: body,
      },
    );
    expect(res.status(), method).toBe(200);
    return res.json();
  }
  async function metrics() {
    const result = await request.get("http://worker-ffmpeg:8081/metrics");
    expect(result.status()).toBe(200);
    expect(result.headers()["content-type"]).toMatch(/^text\/plain/);
    const body = await result.text();
    expect(
      !body.includes("/sessions/") &&
        !body.includes("http://") &&
        !body.includes("https://"),
    ).toBe(true);
    const value = (series: string) => {
      const found = body
        .split("\n")
        .filter((row) => row.startsWith("suyori_worker_" + series + " "));
      expect(found.length).toBe(1);
      const parsed = Number(found[0].split(/\s+/)[1]);
      expect(Number.isSafeInteger(parsed) && parsed >= 0).toBe(true);
      return parsed;
    };
    const succeeded = (operation: string) =>
      value(`operations_total{operation="${operation}",outcome="success"}`);
    return {
      limit: value('slots{pool="playback"}'),
      active: value('slots_in_use{pool="playback"}'),
      previewSlots: value('slots_in_use{pool="preview"}'),
      inspecting: value('slots_in_use{pool="probe"}'),
      probes: succeeded("probe"),
      previews: succeeded("preview"),
      stops: succeeded("stop"),
    };
  }
  for (const host of ["client-web", "client-peer"]) {
    const check = await request.get("http://" + host + ":8080/metrics");
    expect([200, 403, 404]).toContain(check.status());
    if (check.ok())
      expect(check.headers()["content-type"]).toContain("text/html");
    expect((await check.text()).includes("suyori_worker_")).toBe(false);
  }
  const baseline = await metrics();
  expect(baseline.limit).toBeGreaterThan(0);
  expect(baseline.active).toBe(0);
  expect(baseline.inspecting).toBe(0);
  // Direct upstream origin outside SUYORI_MEDIA_RELAY_ORIGIN must be rejected.
  const untrusted = await request.post(
    "http://worker-ffmpeg:8081/suyori.plugin.v1.PlaybackTransformPluginService/ProbeMedia",
    {
      headers: { "Connect-Protocol-Version": "1" },
      data: {
        sourceStream: {
          streamUrl: "http://e2e-fixtures:4000/source/tracks.mkv",
          supportsByteRange: true,
        },
      },
    },
  );
  expect(untrusted.status()).toBeGreaterThanOrEqual(400);

  // Mint an authorized /media/streams/ URL via Core so worker-ffmpeg fetches exclusively through media-relay.
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  let playbackSessionId = "";
  let relayStreamUrl = "";
  try {
    const { anime } = await titles(actor);
    const media = await details(actor, anime);
    const canonicalEpisodeId = media.episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.episodeNumber === 3,
    )?.episodeRef.canonicalEpisodeId;
    if (!canonicalEpisodeId) throw Error("episode missing");
    const list = await rpc<{
      options: { optionId: string; releaseTitle: string }[];
    }>(actor.request, "PlaybackService/ListPlaybackOptions", {
      profileId: actor.profileId,
      canonicalMediaId: anime,
      canonicalEpisodeId,
      client: {
        platform: "tv",
        playerEngine: "mpv",
        directContainers: ["mkv", "webm", "mp4"],
        videoCodecs: ["av1", "h264"],
        audioCodecs: ["opus", "aac"],
        maxAudioChannels: 8,
        subtitleFormats: ["ass", "webvtt"],
        maxHeight: 2160,
        maxBitDepth: 10,
        supportsChapters: true,
        supportsEmbeddedFonts: true,
        hdrProfiles: ["HDR_PROFILE_SDR"],
      },
    });
    const av1 = list.options.find((o) => o.releaseTitle.includes(".AV1."));
    if (!av1) throw Error("missing AV1 release");
    const resolved = await rpc<{
      primaryStream: { sessionId: string; streamUrl: string };
    }>(actor.request, "PlaybackService/ResolvePlayback", {
      profileId: actor.profileId,
      canonicalMediaId: anime,
      canonicalEpisodeId,
      preferredOptionId: av1.optionId,
      client: {
        platform: "tv",
        playerEngine: "mpv",
        directContainers: ["mkv", "webm", "mp4"],
        videoCodecs: ["av1", "h264"],
        audioCodecs: ["opus", "aac"],
        maxAudioChannels: 8,
        subtitleFormats: ["ass", "webvtt"],
        maxHeight: 2160,
        maxBitDepth: 10,
        supportsChapters: true,
        supportsEmbeddedFonts: true,
        hdrProfiles: ["HDR_PROFILE_SDR"],
      },
    });
    playbackSessionId = resolved.primaryStream.sessionId;
    expect(resolved.primaryStream.streamUrl.startsWith("/media/streams/")).toBe(
      true,
    );
    relayStreamUrl = "http://media-relay:8082" + resolved.primaryStream.streamUrl;

    const baselineAfterResolve = await metrics();
    const sourceStream = {
      streamUrl: relayStreamUrl,
      supportsByteRange: true,
    };
    const tracks = async () => {
      const result = await request.get("http://e2e-fixtures:4000/source/stats");
      expect(result.status()).toBe(200);
      return (await result.json()).ranges;
    };
    const start = await tracks();
    const metadata = await transform("ProbeMedia", { sourceStream });
    expect(metadata.container).toBe("mkv");
    expect(metadata.videoCodec).toBe("av1");
    expect(metadata.durationSeconds).toBeCloseTo(16, 1);
    expect(metadata.audioTracks).toMatchObject([
      { streamIndex: 1, codec: "opus", language: "jpn" },
      { streamIndex: 2, codec: "opus", language: "eng" },
    ]);
    expect(metadata.subtitleTracks).toMatchObject([
      { streamIndex: 3, codec: "ass", language: "eng" },
    ]);
    expect(metadata.embeddedFontCount).toBe(1);
    const end = await tracks();
    const bytesRead = end.bytes - start.bytes;
    expect(end.count - start.count).toBeGreaterThan(0);
    expect(end.count - start.count).toBeLessThanOrEqual(32);
    expect(end.fullReads).toBe(start.fullReads);
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThanOrEqual(
      Math.min(8 << 20, Math.floor((end.size * 15) / 16)),
    );
    expect(JSON.stringify(metadata).includes("http")).toBe(false);
    const lease = await transform("GenerateTrickplay", {
      sourceStream,
      intervalSeconds: 2,
      tileWidth: 128,
      tileHeight: 72,
    });
    const sheet: Sheet = lease.trickplay;
    try {
      const live = await metrics();
      expect(live).toMatchObject({
        active: baselineAfterResolve.active,
        previewSlots: baselineAfterResolve.previewSlots + 1,
        inspecting: 0,
        probes: baselineAfterResolve.probes + 1,
        previews: baselineAfterResolve.previews + 1,
        stops: baselineAfterResolve.stops,
      });
      expect(!!lease.transformSessionId).toBe(true);
      expect(Date.parse(lease.expiresAt)).toBeGreaterThan(Date.now());
      expect(sheet.spriteUrls).toHaveLength(1);
      const vtt = await request.get(sheet.vttUrl);
      expect(vtt.status()).toBe(200);
      expect(vtt.headers()["content-type"]).toMatch(/^text\/vtt/);
      const cues = await page.evaluate(previewCues, await vtt.text());
      const seconds = Math.round(metadata.durationSeconds * 1000) / 1000;
      expect(cues).toHaveLength(Math.ceil(seconds / 2));
      expect(cues.length).toBeLessThanOrEqual(sheet.columns * sheet.rows);
      for (const [i, cue] of cues.entries()) {
        expect(cue.start).toBe(i * 2);
        expect(cue.end).toBeCloseTo(Math.min(i * 2 + 2, seconds), 3);
        const x = (i % sheet.columns) * 128;
        const y = Math.floor(i / sheet.columns) * 72;
        expect(cue.tile === `preview.jpg#xywh=${x},${y},128,72`).toBe(true);
      }
      expect(
        new URL("preview.jpg", sheet.vttUrl).href === sheet.spriteUrls[0],
      ).toBe(true);
      const jpeg = await request.get(sheet.spriteUrls[0]);
      expect(jpeg.status()).toBe(200);
      expect(jpeg.headers()["content-type"]).toBe("image/jpeg");
      expect(jpeg.headers()["cache-control"]).toContain("no-store");
      const bytes = await jpeg.body();
      expect(bytes.length).toBeGreaterThan(1024);
      const pixels = await page.evaluate(async (data) => {
        const image = new Image();
        image.src = "data:image/jpeg;base64," + data;
        await image.decode();
        const c = document.createElement("canvas");
        c.width = 256;
        c.height = 72;
        const ctx = c.getContext("2d")!;
        ctx.drawImage(image, 0, 0);
        const first = ctx.getImageData(0, 0, 128, 72).data;
        const next = ctx.getImageData(128, 0, 128, 72).data;
        const changed = first.reduce(
          (n, v, i) => n + Number(Math.abs(v - next[i]) > 15),
          0,
        );
        return [image.width, image.height, changed];
      }, bytes.toString("base64"));
      expect(pixels[0]).toBe(128 * sheet.columns);
      expect(pixels[1]).toBe(72 * sheet.rows);
      expect(pixels[2]).toBeGreaterThan(100);
    } finally {
      await transform("StopTransformSession", {
        transformSessionId: lease.transformSessionId,
      });
    }
    expect(await metrics()).toMatchObject({
      active: baselineAfterResolve.active,
      previewSlots: baselineAfterResolve.previewSlots,
      inspecting: 0,
      stops: baselineAfterResolve.stops + 1,
    });
    for (const url of [sheet.vttUrl, ...sheet.spriteUrls]) {
      expect((await request.get(url)).status()).toBe(404);
    }
  } finally {
    if (playbackSessionId) {
      await rpc(actor.request, "PlaybackService/StopPlaybackSession", {
        profileId: actor.profileId,
        playbackSessionId,
      });
    }
    await actor.context.close();
  }
});
