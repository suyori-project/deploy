import type { APIRequestContext } from "@playwright/test";

type Actor = { request: APIRequestContext; profileId: string };
type Episode = { canonicalMediaId: string; canonicalEpisodeId: string };
type Inputs = {
  chosen: Actor;
  control: Actor;
  media: {
    anime: Episode & { seasonNumber?: number };
    show: Episode;
    movie: { canonicalMediaId: string };
  };
  apiOrigin?: string;
  fixtureOrigin?: string;
};
type Option = { optionId: string; releaseTitle: string; totalScore: number };
type Result = {
  primaryStream: { sessionId: string; streamUrl: string; sizeBytes: string };
  selectedOptionId: string;
  alternativeOptions: Option[];
};
type Stats = {
  active: number;
  opened: number;
  released: number;
  invalid: number;
  routes: Record<string, number>;
  distinct: Record<string, number>;
  gateway: Record<string, Record<string, number>>;
};

// Each score is the independent sum of the selected pack's WEB-DL or REMUX signals.
const packs = {
  anime: { title: "The.Tide.Almanac.", points: [18 + 4, 46], count: 16 },
  show: { title: "Harbor.Signal.(TMDB).", points: [42, 52], count: 16 },
  movie: { title: "Quiet.Orbit.(TMDB).", points: [31, 68], count: 8 },
};
const client = {
  platform: "web",
  playerEngine: "html5",
  directContainers: ["mp4", "mkv"],
  videoCodecs: ["h264", "hevc"],
  audioCodecs: ["aac", "truehd", "eac3"],
  subtitleFormats: ["ass", "webvtt"],
  supportsChapters: true,
  supportsEmbeddedFonts: true,
  hdrProfiles: ["HDR_PROFILE_SDR", "HDR_PROFILE_HDR10"],
  maxHeight: 2160,
};

function check(ok: unknown, failure: string): asserts ok {
  if (!ok) throw new Error("ranking: " + failure);
}

