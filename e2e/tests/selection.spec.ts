import { expect, test } from "@playwright/test";
import { openUser, titles, rpc, type Episode } from "./ecosystem";

type Id = { provider: string; value: string; domain: string };
type Track = { language: string; trackId: string; sourcePluginId: string };
type EpisodeIds = Episode & { episodeRef: { externalIds?: Id[] } };

test("Search by episode identifiers then by the selected basename and fetch the matching caption", async ({
  browser,
}) => {
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const { profileId, context, request } = actor;
  const service = "PlaybackService/";
  const observations = async () =>
    await (
      await request.get("http://e2e-fixtures:4000/subtitle-observations")
    ).json();
  try {
    const { show } = await titles(actor);
    const { episodes } = await rpc<{ episodes: EpisodeIds[] }>(
      request,
      "MediaService/GetMedia",
      { profileId, canonicalMediaId: show },
    );
    const ref = episodes.find(
      (e) =>
        e.episodeRef.seasonNumber === 1 && e.episodeRef.episodeNumber === 1,
    )?.episodeRef;
    if (!ref) throw Error("missing episode");
    const ids = ref.externalIds ?? [];
    expect(ids.every((id) => id.domain === "MEDIA_DOMAIN_SHOW")).toBe(true);
    for (const [provider, value] of [
      ["tmdb", "63056"],
      ["tvdb", "3254641"],
    ]) {
      expect(
        ids.some((id) => id.provider === provider && id.value === value),
      ).toBe(true);
    }
    await rpc(request, "ProfileService/UpdateProfile", {
      profileId,
      playbackPreferences: { preferredSubtitleLanguages: ["fr"] },
    });
    const input = {
      profileId,
      canonicalMediaId: show,
      canonicalEpisodeId: ref.canonicalEpisodeId,
      client: {
        platform: "web",
        playerEngine: "html5",
        directContainers: ["webm"],
        videoCodecs: ["av1"],
        audioCodecs: ["opus"],
        maxHeight: 2160,
        maxBitDepth: 10,
        maxAudioChannels: 8,
        hdrProfiles: ["HDR_PROFILE_SDR"],
        subtitleFormats: ["srt", "webvtt"],
      },
    };
    const before = await observations();
    const playback = await rpc<{
      primaryStream: { sessionId: string };
      subtitles?: Track[];
    }>(request, service + "ResolvePlayback", input);
    try {
      const after = await observations();
      expect(after.unsafe).toBe(0);
      expect(after.byEpisode).toBeGreaterThan(before.byEpisode);
      expect(after.byParent).toBeGreaterThan(before.byParent);
      expect(after.byFile).toBeGreaterThan(before.byFile);
      const track = playback.subtitles?.find(
        (t) =>
          t.language === "fr" && t.sourcePluginId === "subtitles_opensubtitles",
      );
      if (!track?.trackId) throw Error("no matching caption");
      const caption = await rpc<{ payload: string }>(
        request,
        service + "FetchSubtitle",
        {
          profileId,
          trackId: track.trackId,
          sourcePluginId: track.sourcePluginId,
        },
      );
      expect(
        Buffer.from(caption.payload, "base64")
          .toString()
          .includes("Un autre voyage"),
      ).toBe(true);
    } finally {
      await rpc(request, service + "StopPlaybackSession", {
        profileId,
        playbackSessionId: playback.primaryStream.sessionId,
      });
    }
  } finally {
    await context.close();
  }
});
