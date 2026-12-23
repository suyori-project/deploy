import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const sdkPath = process.env.SUYORI_SDK_TS_DIST;
assert.ok(sdkPath, "SUYORI_SDK_TS_DIST is required");
const sdk = await import(pathToFileURL(sdkPath).href);

const publicUrl = process.env.SUYORI_PUBLIC_URL;
const opsUrl = process.env.SUYORI_OPS_URL;
const opsToken = process.env.SUYORI_OPS_TOKEN;
const memberToken = process.env.SUYORI_MEMBER_TOKEN;
const profileId = process.env.SUYORI_PROFILE_ID;
const mediaId = process.env.SUYORI_MEDIA_ID;

async function expectConnectError(promise, expectedCode) {
  let caught;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected ConnectError(${expectedCode}), got success`);
  assert.equal(caught.code, expectedCode, `expected ${expectedCode}, got ${caught.code}`);
}

async function verifyMode(format) {
  const anon = sdk.createSuyoriClient({ baseUrl: publicUrl, format });
  const providers = await anon.auth.listAuthProviders();
  assert.ok(
    (providers.providers ?? []).some((p) => p.pluginId === "identity_oidc"),
    `missing identity_oidc provider in ${format}`,
  );
  await expectConnectError(anon.profile.listProfiles(), "unauthenticated");

  const authed = sdk.createSuyoriClient({
    baseUrl: publicUrl,
    bearerToken: opsToken,
    format,
  });
  const profiles = await authed.profile.listProfiles();
  assert.ok(
    (profiles.profiles ?? []).some((p) => p.profileId === profileId),
    `missing seeded profile in ${format}`,
  );
  const library = await authed.library.listLibraryEntries({
    profileId,
    includeMedia: true,
  });
  assert.ok(
    (library.entries ?? []).some((e) => e.media?.canonicalId === mediaId),
    `missing seeded library entry in ${format}`,
  );

  const anonOps = sdk.createOpsClient({ baseUrl: opsUrl, format });
  await expectConnectError(anonOps.getSystemOverview(), "unauthenticated");

  const memberOps = sdk.createOpsClient({
    baseUrl: opsUrl,
    bearerToken: memberToken,
    format,
  });
  await expectConnectError(memberOps.getSystemOverview(), "permission_denied");

  const ops = sdk.createOpsClient({
    baseUrl: opsUrl,
    bearerToken: opsToken,
    format,
  });
  const overview = await ops.getSystemOverview();
  assert.ok(overview.serverVersion, `missing serverVersion in GetSystemOverview (${format})`);
  const plugins = await ops.listPluginStatuses();
  const ids = new Set((plugins.plugins ?? []).map((p) => p.manifest?.id));
  assert.ok(ids.has("identity_oidc") && ids.has("storage_local"), `missing plugins in ${format}`);
  const infra = await ops.getInfrastructureStatus();
  assert.ok((infra.backends ?? []).length >= 6, `expected >=6 backends in ${format}`);
  const cfg = await ops.getEffectiveConfig();
  assert.ok(cfg.redactedYaml, `missing redactedYaml in ${format}`);

  console.log(`PASS sdk-ts (${format}): Public API + OpsService RBAC verified`);
}

await verifyMode("json");
await verifyMode("proto");
