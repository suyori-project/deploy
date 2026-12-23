import fs from "node:fs";
import { request } from "node:https";
import path from "node:path";
import { expect, type Browser, type BrowserContext } from "@playwright/test";
import { assertCleanSignIn, assertSignedIn } from "./ui";

export const primary = "client-web";
export const peer = "client-peer";
const state = process.env.E2E_STATE_DIR || "/e2e-state";
const file = (name: string) => path.join(state, name + ".json");

type Reply = {
  id?: string;
  active?: boolean;
  userName?: string;
  members?: { value: string }[];
  groups?: { display: string }[];
  totalResults?: number;
};

// Keep payloads and credentials out of Playwright traces and diagnostics.
// Use the test CA and allow no redirects to other hosts.
export async function directory(
  hostname: typeof primary | typeof peer,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  resource: string,
  data?: object,
  status = method === "POST" ? 201 : method === "DELETE" ? 204 : 200,
  authenticated = true,
): Promise<Reply> {
  const body = data ? JSON.stringify(data) : "";
  const grant = fs.readFileSync("/run/secrets/directory", "utf8");
  const [code, raw] = await new Promise<[number, string]>((resolve, reject) => {
    const req = request(
      {
        hostname,
        port: 9443,
        method,
        path: "/scim/v2/" + resource,
        ca: fs.readFileSync("/run/ca.crt"),
        headers: {
          "Content-Type": "application/scim+json",
          Accept: "application/scim+json",
          "Content-Length": Buffer.byteLength(body),
          ...(authenticated ? { Authorization: "Bearer " + grant } : {}),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("error", reject);
        res.on("end", () => resolve([res.statusCode ?? 0, text]));
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error("Directory timeout")));
    req.on("error", reject);
    req.end(body);
  });
  expect(code).toBe(status);
  expect(raw.includes(grant)).toBe(false);
  return raw ? JSON.parse(raw) : {};
}

export function replace(path: string, value: unknown) {
  return {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
    Operations: [{ op: "replace", path, value }],
  };
}

export function id(reply: Reply) {
  if (!reply.id || !/^[a-z0-9-]+$/i.test(reply.id))
    throw new Error("Missing directory ID");
  return reply.id;
}

export async function session(
  browser: Browser,
  name: "alice" | "bob",
  host: typeof primary | typeof peer,
  saved?: string,
) {
  const url = "https://" + host + ":8443";
  const ctx = await browser.newContext({
    // The isolated browser profile uses an ephemeral test certificate.
    ignoreHTTPSErrors: true,
    ...(saved ? { storageState: file(saved) } : {}),
  });
  try {
    if (!saved) {
      const page = await ctx.newPage();
      await page.goto(url);
      await assertCleanSignIn(page);
      await page.getByTestId("login-oidc-button").click();
      await page.getByTestId("oidc-login-" + name).click();
      await assertSignedIn(page, name === "alice" ? "Alice" : "Bob");
      await page.close();
    }
    const cookie = (await ctx.cookies(url)).find(
      (c) => c.name === "suyori_session",
    );
    if (!cookie?.httpOnly || !cookie.secure)
      throw new Error("Missing private browser session");
    return account(ctx, url);
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

function account(ctx: BrowserContext, url: string) {
  const invoke = (method: string) =>
    ctx.request.post(url + "/suyori.api.v1." + method, {
      data: {},
      failOnStatusCode: false,
      maxRedirects: 0,
    });
  return {
    async roles(expected: string[]) {
      const res = await invoke("AuthService/GetCurrentUser");
      expect(res.status()).toBe(200);
      const user = (await res.json()).user;
      expect([...(user.roles ?? [])].sort()).toEqual(expected);
      expect(Boolean(user.canManageMultipleProfiles)).toBe(
        expected.includes("operator"),
      );
    },
    async profile() {
      const res = await invoke("ProfileService/ListProfiles");
      expect(res.status()).toBe(200);
      const profiles = (await res.json()).profiles;
      expect(profiles.length).toBe(1);
      expect(profiles[0].isDefault).toBe(true);
      const profile: string = profiles[0].profileId;
      expect(profile).toMatch(/^[0-9a-f-]{36}$/);
      return profile;
    },
    async denied() {
      const res = await invoke("ProfileService/ListProfiles");
      expect(res.status()).toBe(401);
      expect((await res.json()).code).toBe("unauthenticated");
    },
    async save(name: string) {
      const cookies = (await ctx.cookies(url)).filter(
        ({ name }) => name === "suyori_session",
      );
      expect(cookies.length).toBe(1);
      fs.writeFileSync(file(name), JSON.stringify({ cookies, origins: [] }), {
        flag: "wx",
        mode: 0o600,
      });
    },
    close: () => ctx.close(),
  };
}

export function remember(user: string, profile: string) {
  fs.writeFileSync(file("ids"), JSON.stringify({ user, profile }));
}

export function recall(): { user: string; profile: string } {
  return JSON.parse(fs.readFileSync(file("ids"), "utf8"));
}
