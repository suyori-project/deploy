import { expect, test } from "@playwright/test";
import { openUser, details, rpc, titles } from "./ecosystem";

type Option = {
  optionId: string;
  releaseTitle: string;
  videoCodec?: string;
  audioCodec?: string;
  audioLanguages?: string[];
  subtitleLanguages?: string[];
};
type Playback = {
  selectedOptionId: string;
  primaryStream: {
    sessionId: string;
    streamUrl: string;
    videoCodec: string;
    audioCodec: string;
  };
  trickplay?: { vttUrl: string; spriteUrls: string[] };
  alternativeOptions: Option[];
};

test("Core probes a selected file once and revokes each direct playback preview separately", async ({
  browser,
}) => {
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  try {
    const { anime } = await titles(actor);
    const { request, profileId } = actor;
    const media = await details(actor, anime);
    const canonicalEpisodeId = media.episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.episodeNumber === 3,
    )?.episodeRef.canonicalEpisodeId;
    if (!canonicalEpisodeId) throw Error("episode missing");
    const input = {
      profileId,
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
    };
    const stats = async () =>
      await (await request.get("http://e2e-fixtures:4101/counts")).json();
    const before = await stats();
    const checkStats = async (inspections: number, previews: number) => {
      expect(await stats()).toMatchObject({
        inspectionRequests: before.inspectionRequests + inspections,
        inspections: before.inspections + inspections,
        previewRequests: before.previewRequests + previews,
        previews: before.previews + previews,
        transforms: before.transforms,
      });
    };
    const list = async () =>
      rpc<{ options: Option[] }>(
        request,
        "PlaybackService/ListPlaybackOptions",
        input,
      );
    const pick = (options: Option[]) => {
      const option = options.find((o) => o.releaseTitle.includes(".AV1."));
      if (!option) throw Error("missing release");
      return option;
    };
    const selected = pick((await list()).options);
    await checkStats(0, 0);
    const active = new Map<string, string[]>();
    const release = async (id: string) => {
      const { released } = await rpc<{ released: boolean }>(
        request,
        "PlaybackService/StopPlaybackSession",
        { profileId, playbackSessionId: id },
      );
      expect(released).toBe(true);
      const assets = active.get(id);
      if (!assets?.length) throw Error("session had no preview");
      active.delete(id);
      for (const url of assets)
        expect([404, 410]).toContain((await request.get(url)).status());
    };
    try {
      for (const i of [1, 2]) {
        const result = await rpc<Playback>(
          request,
          "PlaybackService/ResolvePlayback",
          { ...input, preferredOptionId: selected.optionId },
        );
        const { trickplay, primaryStream } = result;
        const id = primaryStream.sessionId;
        expect(Boolean(id) && !active.has(id)).toBe(true);
        active.set(id, []);
        await checkStats(1, i);
        expect(primaryStream.streamUrl.startsWith("/media/streams/")).toBe(true);
        expect(primaryStream.videoCodec).toBe("av1");
        expect(primaryStream.audioCodec).toBe("opus");
        expect(result.selectedOptionId === selected.optionId).toBe(true);
        const enriched = pick(result.alternativeOptions);
        expect(enriched.audioLanguages?.slice().sort()).toEqual(["eng", "jpn"]);
        expect(enriched.subtitleLanguages).toEqual(["eng"]);
        if (!trickplay?.vttUrl || !trickplay.spriteUrls.length)
          throw Error("direct preview missing");
        const webOrigin = "https://client-web:8443";
        const assets = [trickplay.vttUrl, ...trickplay.spriteUrls].map(
          (u) => new URL(u, webOrigin).href,
        );
        expect(
          assets.every((u) => new URL(u).pathname.startsWith("/media/assets/")),
        ).toBe(true);
        expect(
          assets.some((url) => [...active.values()].flat().includes(url)),
        ).toBe(false);
        active.set(id, assets);
        const vtt = await request.get(assets[0]);
        const sprite = await request.get(assets[1]);
        expect((await vtt.text()).startsWith("WEBVTT")).toBe(true);
        expect(sprite.headers()["content-type"]).toBe("image/jpeg");
        expect((await sprite.body()).length).toBeGreaterThan(512);
        const later = pick((await list()).options);
        expect(later.audioLanguages?.slice().sort()).toEqual(["eng", "jpn"]);
        expect(later.subtitleLanguages).toEqual(["eng"]);
        await checkStats(1, i);
      }
      const [first, second] = active.keys();
      expect(active.size).toBe(2);
      await release(first);
      for (const url of active.get(second) ?? [])
        expect((await request.get(url)).status()).toBe(200);
      await release(second);
      expect((await stats()).stops).toBe(before.stops + 2);
    } finally {
      for (const id of active.keys())
        await rpc(request, "PlaybackService/StopPlaybackSession", {
          profileId,
          playbackSessionId: id,
        });
    }
  } finally {
    await actor.context.close();
  }
});
