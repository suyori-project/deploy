// Test-only source behavior for Cache & Play and next-episode warmup.
import { randomUUID } from "node:crypto";

export function needsAcquisition({ title }) {
  return title.includes(".Archive.");
}

export function acquisitionPeer() {
  const slots = new Map();
  let started = 0,
    released = 0,
    completed = 0,
    polls = 0;
  const warmed = [];

  function acquire({ candidate, allowUncached, operation, pending, episode }, open) {
    if (!allowUncached || !operation || !needsAcquisition(candidate)) throw Error("unexpected request");
    let slot = slots.get(operation);
    if (!slot && !pending) {
      const expires = Math.floor(Date.now() / 1000) + 120;
      slot = {
        id: randomUUID(),
        candidate: candidate.id,
        episode,
        expires,
        polls: 0,
      };
      slots.set(operation, slot);
      started++;
      setTimeout(() => slots.delete(operation), 120_000).unref();
    }
    if (
      !slot ||
      slot.candidate !== candidate.id ||
      slot.episode !== episode ||
      (pending && slot.id !== pending) ||
      slot.expires <= Date.now() / 1000
    ) {
      throw Error("invalid reservation");
    }
    if (pending) {
      polls++;
      slot.polls++;
    }
    if (slot.polls < 2)
      return {
        pending: slot.id,
        expires: slot.expires,
        caching: slot.polls > 0,
      };
    const stream = open();
    slots.delete(operation);
    completed++;
    return { ...stream, cached: true };
  }

  function release(id) {
    for (const [operation, slot] of slots) {
      if (slot.id !== id) continue;
      slots.delete(operation);
      released++;
    }
  }

  function warm({ candidate, episode, episodeNumber, allowUncached }, verify) {
    verify();
    warmed.push({
      episode,
      episodeNumber,
      title: candidate.title,
      allowUncached,
      h264: candidate.title.includes(".H.264."),
      av1: candidate.title.includes(".AV1."),
    });
  }

  function stats() {
    return { started, released, completed, polls, pending: slots.size, warmed };
  }

  return { acquire, release, warm, stats };
}
