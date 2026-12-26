import { expect, type Browser, type BrowserContext } from "@playwright/test";
import { openUser, rpc } from "./ecosystem";
import { frames, seek } from "./playback";

export const source = "http://e2e-fixtures:4000/source";
export const service = "PlaybackService/";
export const client = {
  platform: "web",
  playerEngine: "html5",
  directContainers: ["webm", "mp4", "mkv"],
  videoCodecs: ["h264", "av1"],
  audioCodecs: ["aac", "opus"],
  subtitleFormats: ["ass", "webvtt"],
  supportsChapters: true,
  supportsEmbeddedFonts: true,
  hdrProfiles: ["HDR_PROFILE_SDR", "HDR_PROFILE_HDR10"],
  maxHeight: 2160,
  maxAudioChannels: 8,
  maxBitDepth: 10,
};

type Option = {
  optionId: string;
  releaseTitle: string;
  acquisitionAllowed?: boolean;
  availability: string;
};
export type Listing = {
  options?: Option[];
  trace?: {
    decisions?: {
      step: string;
      candidateId: string;
      outcome: string;
      reason?: string;
    }[];
  };
};
export type Selection = {
  selectedOptionId: string;
  primaryStream?: {
    sessionId: string;
    streamUrl: string;
    deliveryMode: string;
  };
  trickplay?: unknown;
  acquisitionSessionId?: string;
  acquisitionExpiresAt?: string;
  cacheProgress?: {
    state: string;
    retryAfterSeconds: number;
    progressPercent?: number;
  };
  trace?: {
    decisions?: { step: string; candidateId: string; outcome: string }[];
  };
};

export function cachedOnly(
  blocked: Listing,
  archiveId: string,
  cached: Option[],
) {
  expect(
    blocked.options?.some(
      (o) => o.acquisitionAllowed || o.releaseTitle.includes(".Archive."),
    ),
  ).toBe(false);
  expect(
    blocked.trace?.decisions?.some(
      (d) =>
        d.step === "guardrail" &&
        d.outcome === "rejected" &&
        d.candidateId === archiveId &&
        d.reason?.includes("cached_only=true"),
    ),
  ).toBe(true);
  expect(blocked.options?.map((o) => o.optionId).sort()).toEqual(
    cached.map((o) => o.optionId).sort(),
  );
}

type Acquisition = {
  profileId: string;
  canonicalMediaId: string;
  canonicalEpisodeId: string;
  client: typeof client;
  acquireUncached: boolean;
  preferredOptionId: string;
};

export async function checkReservationOwner(
  browser: Browser,
  attempt: Acquisition,
  acquisitionSessionId: string,
  cached: Option[],
) {
  const other = await openUser(browser, "bob", true, {
    suppressBackgroundPrewarm: true,
  });
  const { request, profileId } = other;
  try {
    expect(profileId).not.toBe(attempt.profileId);
    // A member using the same web client has a cached-only ranking profile.
    const { canonicalMediaId, canonicalEpisodeId, client } = attempt;
    const blocked = await rpc<Listing>(
      request,
      service + "ListPlaybackOptions",
      {
        profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        client,
      },
    );
    cachedOnly(blocked, attempt.preferredOptionId, cached);
    const counters = async () => {
      const response = await request.get(source + "/stats");
      expect(response.status()).toBe(200);
      const { gateway, ...state } = await response.json();
      expect(state.invalid).toBe(0);
      // Periodic health and capabilities calls are independent of this user.
      const searches = Object.keys(gateway)
        .sort()
        .map((provider) => {
          const {
            search,
            matched,
            download,
            static: files,
          } = gateway[provider];
          return { provider, search, matched, download, files };
        });
      return { ...state, searches };
    };
    const before = await counters();
    expect(before).toMatchObject({
      active: 0,
      leases: { started: 2, pending: 1, released: 1, polls: 0, completed: 0 },
    });
    const endpoint = "https://client-web:8443/suyori.api.v1." + service;
    async function denied(method: string, data: object) {
      const response = await request.post(endpoint + method, { data });
      expect(response.status()).toBe(403);
      const error = await response.json();
      expect(error.code).toBe("permission_denied");
      expect(
        !error.primaryStream &&
          !error.cacheProgress &&
          !error.acquisitionSessionId &&
          !error.released,
      ).toBe(true);
    }
    const own = { ...attempt, profileId };
    await denied("ResolvePlayback", own);
    await denied("ResolvePlayback", { ...own, acquisitionSessionId });
    await denied("ResolvePlayback", { ...attempt, acquisitionSessionId });
    const stop = { playbackSessionId: acquisitionSessionId };
    await denied("StopPlaybackSession", {
      ...stop,
      profileId: attempt.profileId,
    });
    // Stopping an unknown handle on one's own profile is idempotent.
    const result = await rpc<{ released?: boolean }>(
      request,
      service + "StopPlaybackSession",
      { ...stop, profileId },
    );
    expect(result.released ?? false).toBe(false);
    expect(await counters()).toEqual(before);
  } finally {
    await other.context.close();
  }
}

export async function decode(context: BrowserContext, selection: Selection) {
  expect(selection.primaryStream?.deliveryMode).toBe(
    "DELIVERY_MODE_DIRECT_STREAM",
  );
  expect(selection.trickplay).toBeUndefined();
  const url = selection.primaryStream?.streamUrl;
  if (!url || !url.startsWith("/media/streams/"))
    throw Error(`unexpected replacement URL: ${url}`);
  const page = await context.newPage();
  try {
    await page.goto("https://client-web:8443/");
    await page.setContent("<video muted autoplay></video>");
    const video = page.locator("video");
    await video.evaluate((v: HTMLVideoElement, src) => {
      v.src = src;
    }, url);
    await frames(video);
    expect(await video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBe(
      640,
    );
    await seek(video, 7);
    await frames(video);
  } finally {
    await page.close();
  }
}
