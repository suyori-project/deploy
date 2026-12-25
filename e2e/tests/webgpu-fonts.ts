import path from "node:path";
import { expect, type APIRequestContext, type Browser } from "@playwright/test";
import { sessions } from "./playback";
import { workerFontsDroppedTotal } from "./webgpu-helpers";

const HTML5_CLIENT_CAPS = {
  supportsWebgpu: false,
  playerEngine: "html5-video",
  directContainers: ["mp4"],
  videoCodecs: ["h264"],
  audioCodecs: ["aac"],
  subtitleFormats: ["ass", "webvtt"],
  supportsEmbeddedFonts: true,
  supportsChapters: true,
  maxHeight: 1080,
  maxAudioChannels: 2,
};

const SENSITIVE_LEAK_RE =
  /https?:\/\/|media-relay|plugin-runner|\/plugins\/|\/media\/streams\/|worker-ffmpeg|sig=|token=|authorization|bearer/i;

async function createActorContext(
  browser: Browser,
  origin: string,
  stateFile: string,
) {
  const browserCtx = await browser.newContext({ storageState: stateFile });
  const rpc = async (pathSuffix: string, body: Record<string, unknown>) =>
    browserCtx.request.post(`${origin}${pathSuffix}`, { data: body });

  const profilesResp = await rpc(
    "/suyori.api.v1.ProfileService/ListProfiles",
    {},
  );
  expect(profilesResp.status()).toBe(200);
  const profileId = String((await profilesResp.json()).profiles[0].profileId);
  return { browserCtx, rpc, profileId };
}

async function fetchFrierenEpisode2(
  rpc: (
    pathSuffix: string,
    body: Record<string, unknown>,
  ) => Promise<import("@playwright/test").APIResponse>,
  profileId: string,
) {
  const libResp = await rpc(
    "/suyori.api.v1.LibraryService/ListLibraryEntries",
    { profileId, includeMedia: true, page: { pageSize: 50 } },
  );
  expect(libResp.status()).toBe(200);
  const libBody = (await libResp.json()) as {
    media?: Array<{
      ref?: { canonicalId?: string };
      metadata?: { titles?: Array<{ value?: string }> };
    }>;
  };
  const frieren = (libBody.media ?? []).find((m) =>
    (m.metadata?.titles ?? []).some((t) =>
      String(t.value ?? "").includes("Frieren"),
    ),
  );
  expect(frieren?.ref?.canonicalId).toBeTruthy();
  const canonicalMediaId = String(frieren!.ref!.canonicalId);

  const mediaResp = await rpc("/suyori.api.v1.MediaService/GetMedia", {
    profileId,
    canonicalMediaId,
  });
  expect(mediaResp.status()).toBe(200);
  const episodes = ((await mediaResp.json()).episodes ?? []) as Array<{
    episodeRef?: { canonicalEpisodeId?: string; episodeNumber?: number };
  }>;
  const ep2 = episodes.find(
    (ep) => Number(ep.episodeRef?.episodeNumber) === 2,
  );
  expect(ep2?.episodeRef?.canonicalEpisodeId).toBeTruthy();

  return {
    canonicalMediaId,
    canonicalEpisodeId: String(ep2!.episodeRef!.canonicalEpisodeId),
  };
}

/**
 * Verifies worker-ffmpeg over-budget embedded font handling (SUYORI_WORKER_MAX_FONTS=1)
 * and structured worker rejection propagation into Core FallbackTrace:
 * 1. Strict policy (Alice, preserve_ass_subtitles=true): 2-font 1080p rejected with
 *    resource_exhausted, recorded sanitized in FallbackTrace, and fails over to 1-font 720p.
 * 2. Strict policy with 1-font excluded: returns sanitized rejection and persists structured
 *    FallbackTrace queryable via OpsService/ListPlaybackTraces.
 * 3. Graceful policy (Bob, preserve_ass_subtitles=false): 2-font 1080p succeeds with 1 font
 *    retained within budget and increments suyori_worker_fonts_dropped_total{reason="budget"}.
 */
