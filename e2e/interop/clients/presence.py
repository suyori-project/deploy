"""Core publishes only current, consented activity to the bound Unix socket."""

import time

from playback import playback, report
from shared import actor, plugin, rpc, status, wait_for


def counts():
    c = status()["discord"]
    assert not c["invalid"]
    return c


def changed(before, key, active):
    now = wait_for(
        lambda s: s["discord"][key] > before[key] and s["discord"]["active"] == active,
        "Discord " + key,
    )["discord"]
    assert not now["invalid"]
    return now


def quiet(before):
    # Observe several dispatch ticks so a pending activity cannot pass unnoticed.
    until = time.monotonic() + 1.5
    while True:
        now = counts()
        for key in ("watching", "paused", "active"):
            assert now[key] == before[key]
        if time.monotonic() >= until:
            return
        time.sleep(0.2)


def exercise(token, profile):
    other, _ = actor("bob")
    before = counts()
    with playback(token, profile) as (ref, _):
        report(other, ref, 1, code=403)
        report(token, ref, 1, age=90)
        quiet(before)
        report(token, ref, 2)
        watching = changed(before, "watching", 1)
        report(token, ref, 3, paused=True)
        paused = changed(watching, "paused", 1)
        report(token, ref, 4)
        resumed = changed(paused, "watching", 1)
    stopped = changed(resumed, "cleared", 0)
    report(token, ref, 4.5)
    quiet(stopped)
    print(
        "Verified stale, foreign and stopped progress cannot publish, live play/pause/resume/clear",
        flush=True,
    )

    with playback(token, profile) as (ref, _):
        status("discord-wrong-account")
        try:
            assert plugin("presence_discord")["state"] != "HEALTH_STATE_HEALTHY"
            report(token, ref, 5)
            changed(stopped, "wrongAccount", 0)
            quiet(stopped)
        finally:
            status("discord-ready")
        assert plugin("presence_discord")["state"] == "HEALTH_STATE_HEALTHY"
        report(token, ref, 6)
        restored = changed(stopped, "watching", 1)
        status("discord-disconnect-next")
        report(token, ref, 7, paused=True)
        wait_for(
            lambda s: s["discord"]["disconnected"] > restored["disconnected"],
            "disconnect",
        )
        resumed = changed(restored, "paused", 1)
    changed(resumed, "cleared", 0)
    print(
        "Verified wrong-account isolation, disconnect retry, presence recovery and stop"
    )


def revoke_during_playback(token, profile):
    opts = rpc(token, "ProfileService/ListProfiles", {})["profiles"][0][
        "playbackPreferences"
    ]
    assert opts["presencePluginId"] == "presence_discord"

    def save(value):
        result = rpc(
            token,
            "ProfileService/UpdatePlaybackPreferences",
            {
                "profileId": profile,
                "preferences": {**opts, "presencePluginId": value},
            },
        )["profile"]
        assert result["playbackPreferences"].get("presencePluginId", "") == value

    start = counts()
    with playback(token, profile) as (ref, _):
        report(token, ref, 8)
        active = changed(start, "watching", 1)
        save("")
        cleared = changed(active, "cleared", 0)
        report(token, ref, 9)
        quiet(cleared)
        save("presence_discord")
        quiet(cleared)
    print(
        "Verified revocation clears live activity and opting in never republishes past activity"
    )


def revoked(token, profile):
    before = counts()
    assert before["active"] == 0
    with playback(token, profile) as (ref, _):
        report(token, ref, 8)
        quiet(before)
    quiet(before)
    print("Verified revocation remains effective after reconnecting and playing again")


def idle(token, profile):
    before = counts()
    with playback(token, profile) as (ref, _):
        report(token, ref, 8)
        active = changed(before, "watching", 1)
        # No new progress. Core should clear at 90s plus the reaper lease,
        # before the plugin's independent 120s backstop.
        print("Waiting for Core to clear abandoned activity", flush=True)
        start = time.monotonic()
        expired = wait_for(
            lambda s: (
                s["discord"]["cleared"] > active["cleared"]
                and s["discord"]["active"] == 0
            ),
            "abandoned activity clear",
            115,
        )
        assert time.monotonic() - start >= 80
        assert not expired["discord"]["invalid"]
    print("Verified activity expiry without a stop request or clock changes")
