import crypto from "node:crypto";

const USERS = {
  alice: {
    sub: "alice-sub-001",
    preferred_username: "alice",
    name: "Alice Operator",
    email: "alice@suyori.test",
    groups: ["suyori_admins"],
  },
  bob: {
    sub: "bob-sub-002",
    preferred_username: "bob",
    name: "Bob Member",
    email: "bob@suyori.test",
    groups: ["suyori_users"],
  },
};

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function createOidcProvider({ issuerUrl, clientId, clientSecret }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const kid = "suyori-e2e-rs256-1";
  const publicJwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    use: "sig",
    alg: "RS256",
  };

  const authCodes = new Map();
  const accessTokens = new Map();
  const refreshTokens = new Map();

  function signJwt(claims) {
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const payload = base64url(JSON.stringify(claims));
    const signingInput = `${header}.${payload}`;
    const signature = crypto
      .createSign("RSA-SHA256")
      .update(signingInput)
      .sign(privateKey);
    return `${signingInput}.${base64url(signature)}`;
  }

  function issueTokens(user, nonce) {
    const now = Math.floor(Date.now() / 1000);
    const idClaims = {
      iss: issuerUrl,
      sub: user.sub,
      aud: clientId,
      exp: now + 3600,
      iat: now,
      preferred_username: user.preferred_username,
      name: user.name,
      email: user.email,
      groups: user.groups,
    };
    if (nonce) {
      idClaims.nonce = nonce;
    }
    const idToken = signJwt(idClaims);
    const accessToken = `oidc-at-${crypto.randomBytes(16).toString("hex")}`;
    const refreshToken = `oidc-rt-${crypto.randomBytes(16).toString("hex")}`;
    accessTokens.set(accessToken, user);
    refreshTokens.set(refreshToken, user);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      id_token: idToken,
      scope: "openid profile email groups",
    };
  }

  function checkClientAuth(req, params) {
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Basic ")) {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep >= 0) {
        const id = decodeURIComponent(decoded.slice(0, sep));
        const sec = decodeURIComponent(decoded.slice(sep + 1));
        return id === clientId && sec === clientSecret;
      }
      return false;
    }
    return params.get("client_id") === clientId && params.get("client_secret") === clientSecret;
  }

  return {
    handle(req, res, url, rawBody) {
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            authorization_endpoint: `${issuerUrl}/oidc/authorize`,
            token_endpoint: `${issuerUrl}/oidc/token`,
            userinfo_endpoint: `${issuerUrl}/oidc/userinfo`,
            jwks_uri: `${issuerUrl}/.well-known/jwks.json`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
          }),
        );
        return true;
      }

      if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return true;
      }

      if (req.method === "GET" && url.pathname === "/oidc/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri") || "";
        const state = url.searchParams.get("state") || "";
        const nonce = url.searchParams.get("nonce") || "";
        const codeChallenge = url.searchParams.get("code_challenge") || "";
        const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "S256";
        const cid = url.searchParams.get("client_id") || "";

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html><head><title>Suyori E2E OIDC IdP</title></head><body>
  <h1>Suyori Test Identity Provider</h1>
  <form method="POST" action="/oidc/authorize">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <input type="hidden" name="nonce" value="${escapeHtml(nonce)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}" />
    <input type="hidden" name="client_id" value="${escapeHtml(cid)}" />
    <button type="submit" name="user" value="alice" data-testid="oidc-login-alice">Sign in as Alice</button>
    <button type="submit" name="user" value="bob" data-testid="oidc-login-bob">Sign in as Bob</button>
  </form>
</body></html>`);
        return true;
      }

      if (req.method === "POST" && url.pathname === "/oidc/authorize") {
        const params = new URLSearchParams(rawBody);
        const userKey = params.get("user") || "alice";
        const user = USERS[userKey];
        if (!user) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unknown test user");
          return true;
        }
        const code = `code-${crypto.randomBytes(16).toString("hex")}`;
        authCodes.set(code, {
          user,
          redirectUri: params.get("redirect_uri") || "",
          nonce: params.get("nonce") || "",
          codeChallenge: params.get("code_challenge") || "",
          codeChallengeMethod: params.get("code_challenge_method") || "S256",
        });
        const target = new URL(params.get("redirect_uri") || "http://client-web:8080/");
        target.searchParams.set("code", code);
        target.searchParams.set("state", params.get("state") || "");
        res.writeHead(302, { Location: target.toString() });
        res.end();
        return true;
      }

      if (req.method === "POST" && url.pathname === "/oidc/token") {
        const params = new URLSearchParams(rawBody);
        if (!checkClientAuth(req, params)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return true;
        }
        const grantType = params.get("grant_type");
        if (grantType === "authorization_code") {
          const code = params.get("code") || "";
          const entry = authCodes.get(code);
          authCodes.delete(code);
          if (!entry) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return true;
          }
          if (entry.codeChallenge) {
            const verifier = params.get("code_verifier") || "";
            const digest = base64url(crypto.createHash("sha256").update(verifier).digest());
            if (digest !== entry.codeChallenge) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "PKCE mismatch" }));
              return true;
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(issueTokens(entry.user, entry.nonce)));
          return true;
        }
        if (grantType === "refresh_token") {
          const rt = params.get("refresh_token") || "";
          const user = refreshTokens.get(rt);
          if (!user) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return true;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(issueTokens(user, "")));
          return true;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unsupported_grant_type" }));
        return true;
      }

      if (req.method === "GET" && url.pathname === "/oidc/userinfo") {
        const auth = req.headers.authorization || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        const user = accessTokens.get(token);
        if (!user) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_token" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(user));
        return true;
      }

      return false;
    },
  };
}
