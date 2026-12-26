import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { openUser, details, titles, rpc } from "./ecosystem";
import {
  cachedOnly,
  checkReservationOwner,
  client,
  decode,
  service,
  source,
  type Listing,
  type Selection,
} from "./recovery";

test("Report a failed redirect, decode the replacement and reserve only on explicit request", async ({
  browser,
}) => {
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const { profileId, context, request } = actor;
  try {
    const { show } = await titles(actor);
    const episode = (await details(actor, show)).episodes.find(
      (e) =>
        e.episodeRef.kind === "EPISODE_KIND_REGULAR" &&
        e.episodeRef.seasonNumber === 1 &&
        e.episodeRef.episodeNumber === 1,
    )?.episodeRef;
    if (!episode?.canonicalEpisodeId) throw Error("show episode missing");
    const input = {
      profileId,
      canonicalMediaId: show,
      canonicalEpisodeId: episode.canonicalEpisodeId,
      client,
    };
    const call = <T>(method: string, data: object) =>
      rpc<T>(request, service + method, data);
    const stats = async () => {
      const data = await (await request.get(source + "/stats")).json();
      expect(data.invalid).toBe(0);
      return data;
    };
    async function denied(method: string, data: object, codes: string[]) {
      const result = await request.post(
        "https://client-web:8443/suyori.api.v1." + service + method,
        { data },
      );
      expect(result.status()).toBeGreaterThanOrEqual(400);
      const error = await result.json();
      expect(codes).toContain(error.code);
      expect(
        !error.primaryStream &&
          !error.acquisitionSessionId &&
          !error.cacheProgress,
      ).toBe(true);
    }
    const stop = async (playbackSessionId?: string) => {
      if (!playbackSessionId) throw Error("missing playback handle");
      const out = await call<{ released: boolean }>("StopPlaybackSession", {
        profileId,
        playbackSessionId,
      });
      expect(out.released).toBe(true);
    };
    const start = await stats();
    const listed = await call<Listing>("ListPlaybackOptions", input);
    const cached = listed.options?.filter((o) =>
      o.availability.endsWith("_INSTANT_CACHED"),
    );
    const archive = listed.options?.find(
      (o) => o.acquisitionAllowed && o.releaseTitle.includes(".Archive."),
    );
    if (!cached || cached.length !== 2 || !archive)
      throw Error("unavailable release list");
    const attempt = {
      ...input,
      preferredOptionId: archive.optionId,
      acquireUncached: true,
    };
    const strict = { ...input, client: { ...client, platform: "tv" } };
    const blocked = await call<Listing>("ListPlaybackOptions", strict);
    cachedOnly(blocked, archive.optionId, cached);
    await denied("ResolvePlayback", { ...attempt, ...strict }, [
      "permission_denied",
    ]);
    expect(await stats()).toMatchObject({
      opened: start.opened,
      active: 0,
      leases: { started: 0, pending: 0 },
    });
    const first = await call<Selection>("ResolvePlayback", input);
    const failed = first.primaryStream;
    if (!failed || !failed.streamUrl.startsWith("/media/streams/"))
      throw Error("expected a relayed /media/streams/ URL");
    expect(first.selectedOptionId === cached[0].optionId).toBe(true);
    const failedResp = await request.get(
      new URL(failed.streamUrl, "https://client-web:8443").href,
    );
    expect(failedResp.status()).toBeGreaterThanOrEqual(500);
    const failure = {
      profileId,
      playbackSessionId: failed.sessionId,
      reason: "PLAYBACK_FAILURE_REASON_TRANSPORT",
    };
    const { playback: second } = await call<{ playback: Selection }>(
      "ReportPlaybackFailure",
      failure,
    );
    try {
      expect(second.primaryStream?.sessionId !== failed.sessionId).toBe(true);
      expect(second.selectedOptionId === cached[1].optionId).toBe(true);
      expect(
        second.trace?.decisions?.some(
          (d) =>
            d.step === "client_failure" &&
            d.outcome === "rejected" &&
            d.candidateId === first.selectedOptionId,
        ),
      ).toBe(true);
      expect(await stats()).toMatchObject({
        opened: start.opened + 2,
        released: start.released + 1,
        active: 1,
      });
      const changes = (await stats()).showEvents.slice(start.showEvents.length);
      expect(changes).toMatchObject([
        {
          action: "opened",
          number: start.opened + 1,
          title: cached[0].releaseTitle,
        },
        {
          action: "released",
          number: start.opened + 1,
          title: cached[0].releaseTitle,
        },
        {
          action: "opened",
          number: start.opened + 2,
          title: cached[1].releaseTitle,
        },
      ]);
      expect(changes[0].hash).toMatch(/^[a-f0-9]{40}$/);
      expect(changes[2].hash).toMatch(/^[a-f0-9]{40}$/);
      expect(changes[0].hash).not.toBe(changes[2].hash);
      expect(changes[0].hash).toBe(changes[1].hash);
      await denied("ReportPlaybackFailure", failure, ["not_found"]);
      await decode(context, second);
    } finally {
      await stop(second.primaryStream?.sessionId);
    }
    expect(await stats()).toMatchObject({
      active: 0,
      released: start.released + 2,
      leases: { started: 0 },
    });
    const strictChoice = await call<Selection>("ResolvePlayback", {
      ...strict,
      preferredOptionId: cached[1].optionId,
    });
    try {
      expect(strictChoice.selectedOptionId).toBe(cached[1].optionId);
      await decode(context, strictChoice);
    } finally {
      await stop(strictChoice.primaryStream?.sessionId);
    }
    // No operation key is allocated when ordinary resolution encounters
    // an uncached option. A cached replacement remains available.
    const synchronous = await call<Selection>("ResolvePlayback", {
      ...input,
      preferredOptionId: archive.optionId,
    });
    try {
      expect(cached.map((o) => o.optionId)).toContain(
        synchronous.selectedOptionId,
      );
      expect(synchronous.acquisitionSessionId).toBeUndefined();
      expect(synchronous.cacheProgress).toBeUndefined();
    } finally {
      await stop(synchronous.primaryStream?.sessionId);
    }
    const beforeAcquisition = await stats();
    expect(beforeAcquisition).toMatchObject({
      active: 0,
      leases: { started: 0, pending: 0, polls: 0 },
      synchronousMisses: start.synchronousMisses + 1,
    });
    const cancel = await call<Selection>("ResolvePlayback", attempt);
    expect(cancel.cacheProgress?.state).toBe("CACHE_STATE_QUEUED");
    await stop(cancel.acquisitionSessionId);
    expect((await stats()).leases).toMatchObject({
      started: 1,
      pending: 0,
      released: 1,
    });
    const queued = await call<Selection>("ResolvePlayback", attempt);
    const current = queued.acquisitionSessionId;
    if (!current) throw Error("missing reservation");
    expect(
      !queued.primaryStream &&
        !!current &&
        current !== cancel.acquisitionSessionId,
    ).toBe(true);
    expect(queued.cacheProgress?.state).toBe("CACHE_STATE_QUEUED");
    expect(Date.parse(queued.acquisitionExpiresAt ?? "")).toBeGreaterThan(
      Date.now(),
    );
    const resume = { ...attempt, acquisitionSessionId: current };
    const counters = async () => {
      const { calls, leases, opened, released } = await stats();
      return { calls, leases, opened, released };
    };
    const reserved = await counters();
    expect(queued.cacheProgress?.retryAfterSeconds).toBe(3);
    const replay = await call<Selection>("ResolvePlayback", resume);
    expect(
      replay.acquisitionSessionId === current && !replay.primaryStream,
    ).toBe(true);
    expect(replay.cacheProgress).toEqual(queued.cacheProgress);
    expect(await counters()).toEqual(reserved);
    const poll = async (previous: Selection) => {
      const seconds = previous.cacheProgress?.retryAfterSeconds ?? 0;
      expect(seconds).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, seconds * 1000 + 150));
      if (previous === queued) {
        // The reservation is pollable, but its owner has switched to a cached-only client.
        await denied("ResolvePlayback", { ...resume, ...strict }, [
          "permission_denied",
        ]);
        expect(await counters()).toEqual(reserved);
        await checkReservationOwner(browser, attempt, current, cached);
      }
      return call<Selection>("ResolvePlayback", resume);
    };
    const partial = await poll(queued);
    expect(partial.cacheProgress).toMatchObject({
      state: "CACHE_STATE_CACHING",
      progressPercent: 47,
    });
    expect(
      !partial.primaryStream && partial.acquisitionSessionId === current,
    ).toBe(true);
    expect((await stats()).leases).toMatchObject({
      started: 2,
      pending: 1,
      polls: 1,
    });
    const ready = await poll(partial);
    try {
      expect(ready.cacheProgress?.state).toBe("CACHE_STATE_READY");
      expect(
        ready.selectedOptionId === archive.optionId &&
          !ready.acquisitionSessionId,
      ).toBe(true);
      await decode(context, ready);
    } finally {
      await stop(ready.primaryStream?.sessionId);
    }
    expect(await stats()).toMatchObject({
      active: 0,
      opened: beforeAcquisition.opened + 1,
      released: beforeAcquisition.released + 1,
      leases: { started: 2, pending: 0, polls: 2, released: 1, completed: 1 },
    });
  } finally {
    await context.close();
  }
});

