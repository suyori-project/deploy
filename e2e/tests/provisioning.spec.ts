import { expect, test } from "@playwright/test";
import {
  directory,
  id,
  peer,
  primary,
  recall,
  remember,
  replace,
  session,
} from "./provisioning";

const userSchema = "urn:ietf:params:scim:schemas:core:2.0:User";
const groupSchema = "urn:ietf:params:scim:schemas:core:2.0:Group";

test("Directory groups replace OIDC claims and deactivation rejects the next browser RPC on both replicas", async ({
  browser,
}) => {
  await directory(primary, "GET", "Users", undefined, 401, false);
  expect((await directory(peer, "GET", "Users")).totalResults).toBe(0);
  const alice = id(
    await directory(primary, "POST", "Users", {
      schemas: [userSchema],
      userName: "alice",
      externalId: "alice-sub-001",
      displayName: "Alice Operator",
      active: true,
    }),
  );
  const bob = id(
    await directory(peer, "POST", "Users", {
      schemas: [userSchema],
      userName: "bob",
      externalId: "bob-sub-002",
      displayName: "Bob Member",
      active: true,
    }),
  );
  await directory(peer, "POST", "Groups", {
    schemas: [groupSchema],
    displayName: "suyori_users",
    members: [{ value: alice }, { value: bob }],
  });

  const a = await session(browser, "alice", primary);
  const b = await session(browser, "alice", peer);
  const other = await session(browser, "bob", peer);
  try {
    // The issuer asserts an admin role for Alice. Only the directory can grant it.
    await a.roles(["member"]);
    await b.roles(["member"]);
    await other.roles(["member"]);
    const profile = await a.profile();
    expect(await b.profile()).toBe(profile);
    expect(await other.profile()).not.toBe(profile);
    const staff = id(
      await directory(primary, "POST", "Groups", {
        schemas: [groupSchema],
        displayName: "suyori_admins",
        members: [{ value: alice }],
      }),
    );
    await b.roles(["member", "operator"]);
    await a.roles(["member", "operator"]);
    await other.roles(["member"]);
    await directory(peer, "PATCH", "Groups/" + staff, replace("members", []));
    await a.roles(["member"]);
    await b.roles(["member"]);
    await a.save("alice");
    await other.save("bob");
    remember(alice, profile);

    await directory(peer, "PATCH", "Users/" + alice, replace("active", false));
    // No retries, refresh, sign-out or delay between the change and these RPCs.
    await a.denied();
    await b.denied();
    await other.roles(["member"]);
  } finally {
    await Promise.all([a.close(), b.close(), other.close()]);
  }
});

test("Directory state survives restart and deletion revokes the new session without affecting the other viewer", async ({
  browser,
}) => {
  const { user, profile } = recall();
  const resource = "Users/" + user;
  const old = await session(browser, "alice", primary, "alice");
  const other = await session(browser, "bob", peer, "bob");
  try {
    await old.denied();
    await other.roles(["member"]);
    const current = await directory(primary, "GET", resource);
    expect(current.active).toBe(false);
    expect(current.groups?.map((group) => group.display)).toEqual([
      "suyori_users",
    ]);
    await directory(primary, "PATCH", resource, replace("active", true));
    await old.denied();

    const fresh = await session(browser, "alice", peer);
    try {
      await fresh.roles(["member"]);
      expect(await fresh.profile()).toBe(profile);
      await directory(primary, "DELETE", resource);
      await fresh.denied();
      await directory(peer, "GET", resource, undefined, 404);
      await other.roles(["member"]);
      expect((await directory(peer, "GET", "Users")).totalResults).toBe(1);
    } finally {
      await fresh.close();
    }
  } finally {
    await Promise.all([old.close(), other.close()]);
  }
});
