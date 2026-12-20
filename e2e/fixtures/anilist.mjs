import { isDeepStrictEqual } from "node:util";
import { CATALOG, handleAniDb } from "./catalog.mjs";
import { createUsers } from "./tracker-users.mjs";
import { createOAuth, json, secretFile } from "./tracker-oauth.mjs";

function sendJson(res, status, data) {
  return json(res, status, data, {
    "X-RateLimit-Limit": "90",
    "X-RateLimit-Remaining": status === 429 ? "0" : "88",
    ...(status === 429 || status === 503 ? { "Retry-After": "1" } : {}),
  });
}

function error(res, status, message) {
  return sendJson(res, status, { errors: [{ status, message }] });
}

function metadata(res, query, vars) {
  // Metadata / Catalog / Search queries
  if (query.includes("Page(") && query.includes("media(")) {
    let list = Object.values(CATALOG);
    if (Array.isArray(vars.ids) && vars.ids.length > 0) {
      const want = new Set(vars.ids.map(Number));
      list = list.filter((m) => want.has(m.id));
    } else if (typeof vars.search === "string" && vars.search.trim()) {
      const needle = vars.search.toLowerCase();
      list = list.filter(
        (m) =>
          m.title.english.toLowerCase().includes(needle) || m.title.romaji.toLowerCase().includes(needle),
      );
    }
    sendJson(res, 200, {
      data: {
        Page: {
          pageInfo: {
            total: list.length,
            currentPage: 1,
            lastPage: 1,
            hasNextPage: false,
          },
          media: list,
        },
      },
    });
    return true;
  }

  if (query.includes("Media(")) {
    const id = Number(vars.id);
    const item = CATALOG[id];
    if (!item) {
      sendJson(res, 404, { errors: [{ message: "Not Found.", status: 404 }] });
      return true;
    }
    sendJson(res, 200, { data: { Media: item } });
    return true;
  }

  return error(res, 400, "Unknown GraphQL operation");
}
const statuses = ["CURRENT", "REPEATING", "PLANNING", "COMPLETED", "PAUSED", "DROPPED"];
const now = () => Math.floor(Date.now() / 1000);

function collection(user, vars) {
  const all = [...user.entries.values()];
  const start = (vars.chunk - 1) * vars.perChunk;
  const entries = all.slice(start, start + vars.perChunk);
  const lists = statuses
    .map((status) => ({
      name: status === "CURRENT" ? "Watching" : status,
      status,
      isCustomList: false,
      entries: entries.filter((row) => row.status === status),
    }))
    .filter((group) => group.entries.length > 0);
  return { lists, hasNextChunk: start + entries.length < all.length };
}

