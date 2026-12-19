import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext } from "@playwright/test";

const origin = process.env.E2E_WEB_URL || "http://client-web:8080";
const fixtures = process.env.E2E_FIXTURES_URL || "http://e2e-fixtures:4000";
const note = "Keep this note across a restart";

type Queue = {
  pluginId: string;
  pendingOutboxItems?: string;
  failedOutboxItems?: string;
};

async function counters(request: APIRequestContext, replica: string) {
  const status = await request.post(
    `http://${replica}:9090/suyori.ops.v1.OpsService/ListSyncStatuses`,
    { data: {} },
  );
  expect(status.status()).toBe(200);
  const queues: Queue[] = (await status.json()).trackers ?? [];
  const tracker = queues.find((q) => q.pluginId === "library_anilist");
  if (!tracker) throw new Error("Missing tracker queue");
  return [
    Number(tracker.pendingOutboxItems ?? 0),
    Number(tracker.failedOutboxItems ?? 0),
  ];
}

async function metrics(request: APIRequestContext, replica: string) {
  const result = await request.get(`http://${replica}:9090/metrics`);
  expect(result.status()).toBe(200);
  const values = await result.text();
  return ["pending", "failed"].map((kind) => {
    const match = values.match(
      new RegExp(`^suyori_${kind}_outbox_items (\\S+)`, "m"),
    );
    return Number(match?.[1]);
  });
}

async function fault(request: APIRequestContext, failAniListWrites: boolean) {
  const status = await request.post(fixtures + "/admin/faults", {
    data: { failAniListWrites },
  });
  expect((await status.json()).failAniListWrites).toBe(failAniListWrites);
}

async function observed(request: APIRequestContext) {
  const data = await (
    await request.get(fixtures + "/admin/anilist/state")
  ).json();
  const hits = data.recordedPushes.filter(
    (item: { user: string; notes: string; mediaId: number }) =>
      item.user === "alice_al" &&
      item.mediaId === 154587 &&
      item.notes === note,
  );
  return { successes: hits.length, rejected: data.failedWrites };
}

export async function queueDuringOutage(
  request: APIRequestContext,
  profileId: string,
  canonicalMediaId: string,
) {
  await expect.poll(() => counters(request, "core")).toEqual([0, 0]);
  await fault(request, true);
  const saved = await request.post(
    origin + "/suyori.api.v1.LibraryService/UpdateLibraryEntry",
    {
      data: {
        profileId,
        canonicalMediaId,
        notes: note,
        updateMask: "notes",
        idempotencyKey: randomUUID(),
      },
    },
  );
  expect(saved.status()).toBe(200);
  expect((await saved.json()).entry.notes).toBe(note);
  await expect
    .poll(async () => (await observed(request)).rejected)
    .toBeGreaterThan(0);
  expect((await observed(request)).successes).toBe(0);
  await expect.poll(() => counters(request, "core-peer")).toEqual([1, 0]);
}

export async function recoverAfterRestart(request: APIRequestContext) {
  for (const host of ["core", "core-peer"]) {
    await expect.poll(() => counters(request, host)).toEqual([1, 0]);
  }
  expect((await observed(request)).successes).toBe(0);
  expect(await metrics(request, "core-peer")).toEqual([1, 0]);
  await fault(request, false);
  await expect
    .poll(() => counters(request, "core"), { timeout: 60_000 })
    .toEqual([0, 0]);
  expect(await counters(request, "core-peer")).toEqual([0, 0]);
  expect(await metrics(request, "core")).toEqual([0, 0]);
  expect((await observed(request)).successes).toBe(1);
}
