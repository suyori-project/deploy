import { createOAuth, json, secretFile } from "./tracker-oauth.mjs";
import { createAccount, createCatalog } from "./tracker-store.mjs";
import { malApi, syncApi } from "./tracker-sync.mjs";

function createProvider(provider, dir, redirectUri, expiresIn) {
  const catalog = createCatalog(provider);
  const users = {
    alice: createAccount(provider, "alice_" + provider, 1001, catalog),
    bob: createAccount(provider, "bob_" + provider, 1002, catalog),
  };
  const clientId = secretFile(dir, provider + "_id");
  const oauth = createOAuth(provider, {
    clientId,
    redirectUri,
    expiresIn,
    users,
    clientSecret: provider === "trakt" ? undefined : secretFile(dir, provider + "_secret"),
  });
  const keyHeader = provider === "mal" ? "x-mal-client-id" : provider + "-api-key";
  const apiRoot = "/" + provider + (provider === "mal" ? "/v2" : "");
  const faults = { status: 0, writesOnly: false, failed: 0 };
  const state = () => ({
    faults,
    oauth: oauth.counts,
    users: Object.fromEntries(Object.entries(users).map(([key, user]) => [key, user.rows()])),
    counts: Object.fromEntries(Object.entries(users).map(([key, user]) => [key, user.counts])),
  });

  function admin(req, res, action, raw) {
    if (action === "state" && req.method === "GET") return json(res, 200, state());
    if (req.method !== "POST") return json(res, 405, {});
    const body = JSON.parse(raw);
    if (action === "faults") {
      if (![0, 429, 503].includes(body.status)) return json(res, 400, { error: "invalid fault" });
      faults.status = body.status;
      faults.writesOnly = body.writesOnly === true;
      return json(res, 200, faults);
    }
    if (!Object.hasOwn(users, body.user)) return json(res, 404, { error: "unknown user" });
    const account = users[body.user];
    if (provider === "mal") body.domain ??= "anime";
    if (action === "edit") return json(res, 200, account.edit(body));
    if (action === "delete") return json(res, 200, { deleted: account.remove(body.domain, body.mediaId) });
    return json(res, 404, {});
  }

  function handle(req, res, url, raw) {
    if (oauth.handle(req, res, url, raw)) return true;
    if (!url.pathname.startsWith(apiRoot + "/")) return false;
    if (
      req.headers[keyHeader] !== clientId ||
      (provider === "trakt" && req.headers["trakt-api-version"] !== "2")
    ) {
      return json(res, 401, { error: "invalid_client" });
    }
    const path = url.pathname.slice(apiRoot.length);
    const method = req.method;
    const write = method !== "GET";
    const account = users[oauth.account(req)];
    if (faults.status && (write || !faults.writesOnly)) {
      faults.failed++;
      if (account) account.counts.failed++;
      return json(res, faults.status, { error: "upstream unavailable" }, { "Retry-After": "1" });
    }
    if (method === "GET" && path === "/genres/shows" && provider === "trakt") {
      return json(res, 200, [{ name: "Drama", slug: "drama" }]);
    }
    if (method === "GET" && path === "/anime/ranking" && provider === "mal") {
      return json(res, 200, { data: [{ node: { id: 52991 } }], paging: {} });
    }
    if (!account) return json(res, 401, { error: "unauthorized" });
    account.counts[write ? "writes" : "reads"]++;
    const api = provider === "mal" ? malApi : syncApi;
    return api({ provider, method, path, url, account, catalog, raw, res }) || json(res, 404, {});
  }
  return { admin, handle };
}

// Mount beside createAniListFixture(). Optional to keep the single-tracker suite independent.
export function createTrackerFixture({ secretDir = "/run/secrets", redirectUri, expiresIn } = {}) {
  const providers = new Map(
    ["mal", "trakt", "simkl"].map((provider) => {
      const callback = typeof redirectUri === "string" ? redirectUri : redirectUri?.[provider];
      return [provider, createProvider(provider, secretDir, callback, expiresIn)];
    }),
  );
  return {
    handle(req, res, url, rawBody) {
      const [, first, second, action] = url.pathname.split("/");
      const admin = first === "admin";
      const target = providers.get(admin ? second : first);
      if (!target) return false;
      try {
        if (admin) return target.admin(req, res, action, rawBody);
        return target.handle(req, res, url, rawBody);
      } catch {
        return json(res, 400, { error: "invalid fixture request" });
      }
    },
  };
}