export async function assertReleaseRanking({
  chosen,
  control,
  media,
  apiOrigin = "https://client-web:8443",
  fixtureOrigin = "http://e2e-fixtures:4000",
}: Inputs) {
  check(chosen.profileId !== control.profileId, "expected distinct profiles");
  const service = apiOrigin + "/suyori.api.v1.PlaybackService/";
  const source = fixtureOrigin + "/source";
  async function stats(): Promise<Stats> {
    const response = await chosen.request.get(source + "/stats");
    check(response.ok(), "source gateway validation");
    const report: Stats = await response.json();
    check(report.invalid === 0, "invalid source request");
    return report;
  }

  async function playback(
    actor: Actor,
    domain: keyof typeof packs,
    preferredOptionId?: string,
  ) {
    const { request, profileId } = actor;
    const { canonicalMediaId } = media[domain];
    const canonicalEpisodeId =
      domain === "movie" ? undefined : media[domain].canonicalEpisodeId;
    const r = await request.post(service + "ResolvePlayback", {
      data: {
        profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        client,
        preferredOptionId,
      },
    });
    check(r.ok(), domain + " ResolvePlayback status " + r.status());
    const {
      primaryStream,
      selectedOptionId,
      alternativeOptions: options,
    }: Result = await r.json();
    check(primaryStream?.sessionId, "missing playback session");
    try {
      check(
        selectedOptionId &&
          selectedOptionId === (preferredOptionId ?? options[0]?.optionId),
        domain + " selected option",
      );
      check(
        primaryStream.streamUrl.startsWith("/media/streams/"),
        "unexpected playback origin",
      );
      check(
        !/apikey|magnet:|https?:|[?&]/i.test(JSON.stringify(options)),
        "unsafe option",
      );
      if (domain === "movie" && !preferredOptionId) {
        const stream = await request.get(
          new URL(primaryStream.streamUrl, apiOrigin).href,
          {
            headers: { Range: "bytes=0-31" },
          },
        );
        check(
          stream.status() === 206 &&
            stream.headers()["content-range"] ===
              "bytes 0-31/" + primaryStream.sizeBytes,
          "playback byte range",
        );
        const bytes = await stream.body();
        check(
          bytes.length === 32 && bytes.toString("ascii", 4, 8) === "ftyp",
          "invalid MP4 bytes",
        );
      }
      return options;
    } finally {
      const stopped = await request.post(service + "StopPlaybackSession", {
        data: { profileId, playbackSessionId: primaryStream.sessionId },
      });
      check(
        stopped.ok() && (await stopped.json()).released,
        "session teardown",
      );
    }
  }

  const start = await stats();
  const totals = { anime: 0, show: 0, movie: 0 };
  for (const domain of ["anime", "show", "movie"] as const) {
    const pack = packs[domain];
    // Entry-based Anime may not have a season. In that case Core cannot
    // request a season pack, so expect exactly the eight episode options.
    const count =
      domain === "anime" && media.anime.seasonNumber == null ? 8 : pack.count;
    const baseline = await playback(control, domain);
    const neutral = new Map(baseline.map((row) => [row.optionId, row]));
    const options = await playback(chosen, domain);
    check(
      baseline.length === count &&
        neutral.size === count &&
        options.length === count,
      domain +
        " expected " +
        count +
        " options, saw " +
        baseline.length +
        " and " +
        options.length,
    );
    let previous = Infinity;
    let remux = 0;
    let seasonPacks = 0;
    for (const option of options) {
      const { optionId, releaseTitle, totalScore } = option;
      const other = neutral.get(optionId);
      check(
        optionId && other && other.releaseTitle === releaseTitle,
        domain + " unmatched route",
      );
      neutral.delete(optionId);
      check(releaseTitle.startsWith(pack.title), domain + " unrelated release");
      if (domain !== "movie") {
        const suffix = releaseTitle.slice(pack.title.length);
        if (suffix.startsWith("S01.")) seasonPacks++;
        else
          check(
            suffix.startsWith(domain === "anime" ? "S01E02." : "S01E01."),
            domain + " wrong episode",
          );
      }
      const high = releaseTitle.includes(".REMUX.");
      check(
        high || releaseTitle.includes(".WEB-DL."),
        domain + " unexpected quality",
      );
      if (high) remux++;
      check(totalScore <= previous, domain + " out of order");
      check(
        totalScore - other.totalScore === pack.points[high ? 1 : 0],
        domain + " score delta " + (totalScore - other.totalScore),
      );
      previous = totalScore;
    }
    check(
      !neutral.size && remux === count / 2 && seasonPacks === count - 8,
      domain + " missing options",
    );
    totals[domain] = options.length;
    if (domain === "movie") {
      const before = await stats();
      for (const option of options)
        await playback(chosen, domain, option.optionId);
      const after = await stats();
      check(after.distinct.movie === options.length, "movie route duplication");
      for (const [kind, n] of Object.entries({
        nzb: 4,
        magnet: 2,
        torrent: 2,
      })) {
        check(
          after.routes[kind] - before.routes[kind] === n,
          "incorrect " + kind + " count",
        );
      }
    }
  }
  const end = await stats();
  check(
    end.opened - start.opened === 14 &&
      end.released - start.released === 14 &&
      end.active === start.active,
    "source session cleanup",
  );
  for (const provider of ["prowlarr", "torznab", "newznab"]) {
    const counts = end.gateway[provider];
    const delta = (op: string) =>
      (counts[op] ?? 0) - (start.gateway[provider][op] ?? 0);
    check(
      delta("id") > 0 && delta("matched") > 0 && delta("static") > 0,
      provider + " missing ID lookup, results or delivery",
    );
    // A fully mapped title only needs ID queries. When an adapter must fall
    // back to the canonical title, the gateway adds an unrelated high score.
    if (delta("title") > 0)
      check(delta("rogue") > 0, provider + " missing decoy");
    check(
      counts.static === counts.anonymous,
      provider + " non-anonymous redirect",
    );
  }
  check(
    end.gateway.newznab.get > (start.gateway.newznab.get ?? 0),
    "missing GUID retrieval",
  );
  return totals;
}
