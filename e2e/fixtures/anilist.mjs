import crypto from "node:crypto";

import { readFileSync } from "node:fs";
import { CATALOG, escapeHtml, handleAniDb } from "./catalog.mjs";
import { createUsers } from "./tracker-users.mjs";

const clientSecret = readFileSync("/run/secrets/anilist_client_secret", "utf8").trim();

export function createAniListFixture() {
  let nextEntryId = 5004;
  const users = createUsers();
  const oauthCodes = new Map();
  const recordedPushes = [];
  let failedWrites = 0;
  const faults = { failAniListGraphql: false, failAniListWrites: false, failAniDb: false };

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
        oauthCodes.set(code, { userKey, redirectUri: params.get("redirect_uri") });
        const target = new URL(params.get("redirect_uri") || "http://client-web:8080/");
        target.searchParams.set("code", code);
        target.searchParams.set("state", params.get("state") || "");
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return true;
      }

      if (req.method === "POST" && url.pathname === "/anilist/token") {
        const params = JSON.parse(rawBody);
        if (params.grant_type !== "authorization_code" ||
            params.client_id !== "suyori-e2e-anilist" ||
            params.client_secret !== clientSecret) {
          sendJson(res, 401, { error: "invalid_client" });
          return true;
        }
        const grant = oauthCodes.get(params.code);
        oauthCodes.delete(params.code);
        const user = grant && grant.redirectUri === params.redirect_uri ? users[grant.userKey] : null;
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
          if (faults.failAniListWrites) {
            failedWrites++;
            sendJson(res, 503, { errors: [{ message: "Write unavailable", status: 503 }] });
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

      if (handleAniDb(req, res, url, faults)) return true;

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
        if (typeof body.failAniListWrites === "boolean") {
          faults.failAniListWrites = body.failAniListWrites;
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
          failedWrites,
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
