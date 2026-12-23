#!/usr/bin/env python3
"""Verify invented out-of-tree plugins work end-to-end across Core, Relay, and stock Web Nginx."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

WEB = os.environ["SUYORI_WEB_URL"]
SYNTHETIC = os.environ["SUYORI_SYNTHETIC_URL"]
TOKEN = os.environ["SUYORI_OPS_TOKEN"]
PROFILE_ID = os.environ["SUYORI_PROFILE_ID"]
MEDIA_FILE = Path(os.environ["SUYORI_MEDIA_FILE"])


def rpc(method: str, payload: dict) -> dict:
    req = urllib.request.Request(
        f"{WEB}/suyori.api.v1.{method}",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "Authorization": f"Bearer {TOKEN}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            assert resp.status == 200, f"{method} returned {resp.status}"
            return json.loads(resp.read())
    except urllib.error.HTTPError as err:
        body = err.read().decode("utf-8", errors="replace")
        raise AssertionError(f"{method} failed HTTP {err.code}: {body}") from err


def http_get(url: str, headers: dict[str, str] | None = None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def decode_and_verify_frames(blob: bytes) -> None:
    probe = json.loads(
        subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_streams", "-of", "json", "pipe:0"],
            input=blob,
            timeout=20,
        )
    )
    codecs = {s["codec_name"] for s in probe["streams"]}
    assert {"h264", "aac"} <= codecs, f"unexpected codecs: {codecs}"
    pixels = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            "pipe:0",
            "-ss",
            "1.0",
            "-an",
            "-frames:v",
            "2",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
        ],
        input=blob,
        timeout=20,
    )
    frame = 320 * 240
    assert len(pixels) == 2 * frame
    assert len(set(pixels[:frame])) > 16 and pixels[:frame] != pixels[frame:]


def main() -> None:
    # 0. Verify stock client-web Nginx exposes zero /plugins/ routes.
    st_plug, _ = http_get(f"{WEB}/plugins/epsilon_stream/epsilon/starlight.mp4")
    assert st_plug == 404, f"expected 404 on /plugins/ route, got {st_plug}"

    # 1. Wait until Core's plugin prober has discovered `acme_tracker`, then link via real OAuth flow.
    deadline = time.monotonic() + 30.0
    while True:
        prof = rpc("ProfileService/ListProfiles", {})
        trackers = [t.get("pluginId") for t in prof.get("availableTrackers", [])]
        if "acme_tracker" in trackers:
            break
        if time.monotonic() >= deadline:
            raise AssertionError(f"acme_tracker never appeared in availableTrackers: {prof}")
        time.sleep(0.5)

    redirect_uri = "http://127.0.0.1:8080/auth/tracker/callback"
    started = rpc(
        "ProfileService/StartProfileTrackerOAuth",
        {
            "profileId": PROFILE_ID,
            "pluginId": "acme_tracker",
            "redirectUri": redirect_uri,
        },
    )
    assert "acme.invalid" in started["authorizationUrl"]
    state_param = started["state"]
    linked = rpc(
        "ProfileService/CompleteProfileTrackerOAuth",
        {
            "profileId": PROFILE_ID,
            "pluginId": "acme_tracker",
            "code": "synthetic-code-1",
            "state": state_param,
            "redirectUri": redirect_uri,
        },
    )
    assert linked["link"]["pluginId"] == "acme_tracker"
    assert linked["link"]["accountHandle"] == "acme_viewer"
    print("PASS [1/6] Linked invented tracker `acme_tracker` via real OAuth flow", flush=True)

    # 2. Trigger library sync: pulls `acme_id=42` from acme_tracker and enriches from `beta_meta`.
    rpc("LibraryService/TriggerLibrarySync", {"profileId": PROFILE_ID})
    lib = rpc(
        "LibraryService/ListLibraryEntries",
        {"profileId": PROFILE_ID, "domain": "MEDIA_DOMAIN_SHOW", "includeMedia": True},
    )
    assert len(lib.get("entries", [])) == 1, f"unexpected library entries: {lib}"
    entry = lib["entries"][0]
    media_id = entry["media"]["canonicalId"]
    media_resp = rpc("MediaService/GetMedia", {"profileId": PROFILE_ID, "canonicalMediaId": media_id})
    titles = [t["value"] for t in media_resp["media"]["metadata"]["titles"]]
    assert "Starlight Chronicles" in titles, f"missing Starlight Chronicles in {titles}"
    ep_id = media_resp["episodes"][0]["episodeRef"]["canonicalEpisodeId"]
    print("PASS [2/6] Pulled `acme_id=42` from `acme_tracker` and enriched via `beta_meta`", flush=True)

    # 3. Push library mutation back to `acme_tracker` (verifying invented namespace `acme_id` round-trip).
    rpc(
        "LibraryService/UpdateLibraryEntry",
        {
            "profileId": PROFILE_ID,
            "canonicalMediaId": media_id,
            "status": "WATCH_STATUS_WATCHING",
            "progressCount": 2,
            "scoreNormalized": 90,
            "notes": "updated-via-synthetic-e2e",
        },
    )
    deadline = time.monotonic() + 20.0
    while True:
        _, stats_raw = http_get(f"{SYNTHETIC}/admin/stats")
        stats = json.loads(stats_raw)
        if any(
            item.get("provider") == "acme_id" and item.get("value") == "42"
            for item in stats["acme_pushed_ids"]
        ):
            break
        if time.monotonic() >= deadline:
            raise AssertionError(f"expected acme_id=42 push, got {stats['acme_pushed_ids']}")
        time.sleep(0.5)
    print("PASS [3/6] Pushed updated progress to `acme_tracker` with invented namespace `acme_id`", flush=True)

    # 4. Evaluate SmartView powered by `gamma_rec` (seeded by `beta_id=700`, returns `Nebula Echoes`).
    view = rpc(
        "ViewService/EvaluateSmartView",
        {"profileId": PROFILE_ID, "viewId": "gamma_picks"},
    )
    rec_titles = [
        t["value"]
        for item in view.get("items", [])
        for t in item.get("metadata", {}).get("titles", [])
    ]
    assert "Nebula Echoes" in rec_titles, f"expected Nebula Echoes from gamma_rec, got {rec_titles}"
    print("PASS [4/6] Evaluated `gamma_rec` recommendation SmartView -> `Nebula Echoes`", flush=True)

    # 5. Resolve playback via `epsilon_stream` + `delta_sub` (`custom_hash_64`) through `media-relay` + stock Nginx!
    resolved = rpc(
        "PlaybackService/ResolvePlayback",
        {
            "profileId": PROFILE_ID,
            "canonicalMediaId": media_id,
            "canonicalEpisodeId": ep_id,
            "client": {
                "platform": "web",
                "playerEngine": "webgpu-player",
                "directContainers": ["mp4", "mkv", "webm"],
                "videoCodecs": ["h264", "hevc", "av1"],
                "audioCodecs": ["aac", "opus", "flac"],
                "subtitleFormats": ["srt", "ass", "webvtt"],
                "supportsChapters": True,
                "supportsEmbeddedFonts": True,
                "supportsWebgpu": True,
                "supportsToneMapping": True,
                "hdrProfiles": ["HDR_PROFILE_SDR"],
                "maxHeight": 1080,
            },
        },
    )
    raw_json = json.dumps(resolved)
    assert "synthetic-providers" not in raw_json and "4406" not in raw_json
    stream = resolved["primaryStream"]
    assert stream["deliveryMode"] == "DELIVERY_MODE_DIRECT_STREAM"
    assert stream["streamUrl"].startswith("/media/streams/v1.")
    sid = stream["sessionId"]

    # Verify delta_sub received `custom_hash_64` from epsilon_stream and delivered subtitle through /media/assets/!
    _, stats_raw = http_get(f"{SYNTHETIC}/admin/stats")
    stats = json.loads(stats_raw)
    assert stats["epsilon_stat_calls"] >= 1
    assert any(
        str(h.get("custom_hash_64", "")).lower() == "deadbeefcafebabe"
        for h in stats["delta_sub_hashes"]
    ), f"delta_sub did not receive custom_hash_64: {stats['delta_sub_hashes']}"
    delta_tracks = [s for s in resolved.get("subtitles", []) if s.get("sourcePluginId") == "delta_sub"]
    assert delta_tracks, f"missing delta_sub subtitle track in {resolved}"
    assert not delta_tracks[0].get("url"), f"provider subtitle must not leak upstream URL: {delta_tracks[0]}"
    fetched_sub = rpc(
        "PlaybackService/FetchSubtitle",
        {
            "profileId": PROFILE_ID,
            "trackId": delta_tracks[0]["trackId"],
            "sourcePluginId": "delta_sub",
        },
    )
    sub_bytes = base64.b64decode(fetched_sub["payload"])
    assert b"Synthetic Delta Caption" in sub_bytes, f"unexpected subtitle payload: {sub_bytes!r}"
    print("PASS [5/6] Verified `custom_hash_64` subtitle lookup & server-mediated `FetchSubtitle` delivery", flush=True)

    # 6. Stream media via stock client-web `/media/streams/` -> media-relay -> epsilon_stream, decode frames, then revoke!
    expected_bytes = MEDIA_FILE.read_bytes()
    st_rng, rng_bytes = http_get(f"{WEB}{stream['streamUrl']}", {"Range": "bytes=0-4095"})
    assert st_rng == 206 and rng_bytes == expected_bytes[:4096]
    st_full, full_bytes = http_get(f"{WEB}{stream['streamUrl']}")
    assert st_full == 200 and full_bytes == expected_bytes
    decode_and_verify_frames(full_bytes)

    _, stats_raw = http_get(f"{SYNTHETIC}/admin/stats")
    assert json.loads(stats_raw)["epsilon_media_fetches"] >= 2

    stopped = rpc(
        "PlaybackService/StopPlaybackSession",
        {"profileId": PROFILE_ID, "playbackSessionId": sid},
    )
    assert stopped.get("released") is True
    st_rev, _ = http_get(f"{WEB}{stream['streamUrl']}")
    assert st_rev == 410, f"expected 410 Gone after stop for {stream['streamUrl']}, got {st_rev}"
    print("PASS [6/6] Streamed `epsilon_stream` via `/media/`, decoded real frames, and verified 410 revocation", flush=True)


if __name__ == "__main__":
    main()