export async function verifyWorkerFontBudgetAndFallbackTrace(
  browser: Browser,
  request: APIRequestContext,
  origin: string,
  opsUrl: string,
  stateDir: string,
): Promise<void> {
  const peerOrigin = process.env.E2E_PEER_URL || "http://client-peer:8080";
  const alice = await createActorContext(
    browser,
    origin,
    path.join(stateDir, "alice-state.json"),
  );
  const bob = await createActorContext(
    browser,
    peerOrigin,
    path.join(stateDir, "bob-state.json"),
  );

  try {
    const { canonicalMediaId, canonicalEpisodeId } = await fetchFrierenEpisode2(
      alice.rpc,
      alice.profileId,
    );
    const listResp = await alice.rpc(
      "/suyori.api.v1.PlaybackService/ListPlaybackOptions",
      {
        profileId: alice.profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        client: HTML5_CLIENT_CAPS,
      },
    );
    expect(listResp.status()).toBe(200);
    const options = ((await listResp.json()).options ?? []) as Array<{
      optionId: string;
      releaseTitle?: string;
    }>;
    expect(options.length).toBeGreaterThanOrEqual(2);
    const twoFontOpt = options.find((o) =>
      String(o.releaseTitle ?? "").includes("2fonts"),
    );
    const oneFontOpt = options.find((o) =>
      String(o.releaseTitle ?? "").includes("1font"),
    );
    expect(twoFontOpt?.optionId).toBeTruthy();
    expect(oneFontOpt?.optionId).toBeTruthy();

    // 1. Strict mode failover: 2-font rejected -> structured worker rejection in FallbackTrace -> 1-font succeeds.
    const strictFailoverResp = await alice.rpc(
      "/suyori.api.v1.PlaybackService/ResolvePlayback",
      {
        profileId: alice.profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        client: HTML5_CLIENT_CAPS,
      },
    );
    expect(strictFailoverResp.status()).toBe(200);
    const failoverBody = await strictFailoverResp.json();
    expect(failoverBody.selectedOptionId).toBe(oneFontOpt!.optionId);
    expect(failoverBody.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    const decisions = (failoverBody.trace.decisions ?? []) as Array<{
      step?: string;
      candidateId?: string;
      outcome?: string;
      reason?: string;
    }>;
    const workerRejection = decisions.find(
      (d) =>
        d.step === "transform_worker" &&
        d.candidateId === "worker_ffmpeg" &&
        d.outcome === "rejected" &&
        /transform start rejected \(resource_exhausted\)/i.test(
          d.reason ?? "",
        ) &&
        /font budget exceeded/i.test(d.reason ?? ""),
    );
    expect(
      workerRejection,
      `Expected structured font-budget worker rejection in FallbackTrace, got: ${JSON.stringify(decisions)}`,
    ).toBeTruthy();
    expect(SENSITIVE_LEAK_RE.test(JSON.stringify(decisions))).toBe(false);

    const stopAlice = await alice.rpc(
      "/suyori.api.v1.PlaybackService/StopPlaybackSession",
      {
        profileId: alice.profileId,
        playbackSessionId: failoverBody.primaryStream.sessionId,
      },
    );
    expect(stopAlice.status()).toBe(200);

    // 2. Strict mode with 1-font excluded: fails closed and persists sanitized rejection in Ops FallbackTrace.
    const strictRejectResp = await alice.rpc(
      "/suyori.api.v1.PlaybackService/ResolvePlayback",
      {
        profileId: alice.profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        preferredOptionId: twoFontOpt!.optionId,
        excludeOptionIds: [oneFontOpt!.optionId],
        client: HTML5_CLIENT_CAPS,
      },
    );
    expect(strictRejectResp.status()).toBe(400);
    const rejectText = await strictRejectResp.text();
    expect(rejectText).toMatch(/failed_precondition|no compatible delivery path/i);
    expect(SENSITIVE_LEAK_RE.test(rejectText)).toBe(false);

    const opsTracesResp = await request.post(
      `${opsUrl}/suyori.ops.v1.OpsService/ListPlaybackTraces`,
      {
        headers: { "Connect-Protocol-Version": "1" },
        data: { page: { pageSize: 20 } },
      },
    );
    expect(opsTracesResp.status()).toBe(200);
    const opsTraces = ((await opsTracesResp.json()).traces ?? []) as Array<{
      selectedMode?: string;
      decisions?: Array<{
        step?: string;
        candidateId?: string;
        outcome?: string;
        reason?: string;
      }>;
    }>;
    const persistedRejection = opsTraces.find(
      (t) =>
        (!t.selectedMode || t.selectedMode === "DELIVERY_MODE_UNSPECIFIED") &&
        (t.decisions ?? []).some(
          (d) => d.step === "resolution" && d.outcome === "rejected",
        ) &&
        (t.decisions ?? []).some(
          (d) =>
            d.step === "transform_worker" &&
            d.candidateId === "worker_ffmpeg" &&
            d.outcome === "rejected" &&
            /transform start rejected \(resource_exhausted\)/i.test(
              d.reason ?? "",
            ) &&
            /font budget exceeded/i.test(d.reason ?? ""),
        ),
    );
    expect(
      persistedRejection,
      "Expected failed font-budget FallbackTrace persisted in OpsService/ListPlaybackTraces",
    ).toBeTruthy();
    expect(SENSITIVE_LEAK_RE.test(JSON.stringify(persistedRejection))).toBe(
      false,
    );

    // 3. Graceful degradation (Bob, preserve_ass_subtitles=false): retains 1 font and increments drop metric.
    const droppedBefore = await workerFontsDroppedTotal(request);
    const gracefulResp = await bob.rpc(
      "/suyori.api.v1.PlaybackService/ResolvePlayback",
      {
        profileId: bob.profileId,
        canonicalMediaId,
        canonicalEpisodeId,
        preferredOptionId: twoFontOpt!.optionId,
        client: HTML5_CLIENT_CAPS,
      },
    );
    expect(gracefulResp.status()).toBe(200);
    const gracefulBody = await gracefulResp.json();
    expect(gracefulBody.selectedOptionId).toBe(twoFontOpt!.optionId);
    expect(gracefulBody.trace.transformWorkerPluginId).toBe("worker_ffmpeg");
    expect(
      String(gracefulBody.primaryStream.streamUrl ?? "").startsWith(
        "/media/streams/",
      ),
    ).toBe(true);
    expect(gracefulBody.fontUrls ?? []).toHaveLength(1);
    expect(String(gracefulBody.fontUrls[0]).startsWith("/media/assets/")).toBe(
      true,
    );

    const droppedAfter = await workerFontsDroppedTotal(request);
    expect(droppedAfter).toBe(droppedBefore + 1);

    const stopBob = await bob.rpc(
      "/suyori.api.v1.PlaybackService/StopPlaybackSession",
      {
        profileId: bob.profileId,
        playbackSessionId: gracefulBody.primaryStream.sessionId,
      },
    );
    expect(stopBob.status()).toBe(200);
    await expect.poll(() => sessions(request)).toBe(0);
  } finally {
    await alice.browserCtx.close();
    await bob.browserCtx.close();
  }
}