test("Prewarm the next episode according to the active session's codec support", async ({
  browser,
}) => {
  const actor = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const { profileId, context, request } = actor;
  try {
    const { anime } = await titles(actor);
    const episodes = (await details(actor, anime)).episodes
      .map((e) => e.episodeRef)
      .filter((e) => e.kind === "EPISODE_KIND_REGULAR");
    const find = (number: number) => {
      const id = episodes.find(
        (e) => e.episodeNumber === number,
      )?.canonicalEpisodeId;
      if (!id) throw Error("episode missing");
      return id;
    };
    const base = { profileId, canonicalMediaId: anime };
    const compatible = { ...client, platform: "tv" };
    const next = await rpc<Listing>(request, service + "ListPlaybackOptions", {
      ...base,
      canonicalEpisodeId: find(3),
      client: compatible,
    });
    expect(next.options?.[0].releaseTitle.includes(".AV1.")).toBe(true);
    const watched = { ...base, canonicalEpisodeId: find(2) };
    const warmed = async () =>
      (await (await request.get(source + "/stats")).json()).leases.warmed;
    const expected: object[] = [];
    expect(await warmed()).toEqual(expected);
    // Keep both sessions active. Remembering only the profile's latest
    // capabilities would incorrectly prewarm AV1 for the first player.
    const sessions: { playbackSessionId: string; av1: boolean }[] = [];
    try {
      for (const av1 of [false, true]) {
        const videoCodecs = av1 ? ["h264", "av1"] : ["h264"];
        const selected = await rpc<Selection>(
          request,
          service + "ResolvePlayback",
          { ...watched, client: { ...compatible, videoCodecs } },
        );
        const playbackSessionId = selected.primaryStream?.sessionId;
        if (!playbackSessionId) throw Error("no compatible session");
        sessions.push({ playbackSessionId, av1 });
      }
      expect(
        sessions[0].playbackSessionId !== sessions[1].playbackSessionId,
      ).toBe(true);
      for (const { playbackSessionId, av1 } of sessions) {
        const choice = next.options?.find((o) =>
          o.releaseTitle.includes(av1 ? ".AV1." : ".H.264."),
        );
        if (!choice) throw Error("missing expected next-episode release");
        const report = (positionSeconds: number) =>
          rpc(request, service + "ReportPlaybackProgress", {
            ...watched,
            playbackSessionId,
            positionSeconds,
            durationSeconds: 100,
            paused: false,
            idempotencyKey: randomUUID(),
          });
        await report(89);
        // Allow a prematurely queued warmup to reach the independent source.
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => setTimeout(r, 150));
          expect(await warmed()).toEqual(expected);
        }
        await report(90);
        expected.push({
          episode: find(3),
          episodeNumber: 3,
          title: choice.releaseTitle,
          allowUncached: false,
          h264: !av1,
          av1,
        });
        await expect.poll(warmed).toEqual(expected);
        await report(95);
      }
    } finally {
      const stops = await Promise.all(
        sessions.map(({ playbackSessionId }) =>
          rpc<{ released: boolean }>(request, service + "StopPlaybackSession", {
            profileId,
            playbackSessionId,
          }),
        ),
      );
      expect(stops.every((s) => s.released)).toBe(true);
    }
    expect(await warmed()).toEqual(expected);
    const post = await (await request.get(source + "/stats")).json();
    expect(post.invalid).toBe(0);
    expect(post.active).toBe(0);
    expect(post.leases.pending).toBe(0);
  } finally {
    await context.close();
  }
});