export function createAniListFixture({ secretDir = "/run/secrets", redirectUri, empty = false } = {}) {
  let nextEntryId = 5004;
  const users = createUsers();
  const oauth = createOAuth("anilist", {
    users,
    redirectUri,
    clientId: "suyori-e2e-anilist",
    clientSecret: secretFile(secretDir, "anilist_client_secret"),
  });
  const recordedPushes = [];
  let failedWrites = 0;
  const faults = { failAniListGraphql: false, failAniListWrites: false, failAniDb: false };
  let outage = 0;

  for (const user of Object.values(users)) {
    if (empty) user.entries.clear();
    user.updatedAt = Math.max(now() - 120, ...[...user.entries.values()].map((entry) => entry.updatedAt));
    for (const entry of user.entries.values()) {
      if (!Array.isArray(entry.customLists)) {
        entry.customLists = Object.entries(entry.customLists).map(([name, enabled]) => ({ name, enabled }));
      }
    }
  }

  function touch(user) {
    user.updatedAt = Math.max(now(), user.updatedAt + 1);
    return user.updatedAt;
  }

  function remove(user, id) {
    const deleted = user.entries.delete(id);
    if (deleted) touch(user);
    return deleted;
  }

  function save(user, vars, record) {
    const mediaId = Number(vars.mediaId);
    if (!Number.isSafeInteger(mediaId) || mediaId <= 0) return;
    const previous = user.entries.get(mediaId);
    const row = { ...previous };
    if (!previous)
      Object.assign(row, {
        mediaId,
        status: "CURRENT",
        progress: 0,
        repeat: 0,
        score: 0,
        notes: "",
        private: false,
        customLists: [],
        startedAt: null,
        completedAt: null,
      });
    for (const key of ["status", "progress", "repeat", "notes", "private", "startedAt", "completedAt"]) {
      if (vars[key] !== undefined) row[key] = vars[key];
    }
    if (vars.scoreRaw !== undefined) row.score = vars.scoreRaw;
    if (!record && vars.score !== undefined) row.score = vars.score;
    if (vars.customLists !== undefined) {
      if (!Array.isArray(vars.customLists) || !vars.customLists.every((name) => typeof name === "string"))
        return;
      row.customLists = [...new Set(vars.customLists)].map((name) => ({ name, enabled: true }));
    }
    if (
      !statuses.includes(row.status) ||
      row.score > 100 ||
      ![row.progress, row.repeat, row.score].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      typeof row.private !== "boolean" ||
      (row.notes !== null && typeof row.notes !== "string")
    )
      return;
    if (isDeepStrictEqual(previous, row)) return previous;
    row.id ??= ++nextEntryId;
    row.updatedAt = touch(user);
    user.entries.set(mediaId, row);
    if (record)
      recordedPushes.push({
        user: user.name,
        mediaId,
        status: row.status,
        progress: row.progress,
        score: row.score,
        notes: row.notes,
        at: new Date().toISOString(),
      });
    return row;
  }

  function graphql(req, res, payload) {
    if (outage || faults.failAniListGraphql) return error(res, outage || 503, "Service unavailable");
    const query = String(payload?.query || "");
    const vars = payload?.variables || {};
    const ok = (data) => sendJson(res, 200, { data });
    if (query.includes("__typename") && !query.includes("Media")) return ok({ __typename: "Query" });
    if (!/MediaList|Viewer|mediaList/.test(query)) return metadata(res, query, vars);
    const user = users[oauth.account(req)];
    if (
      !user ||
      (vars.userId !== undefined && vars.userId !== user.id) ||
      (vars.userName !== undefined && vars.userName.toLowerCase() !== user.name.toLowerCase())
    ) {
      return error(res, 401, "Unauthorized");
    }
    if (faults.failAniListWrites && /SaveMediaListEntry|DeleteMediaListEntry/.test(query)) {
      failedWrites++;
      return error(res, 503, "Write unavailable");
    }
    if (query.includes("SaveMediaListEntry")) {
      const entry = save(user, vars, true);
      return entry ? ok({ SaveMediaListEntry: entry }) : error(res, 400, "Invalid entry");
    }
    if (query.includes("DeleteMediaListEntry")) {
      const row = [...user.entries.values()].find((entry) => entry.id === vars.id);
      return row
        ? ok({ DeleteMediaListEntry: { deleted: remove(user, row.mediaId) } })
        : error(res, 404, "Not Found.");
    }
    if (query.includes("MediaListCollection")) {
      if (![vars.chunk, vars.perChunk].every((value) => Number.isSafeInteger(value) && value > 0)) {
        return error(res, 400, "Invalid chunk");
      }
      return ok({ MediaListCollection: collection(user, vars) });
    }
    if (query.includes("MediaList(")) {
      const entry = user.entries.get(vars.mediaId);
      return entry ? ok({ MediaList: { id: entry.id } }) : error(res, 404, "Not Found.");
    }
    const Viewer = { id: user.id, name: user.name, updatedAt: user.updatedAt };
    if (query.includes("mediaList")) {
      const latest = Math.max(0, ...[...user.entries.values()].map((entry) => entry.updatedAt));
      const Page = { mediaList: latest ? [{ updatedAt: latest }] : [] };
      return ok(query.includes("Viewer") ? { Viewer, Page } : { Page });
    }
    return query.includes("Viewer") ? ok({ Viewer }) : error(res, 400, "Unknown GraphQL operation");
  }

  return {
    faults,
    handle(req, res, url, rawBody) {
      if (oauth.handle(req, res, url, rawBody)) return true;
      if (handleAniDb(req, res, url, faults)) return true;
      if (req.method === "GET" && url.pathname === "/admin/anilist/state") {
        return sendJson(res, 200, {
          faults,
          recordedPushes,
          failedWrites,
          outage,
          oauth: oauth.counts,
          users: Object.fromEntries(
            Object.entries(users).map(([key, user]) => [key, [...user.entries.values()]]),
          ),
        });
      }
      if (req.method !== "POST") return false;
      const path = url.pathname;
      if (
        ![
          "/anilist/graphql",
          "/admin/faults",
          "/admin/anilist/faults",
          "/admin/anilist/delete",
          "/admin/anilist/edit",
        ].includes(path)
      )
        return false;
      let body;
      try {
        body = JSON.parse(rawBody || "{}");
      } catch {
        return error(res, 400, "Invalid JSON");
      }
      if (path === "/anilist/graphql") return graphql(req, res, body);
      if (path.endsWith("/faults")) {
        for (const key of Object.keys(faults)) {
          if (typeof body[key] === "boolean") faults[key] = body[key];
        }
        if (path === "/admin/anilist/faults" && [0, 429, 503].includes(body.status)) outage = body.status;
        return sendJson(res, 200, faults);
      }
      if (!Object.hasOwn(users, body.user)) return sendJson(res, 404, { error: "unknown user" });
      const user = users[body.user];
      if (path.endsWith("/delete"))
        return sendJson(res, 200, { deleted: remove(user, Number(body.mediaId)) });
      const entry = save(user, body, false);
      return entry ? sendJson(res, 200, entry) : error(res, 400, "Invalid entry");
    },
  };
}
