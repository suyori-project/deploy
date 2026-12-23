"""Only public client requests can open playback. Observe actual article and IPC traffic."""

from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from uuid import UUID, uuid4

from shared import WEB, actor, decode, fetch, media_url, plugin, rpc, status

PEER = "https://client-peer:8443"
CLIENT = {
    "platform": "web",
    "playerEngine": "html5",
    "directContainers": ["mp4", "mkv"],
    "videoCodecs": ["h264", "hevc"],
    "audioCodecs": ["aac", "truehd", "eac3"],
    "subtitleFormats": ["ass", "webvtt"],
    "supportsChapters": True,
    "supportsEmbeddedFonts": True,
    "hdrProfiles": ["HDR_PROFILE_SDR", "HDR_PROFILE_HDR10"],
    "maxHeight": 2160,
}


def episode(token, profile):
    inventory = rpc(
        token,
        "LibraryService/ListLibraryEntries",
        {
            "profileId": profile,
            "domain": "MEDIA_DOMAIN_ANIME",
            "includeMedia": True,
        },
    )
    (entry,) = inventory["entries"]
    (item,) = inventory["media"]
    mid = entry["media"]["canonicalId"]
    assert mid == item["ref"]["canonicalId"]
    ref = {"profileId": profile, "canonicalMediaId": mid}
    details = rpc(token, "MediaService/GetMedia", ref)
    (target,) = [
        e["episodeRef"]
        for e in details["episodes"]
        if e["episodeRef"].get("kind") == "EPISODE_KIND_REGULAR"
        and e["episodeRef"].get("episodeNumber") == 2
    ]
    return {**ref, "canonicalEpisodeId": target["canonicalEpisodeId"]}


def resources(active):
    health = plugin("source_nntp")
    assert health["state"] == "HEALTH_STATE_HEALTHY"
    fields = health["details"]
    assert fields["tls"] == "true" and int(fields["active_sessions"]) == active
    assert (int(fields["index_bytes"]) > 0) == bool(active)


@contextmanager
def playback(token, profile):
    req = episode(token, profile)
    result = rpc(token, "PlaybackService/ResolvePlayback", {**req, "client": CLIENT})
    stream = result["primaryStream"]
    session = stream["sessionId"]
    stop = {"profileId": profile, "playbackSessionId": session}
    try:
        assert UUID(session).int and not stream.get("requiredHeaders")
        url = media_url(stream["streamUrl"], "source_nntp/streams")
        resources(1)
        yield {**req, **stop}, url
    finally:
        assert rpc(token, "PlaybackService/StopPlaybackSession", stop, origin=PEER)[
            "released"
        ]
    revoked = fetch(url, status=None)
    assert revoked.status_code in (401, 403, 404, 410), f"expected revoked status, got {revoked.status_code}"
    resources(0)


def report(token, ref, position, paused=False, age=0, code=200):
    recorded = datetime.now(UTC) - timedelta(seconds=age)
    return rpc(
        token,
        "PlaybackService/ReportPlaybackProgress",
        {
            **ref,
            "positionSeconds": position,
            "durationSeconds": 16,
            "paused": paused,
            "idempotencyKey": str(uuid4()),
            "recordedAt": recorded.isoformat(),
        },
        status=code,
    )


def verify_media(url, before):
    news = status()["news"]
    print(
        "Article counts before ranges",
        news["downloads"],
        news["probes"],
        news["articles"],
        flush=True,
    )
    assert news["downloads"] == before["downloads"] + 1
    assert news["probes"] > before["probes"] and news["invalid"] == 0
    size = news["size"]
    fetch(
        WEB + "/plugins/source_nntp/suyori.plugin.v1.PluginService/HealthCheck",
        404,
        "POST",
        json={},
    )
    fetch(WEB + "/media/streams/invalid-ticket", 401)
    fetch(url + "x", 401)
    head = fetch(url, method="HEAD")
    assert (
        int(head.headers["Content-Length"]) == size
        and head.headers["Accept-Ranges"] == "bytes"
    )
    invalid = fetch(url, 416, headers={"Range": f"bytes={size}-"})
    assert invalid.headers["Content-Range"] == f"bytes */{size}"
    assert status()["news"]["articles"] == news["articles"]
    start = size // 2 - 500
    part = fetch(url, 206, headers={"Range": f"bytes={start}-{start + 999}"})
    assert part.headers["Content-Range"] == f"bytes {start}-{start + 999}/{size}"
    blob = fetch(url, 206, headers={"Range": "bytes=0-"}).content
    assert len(blob) == size and sha256(blob).hexdigest() == news["sha256"]
    assert part.content == blob[start : start + 1000]
    after = status()["news"]
    assert not after["invalid"] and after["articles"] >= news["articles"] + 6
    decode(blob)
    print(
        "Verified one NZB, cross-article HTTP 206, complete hash, seek and changing H.264 frames"
    )


def check(phase):
    token, profile = actor("alice")
    resources(0)
    if phase == "news-idle":
        from presence import idle

        idle(token, profile)
    elif phase == "news-revoke":
        from presence import revoke_during_playback

        revoke_during_playback(token, profile)
    elif phase in ("news-share", "news-off"):
        from presence import exercise, revoked

        (exercise if phase == "news-share" else revoked)(token, profile)
    elif phase == "news":
        state = status()
        with playback(token, profile) as (ref, url):
            verify_media(url, state["news"])
            report(token, ref, 1)
        assert status()["discord"]["watching"] == state["discord"]["watching"] == 0
        print(
            "Verified default-off playback, stop via peer, revoked URL and zero session/index state"
        )
    elif phase == "news-missing":
        inventory = rpc(
            token,
            "LibraryService/ListLibraryEntries",
            {
                "profileId": profile,
                "domain": "MEDIA_DOMAIN_MOVIE",
                "includeMedia": True,
            },
        )
        movie = next(
            m
            for m in inventory["media"]
            if any(t["value"].startswith("Feature ") for t in m["metadata"]["titles"])
        )
        error = rpc(
            token,
            "PlaybackService/ResolvePlayback",
            {
                "profileId": profile,
                "canonicalMediaId": movie["ref"]["canonicalId"],
                "client": CLIENT,
            },
            status=404,
        )
        assert error["code"] == "not_found"
        resources(0)
        print("Confirmed unavailable library media failed closed")
    else:
        raise ValueError
