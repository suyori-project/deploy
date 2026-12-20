import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeHtml } from "./catalog.mjs";

const labels = { anilist: "AniList", simkl: "Simkl", trakt: "Trakt", mal: "MyAnimeList" };
const random = () => randomBytes(32).toString("base64url");

export function secretFile(dir, file) {
  const value = readFileSync(join(dir, file), "utf8").trim();
  if (!value) throw new Error("Empty tracker fixture credential");
  return value;
}

export function json(res, status, data, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(data));
  return true;
}

function consentForm(res, provider, path, redirectUri, state) {
  const label = labels[provider];
  const buttons = ["alice", "bob"].map((user) => {
    const name = user[0].toUpperCase() + user.slice(1);
    return (
      '<button type="submit" name="user" value="' +
      user +
      '" data-testid="' +
      provider +
      "-auth-" +
      user +
      '">Authorize ' +
      name +
      " " +
      label +
      "</button>"
    );
  });
  const hidden = (key, value) =>
    '<input type="hidden" name="' + key + '" value="' + escapeHtml(value) + '" />';
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(
    [
      "<!doctype html><html><head><title>" + label + " OAuth Fixture</title></head><body>",
      "<h1>" + label + " OAuth Consent</h1>",
      '<form method="POST" action="' + path + '">',
      hidden("redirect_uri", redirectUri),
      hidden("state", state),
      ...buttons,
      "</form></body></html>",
    ].join("\n"),
  );
  return true;
}

function validCallback(value, registered) {
  if (!URL.canParse(value) || (registered && value !== registered)) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash;
}

// Grants are keyed by state, then by one-time code, never by the most recent login.
export function createOAuth(provider, { clientId, clientSecret, redirectUri, users, expiresIn = 86400 }) {
  const root = "/" + provider + (provider === "anilist" ? "" : "/oauth");
  const method = { trakt: "S256", mal: "plain" }[provider];
  const pending = new Map();
  const codes = new Map();
  const refresh = new Map();
  const access = new Map();
  const counts = { authorized: 0, exchanged: 0, refreshed: 0, rejected: 0 };

  function reject(res, error = "invalid_grant") {
    counts.rejected++;
    return json(res, error === "invalid_client" ? 401 : 400, { error });
  }

  function authorize(req, res, url, body) {
    const form = req.method === "GET" ? url.searchParams : new URLSearchParams(body);
    const state = form.get("state");
    const callback = form.get("redirect_uri");
    if (!state || !validCallback(callback, redirectUri)) return reject(res, "invalid_request");
    if (req.method === "GET") {
      const challenge = form.get("code_challenge");
      if (
        form.get("response_type") !== "code" ||
        form.get("client_id") !== clientId ||
        (method && (form.get("code_challenge_method") !== method || !challenge))
      ) {
        return reject(res, "invalid_request");
      }
      pending.set(state, { callback, challenge });
      return consentForm(res, provider, url.pathname, callback, state);
    }
    const user = form.get("user");
    const request = pending.get(state);
    if (req.method !== "POST" || !Object.hasOwn(users, user) || request?.callback !== callback) {
      return reject(res, "invalid_request");
    }
    pending.delete(state);
    const code = random();
    codes.set(code, { ...request, user });
    counts.authorized++;
    const target = new URL(callback);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    res.writeHead(302, { Location: target.href, "Cache-Control": "no-store" });
    res.end();
    return true;
  }

  function validProof(grant, form) {
    if (!method) return true;
    const verifier = form.code_verifier;
    if (typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
    const proof = method === "S256" ? createHash("sha256").update(verifier).digest("base64url") : verifier;
    return grant.challenge === proof;
  }

  function exchange(res, raw) {
    let form;
    try {
      form = provider === "mal" ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
    } catch {
      return reject(res, "invalid_request");
    }
    if (form?.client_id !== clientId || form.client_secret !== clientSecret) {
      return reject(res, "invalid_client");
    }
    const rotating = form.grant_type === "refresh_token";
    const grant = rotating ? refresh.get(form.refresh_token) : codes.get(form.code);
    if (!grant) return reject(res);
    if (rotating) {
      if (provider === "trakt" && grant.callback !== form.redirect_uri) return reject(res);
      refresh.delete(form.refresh_token);
      access.delete(grant.access);
      counts.refreshed++;
    } else {
      codes.delete(form.code);
      if (
        form.grant_type !== "authorization_code" ||
        grant.callback !== form.redirect_uri ||
        !validProof(grant, form)
      )
        return reject(res);
      counts.exchanged++;
    }
    const token = users[grant.user].token || random();
    const payload = { access_token: token, token_type: "Bearer" };
    if (method) {
      payload.refresh_token = random();
      payload.created_at = Math.floor(Date.now() / 1000);
      payload.expires_in = rotating ? 86400 : expiresIn;
      refresh.set(payload.refresh_token, { user: grant.user, callback: grant.callback, access: token });
    } else if (provider === "anilist") {
      payload.expires_in = 31536000;
    } else {
      payload.scope = "public";
    }
    access.set(token, grant.user);
    return json(res, 200, payload, { "Cache-Control": "no-store" });
  }

  return {
    counts,
    account(req) {
      const header = req.headers.authorization || "";
      if (header.startsWith("Bearer ")) return access.get(header.slice(7));
    },
    handle(req, res, url, raw) {
      if (url.pathname === root + "/authorize") return authorize(req, res, url, raw);
      if (req.method === "POST" && url.pathname === root + "/token") return exchange(res, raw);
      return false;
    },
  };
}
