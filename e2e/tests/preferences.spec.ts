import { expect, test } from "@playwright/test";
import { openUser, rpc } from "./ecosystem";

type Profile = {
  profileId: string;
  playbackPreferences?: { streamSelectionMode?: string };
};

test("Only the owner can change default playback to explicit selection", async ({
  browser,
}) => {
  const owner = await openUser(browser, "alice", true, {
    suppressBackgroundPrewarm: true,
  });
  const other = await openUser(browser, "bob", true, {
    suppressBackgroundPrewarm: true,
  });
  try {
    const { profileId, request } = owner;
    const { profiles } = await rpc<{ profiles: Profile[] }>(
      request,
      "ProfileService/ListProfiles",
      {},
    );
    expect(
      profiles.find((p) => p.profileId === profileId)?.playbackPreferences
        ?.streamSelectionMode,
    ).toBe("STREAM_SELECTION_MODE_AUTO_BEST");
    const body = {
      profileId,
      playbackPreferences: {
        streamSelectionMode: "STREAM_SELECTION_MODE_ALWAYS_CHOOSE",
      },
    };
    const denied = await other.request.post(
      "https://client-web:8443/suyori.api.v1.ProfileService/UpdateProfile",
      { data: body },
    );
    expect([403, 404]).toContain(denied.status());
    const result = await rpc<{ profile: Profile }>(
      request,
      "ProfileService/UpdateProfile",
      body,
    );
    expect(result.profile.playbackPreferences).toMatchObject(
      body.playbackPreferences,
    );
  } finally {
    await owner.context.close();
    await other.context.close();
  }
});
