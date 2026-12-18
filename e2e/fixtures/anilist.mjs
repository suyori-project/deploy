import crypto from "node:crypto";

const CATALOG = {
  154587: {
    id: 154587,
    idMal: 52991,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Frieren: Beyond Journey's End",
      romaji: "Sousou no Frieren",
      native: "葬送のフリーレン",
    },
    description: "An elven mage reflects on time and companionship after a ten-year quest.",
    seasonYear: 2023,
    startDate: { year: 2023, month: 9, day: 29 },
    endDate: { year: 2024, month: 3, day: 22 },
    episodes: 28,
    duration: 24,
    genres: ["Adventure", "Drama", "Fantasy"],
    tags: [{ name: "Magic", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "Madhouse", isAnimationStudio: true }] },
    averageScore: 91,
    coverImage: {
      extraLarge: "https://example.invalid/frieren-poster.jpg",
      large: "https://example.invalid/frieren-poster.jpg",
      medium: "https://example.invalid/frieren-poster.jpg",
    },
    bannerImage: null,
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [
        { episode: 1, airingAt: 1695996000 },
        { episode: 2, airingAt: 1696600800 },
      ],
    },
    streamingEpisodes: [
      { title: "Episode 1 - The Journey's End" },
      { title: "Episode 2 - It Didn't Have to Be Magic" },
    ],
  },
  166240: {
    id: 166240,
    idMal: 52299,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Solo Leveling",
      romaji: "Ore dake Level Up na Ken",
      native: "俺だけレベルアップな件",
    },
    description: "A low-ranked hunter awakens a mysterious progression system.",
    seasonYear: 2024,
    startDate: { year: 2024, month: 1, day: 7 },
    endDate: { year: 2024, month: 3, day: 31 },
    episodes: 12,
    duration: 24,
    genres: ["Action", "Adventure", "Fantasy"],
    tags: [{ name: "Dungeon", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "A-1 Pictures", isAnimationStudio: true }] },
    averageScore: 83,
    coverImage: {
      extraLarge: "https://example.invalid/solo-poster.jpg",
      large: "https://example.invalid/solo-poster.jpg",
      medium: "https://example.invalid/solo-poster.jpg",
    },
    bannerImage: null,
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [{ episode: 1, airingAt: 1704585600 }],
    },
    streamingEpisodes: [{ title: "Episode 1 - I'm Used to It" }],
  },
  113415: {
    id: 113415,
    idMal: 40748,
    format: "TV",
    status: "FINISHED",
    title: {
      english: "Jujutsu Kaisen",
      romaji: "Jujutsu Kaisen",
      native: "呪術廻戦",
    },
    description: "A student joins a secret organization of jujutsu sorcerers.",
    seasonYear: 2020,
    startDate: { year: 2020, month: 10, day: 3 },
    endDate: { year: 2021, month: 3, day: 27 },
    episodes: 24,
    duration: 24,
    genres: ["Action", "Supernatural"],
    tags: [{ name: "Urban Fantasy", isMediaSpoiler: false }],
    studios: { nodes: [{ name: "MAPPA", isAnimationStudio: true }] },
    averageScore: 85,
    coverImage: {
      extraLarge: "https://example.invalid/jjk-poster.jpg",
      large: "https://example.invalid/jjk-poster.jpg",
      medium: "https://example.invalid/jjk-poster.jpg",
    },
    bannerImage: null,
    isAdult: false,
    relations: { edges: [] },
    airingSchedule: {
      pageInfo: { currentPage: 1, hasNextPage: false },
      nodes: [{ episode: 1, airingAt: 1601683200 }],
    },
    streamingEpisodes: [{ title: "Episode 1 - Ryomen Sukuna" }],
  },
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createAniListFixture() {
  let nextEntryId = 5000;
  const users = {
    alice: {
      id: 1001,
      name: "alice_al",
      token: "anilist-token-alice",
      entries: new Map([
        [
          154587,
          {
            id: 5001,
            mediaId: 154587,
            status: "CURRENT",
            progress: 0,
            repeat: 0,
            score: 90,
            notes: "Alice initial watch",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 120,
            startedAt: { year: 2025, month: 1, day: 2 },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
        [
          166240,
          {
            id: 5002,
            mediaId: 166240,
            status: "PLANNING",
            progress: 0,
            repeat: 0,
            score: 0,
            notes: "To delete remotely in E2E",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 60,
            startedAt: { year: null, month: null, day: null },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
      ]),
    },
    bob: {
      id: 1002,
      name: "bob_al",
      token: "anilist-token-bob",
      entries: new Map([
        [
          113415,
          {
            id: 5003,
            mediaId: 113415,
            status: "CURRENT",
            progress: 3,
            repeat: 0,
            score: 85,
            notes: "Bob isolated list",
            private: false,
            updatedAt: Math.floor(Date.now() / 1000) - 60,
            startedAt: { year: 2025, month: 2, day: 1 },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          },
        ],
      ]),
    },
  };

  const oauthCodes = new Map();
  const recordedPushes = [];
  const faults = { failAniListGraphql: false, failAniDb: false };

  function userForAuthHeader(req) {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    for (const u of Object.values(users)) {
      if (u.token === token) return u;
    }
    return null;
  }

  function sendJson(res, status, body) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "X-RateLimit-Limit": "90",
      "X-RateLimit-Remaining": "88",
    });
    res.end(JSON.stringify(body));
  }

  return {
    faults,
    handle(req, res, url, rawBody) {
      if (req.method === "GET" && url.pathname === "/anilist/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri") || "";
        const state = url.searchParams.get("state") || "";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html><head><title>AniList OAuth Fixture</title></head><body>
  <h1>AniList OAuth Consent</h1>
  <form method="POST" action="/anilist/authorize">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <button type="submit" name="user" value="alice" data-testid="anilist-auth-alice">Authorize Alice AniList</button>
    <button type="submit" name="user" value="bob" data-testid="anilist-auth-bob">Authorize Bob AniList</button>
  </form>
</body></html>`);
        return true;
      }

      if (req.method === "POST" && url.pathname === "/anilist/authorize") {
        const params = new URLSearchParams(rawBody);
        const userKey = params.get("user") || "alice";
        if (!users[userKey]) {
          res.writeHead(400);
          res.end("unknown user");
          return true;
        }
        const code = `al-code-${crypto.randomBytes(12).toString("hex")}`;
        oauthCodes.set(code, userKey);
        const target = new URL(params.get("redirect_uri") || "http://client-web:8080/");
        target.searchParams.set("code", code);
        target.searchParams.set("state", params.get("state") || "");
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return true;
      }

      if (req.method === "POST" && url.pathname === "/anilist/token") {
        let code = "";
        try {
          const parsed = JSON.parse(rawBody);
          code = parsed.code || "";
        } catch {
          code = new URLSearchParams(rawBody).get("code") || "";
        }
        const userKey = oauthCodes.get(code);
        oauthCodes.delete(code);
        const user = userKey ? users[userKey] : null;
        if (!user) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }
        sendJson(res, 200, {
          token_type: "Bearer",
          expires_in: 31536000,
          access_token: user.token,
        });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/anilist/graphql") {
        if (faults.failAniListGraphql) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1" });
          res.end(JSON.stringify({ errors: [{ message: "Simulated AniList outage", status: 503 }] }));
          return true;
        }
        let payload = {};
        try {
          payload = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { errors: [{ message: "invalid JSON" }] });
          return true;
        }
        const query = String(payload.query || "");
        const vars = payload.variables || {};
        const authedUser = userForAuthHeader(req);

        // Mutations
        if (query.includes("SaveMediaListEntry")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          const mediaId = Number(vars.mediaId);
          const existing = authedUser.entries.get(mediaId) || {
            id: ++nextEntryId,
            mediaId,
            status: "CURRENT",
            progress: 0,
            repeat: 0,
            score: 0,
            notes: "",
            private: false,
            startedAt: { year: null, month: null, day: null },
            completedAt: { year: null, month: null, day: null },
            customLists: {},
          };
          const updated = {
            ...existing,
            status: vars.status ?? existing.status,
            progress: vars.progress !== undefined ? Number(vars.progress) : existing.progress,
            repeat: vars.repeat !== undefined ? Number(vars.repeat) : existing.repeat,
            score: vars.scoreRaw !== undefined ? Number(vars.scoreRaw) : existing.score,
            notes: vars.notes !== undefined ? String(vars.notes) : existing.notes,
            private: vars.private !== undefined ? Boolean(vars.private) : existing.private,
            updatedAt: Math.floor(Date.now() / 1000),
          };
          authedUser.entries.set(mediaId, updated);
          recordedPushes.push({
            user: authedUser.name,
            mediaId,
            status: updated.status,
            progress: updated.progress,
            score: updated.score,
            notes: updated.notes,
            at: new Date().toISOString(),
          });
          sendJson(res, 200, { data: { SaveMediaListEntry: updated } });
          return true;
        }

        if (query.includes("DeleteMediaListEntry")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          const entryId = Number(vars.id);
          let deleted = false;
          for (const [mid, entry] of authedUser.entries.entries()) {
            if (entry.id === entryId) {
              authedUser.entries.delete(mid);
              deleted = true;
              break;
            }
          }
          sendJson(res, 200, { data: { DeleteMediaListEntry: { deleted } } });
          return true;
        }

        // Library queries
        if (query.includes("MediaListCollection")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          const entries = Array.from(authedUser.entries.values());
          sendJson(res, 200, {
            data: {
              MediaListCollection: {
                hasNextChunk: false,
                lists: [
                  {
                    name: "Watching",
                    isCustomList: false,
                    entries,
                  },
                ],
              },
            },
          });
          return true;
        }

        if (query.includes("MediaList(") && !query.includes("SaveMediaListEntry")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          const mid = Number(vars.mediaId);
          const entry = authedUser.entries.get(mid);
          if (!entry) {
            sendJson(res, 404, { errors: [{ message: "Not Found.", status: 404 }] });
            return true;
          }
          sendJson(res, 200, { data: { MediaList: entry } });
          return true;
        }

        if (query.includes("Viewer") && query.includes("mediaList")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          const latest = Math.max(
            0,
            ...Array.from(authedUser.entries.values()).map((e) => e.updatedAt || 0),
          );
          sendJson(res, 200, {
            data: {
              Viewer: { id: authedUser.id, name: authedUser.name, updatedAt: latest },
              Page: { mediaList: latest > 0 ? [{ updatedAt: latest }] : [] },
            },
          });
          return true;
        }

        if (query.includes("Viewer")) {
          if (!authedUser) {
            sendJson(res, 401, { errors: [{ message: "Unauthorized", status: 401 }] });
            return true;
          }
          sendJson(res, 200, {
            data: {
              Viewer: {
                id: authedUser.id,
                name: authedUser.name,
                updatedAt: Math.floor(Date.now() / 1000),
              },
            },
          });
          return true;
        }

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
                m.title.english.toLowerCase().includes(needle) ||
                m.title.romaji.toLowerCase().includes(needle),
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

        sendJson(res, 200, { data: {} });
        return true;
      }

      // AniDB XML fixture keyed by `aid` (with circuit-breaker fault injection)
      if (req.method === "GET" && url.pathname === "/anidb/httpapi") {
        if (faults.failAniDb) {
          res.writeHead(503, { "Content-Type": "application/xml" });
          res.end("<error code=\"503\">Service temporarily unavailable</error>");
          return true;
        }
        const aid = url.searchParams.get("aid") || "";
        const anidbCatalog = {
          "17617": {
            id: 17617,
            en: "Frieren: Beyond Journey's End",
            main: "Sousou no Frieren",
            episodes: 28,
            start: "2023-09-29",
            rating: "9.10",
            ep1Title: "The Journey's End",
          },
          "17495": {
            id: 17495,
            en: "Solo Leveling",
            main: "Ore dake Level Up na Ken",
            episodes: 12,
            start: "2024-01-07",
            rating: "8.30",
            ep1Title: "I'm Used to It",
          },
          "15275": {
            id: 15275,
            en: "Jujutsu Kaisen",
            main: "Jujutsu Kaisen",
            episodes: 24,
            start: "2020-10-03",
            rating: "8.50",
            ep1Title: "Ryomen Sukuna",
          },
        };
        const item = anidbCatalog[aid];
        if (!item) {
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end("<error code=\"404\">Anime not found</error>");
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<anime id="${item.id}" restricted="false">
  <type>TV Series</type>
  <episodecount>${item.episodes}</episodecount>
  <startdate>${item.start}</startdate>
  <titles>
    <title xml:lang="en" type="official">${escapeHtml(item.en)}</title>
    <title xml:lang="x-jat" type="main">${escapeHtml(item.main)}</title>
  </titles>
  <ratings><permanent count="1000">${item.rating}</permanent></ratings>
  <episodes>
    <episode id="${item.id * 10 + 1}"><epno type="1">1</epno><length>24</length><airdate>${item.start}</airdate><title xml:lang="en">${escapeHtml(item.ep1Title)}</title></episode>
  </episodes>
</anime>`);
        return true;
      }

      // E2E Admin control endpoints
      if (req.method === "POST" && url.pathname === "/admin/anilist/delete") {
        const body = JSON.parse(rawBody || "{}");
        const u = users[body.user];
        if (!u) {
          sendJson(res, 404, { error: "unknown user" });
          return true;
        }
        const existed = u.entries.delete(Number(body.mediaId));
        sendJson(res, 200, { deleted: existed });
        return true;
      }

      if (req.method === "POST" && url.pathname === "/admin/faults") {
        const body = JSON.parse(rawBody || "{}");
        if (typeof body.failAniListGraphql === "boolean") {
          faults.failAniListGraphql = body.failAniListGraphql;
        }
        if (typeof body.failAniDb === "boolean") {
          faults.failAniDb = body.failAniDb;
        }
        sendJson(res, 200, faults);
        return true;
      }

      if (req.method === "GET" && url.pathname === "/admin/anilist/state") {
        sendJson(res, 200, {
          faults,
          recordedPushes,
          users: Object.fromEntries(
            Object.entries(users).map(([k, u]) => [k, Array.from(u.entries.values())]),
          ),
        });
        return true;
      }

      return false;
    },
  };
}
