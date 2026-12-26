import { expect, test } from "@playwright/test";
import { chown, stat, writeFile } from "node:fs/promises";
import { openUser, details, rpc, stateDir, titles } from "./ecosystem";

type Track = { format: string; url: string };
type Candidate = { releaseTitle: string; optionId: string };
type Answer = {
  primaryStream: {
    sessionId: string;
    streamUrl: string;
    deliveryMode: string;
    container: string;
    videoCodec: string;
    audioCodec: string;
  };
  selectedOptionId: string;
  trace: { transformWorkerPluginId?: string; selectedMode: string };
  subtitles: Track[];
  fontUrls: string[];
  chapters: { startSeconds?: number }[];
  trickplay?: { vttUrl: string; spriteUrls: string[] };
};

test("Convert E-AC3 once for a browser that can play Main 10 in MP4", async ({
  browser,
}) => {
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const { profileId, request } = actor;
  try {
    const { anime } = await titles(actor);
    const entries = await details(actor, anime);
    const episode = entries.episodes.find(
      (e) =>
        e.episodeRef.episodeNumber === 3 &&
        e.episodeRef.kind === "EPISODE_KIND_REGULAR",
    );
    const canonicalEpisodeId = episode?.episodeRef.canonicalEpisodeId;
    if (!canonicalEpisodeId) throw Error("episode missing");
    const target = { profileId, canonicalMediaId: anime, canonicalEpisodeId };
    // The client can demux some Matroska tracks locally, but needs MP4 for HEVC with AAC.
    const options = {
      ...target,
      client: {
        platform: "web",
        playerEngine: "html5-video",
        directContainers: ["mp4", "webm", "mkv"],
        videoCodecs: ["hevc", "h264", "vp9", "av1"],
        audioCodecs: ["aac", "opus", "flac"],
        maxAudioChannels: 2,
        supportsDirectRedirect: true,
        subtitleFormats: ["ass", "webvtt"],
        maxHeight: 1080,
        maxBitDepth: 10,
        supportsChapters: true,
        supportsEmbeddedFonts: true,
        hdrProfiles: ["HDR_PROFILE_SDR"],
      },
    };
    const method = "PlaybackService/";
    const stats = async () =>
      await (await request.get("http://e2e-fixtures:4101/counts")).json();
    const before = await stats();
    const list = await rpc<{ options?: Candidate[] }>(
      request,
      method + "ListPlaybackOptions",
      options,
    );
    const pick = list.options?.find((o) => o.releaseTitle.includes(".HEVC."));
    if (!pick) throw Error("missing HEVC release");
    expect((await stats()).transforms).toBe(before.transforms);
    const result = await rpc<Answer>(request, method + "ResolvePlayback", {
      ...options,
      preferredOptionId: pick.optionId,
    });
    const stream = result.primaryStream;
    const playbackSessionId = stream.sessionId;
    const assets = [stream.streamUrl];
    try {
      expect(result.selectedOptionId === pick.optionId).toBe(true);
      expect(stream.deliveryMode).toBe("DELIVERY_MODE_AUDIO_TRANSCODE");
      expect(result.trace.selectedMode).toBe(stream.deliveryMode);
      expect(result.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
      expect(stream.container).toBe("mp4");
      expect(stream.videoCodec).toBe("hevc");
      expect(stream.audioCodec).toBe("aac");
      expect((await stats()).transforms).toBe(before.transforms + 1);
      expect(
        result.chapters.map((c) => Math.round(c.startSeconds || 0)),
      ).toEqual([0, 7]);
      const ass = result.subtitles.find((s) => s.format === "ass");
      if (
        !ass ||
        !result.fontUrls.length ||
        !result.trickplay?.vttUrl ||
        !result.trickplay.spriteUrls.length
      )
        throw Error("incomplete assets");
      assets.push(
        ass.url,
        result.fontUrls[0],
        result.trickplay.vttUrl,
        result.trickplay.spriteUrls[0],
      );
      const webOrigin = "https://client-web:8443";
      const resolvedAssets = assets.map((value) => new URL(value, webOrigin).href);
      for (const [idx, value] of resolvedAssets.entries()) {
        const link = new URL(value);
        const expectedPrefix = idx === 0 ? "/media/streams/" : "/media/assets/";
        expect(
          link.origin === webOrigin && link.pathname.startsWith(expectedPrefix),
        ).toBe(true);
      }
      assets.splice(0, assets.length, ...resolvedAssets);
      const prefix = await request.get(assets[0], {
        headers: { Range: "bytes=0-32767" },
      });
      expect(prefix.status()).toBe(206);
      const range = await request.get(assets[0], {
        headers: { Range: "bytes=1024-32767" },
      });
      expect(range.status()).toBe(206);
      const video = await request.get(assets[0]);
      expect(video.status()).toBe(200);
      const whole = await video.body();
      expect(whole.length).toBeGreaterThan(32768);
      expect([`bytes 0-32767/${whole.length}`, "bytes 0-32767/*"]).toContain(
        prefix.headers()["content-range"],
      );
      expect((await prefix.body()).equals(whole.subarray(0, 32768))).toBe(true);
      expect([
        `bytes 1024-32767/${whole.length}`,
        "bytes 1024-32767/*",
      ]).toContain(range.headers()["content-range"]);
      expect(
        (await range.body()).equals(whole.subarray(1024, 32768)),
      ).toBeTruthy();
      const sub = await request.get(assets[1]);
      expect((await sub.text()).includes("A second sunrise")).toBe(true);
      const font = await request.get(assets[2]);
      expect((await font.body()).readUInt32BE(0)).toBe(0x00010000);
      expect(
        (await (await request.get(assets[3])).text()).includes("#xywh="),
      ).toBe(true);
      expect(
        (await (await request.get(assets[4])).body()).readUInt16BE(0),
      ).toBe(0xffd8);
      // The host runs FFmpeg. Return the generated files to the owner of
      // its bind mount when Docker runs the browser container as root.
      const { uid, gid } = await stat(stateDir);
      for (const [name, res] of [
        ["prefix.mp4", prefix],
        ["clip.mp4", video],
        ["clip.ass", sub],
        ["DejaVuSans.ttf", font],
      ] as const) {
        const file = stateDir + "/" + name;
        await writeFile(file, await res.body(), {
          flag: "wx",
          mode: 0o600,
        });
        if (process.getuid?.() === 0) await chown(file, uid, gid);
      }
    } finally {
      await rpc(request, method + "StopPlaybackSession", {
        profileId,
        playbackSessionId,
      });
    }
    for (const url of assets)
      expect([404, 410]).toContain((await request.get(url)).status());
    expect((await stats()).stops).toBe(before.stops + 1);
  } finally {
    await actor.context.close();
  }
});
