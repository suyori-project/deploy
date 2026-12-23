#!/usr/bin/env python3
"""Verify all 5 media-relay guarantees against 2 live Core + 2 live media-relay replicas."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

WEB_A = os.environ["SUYORI_WEB_A"]
WEB_B = os.environ["SUYORI_WEB_B"]
RELAY_A = os.environ["SUYORI_RELAY_A"]
RELAY_B = os.environ["SUYORI_RELAY_B"]
UPSTREAM = os.environ["SUYORI_UPSTREAM"]
TOKEN = os.environ["SUYORI_OPS_TOKEN"]
PROFILE_ID = os.environ["SUYORI_PROFILE_ID"]
MEDIA_ID = os.environ["SUYORI_MEDIA_ID"]
EP1_ID = os.environ["SUYORI_EP1_ID"]
EP2_ID = os.environ["SUYORI_EP2_ID"]
SMALL_FILE = Path(os.environ["SUYORI_SMALL_FILE"])
LARGE_FILE = Path(os.environ["SUYORI_LARGE_FILE"])
LARGE_SHA256 = os.environ["SUYORI_LARGE_SHA256"]
RELAY_CONTAINER = os.environ["SUYORI_RELAY_CONTAINER"]
CONTAINER_ENGINE = os.environ["SUYORI_CONTAINER_ENGINE"]

DIRECT_CLIENT = {
    "platform": "web",
    "playerEngine": "webgpu-player",
    "directContainers": ["mp4", "mkv", "webm"],
    "videoCodecs": ["h264", "hevc", "av1"],
    "audioCodecs": ["aac", "opus", "flac"],
    "subtitleFormats": ["ass", "webvtt"],
    "supportsChapters": True,
    "supportsEmbeddedFonts": True,
    "supportsWebgpu": True,
    "supportsToneMapping": True,
    "hdrProfiles": ["HDR_PROFILE_SDR"],
    "maxHeight": 2160,
}


def rpc(origin: str, method: str, payload: dict) -> dict:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{origin}/suyori.api.v1.{method}",
        data=body,
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "Authorization": f"Bearer {TOKEN}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        assert resp.status == 200, f"{method} returned {resp.status}"
        return json.loads(resp.read())


def http_get(url: str, headers: dict[str, str] | None = None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def metric_sum(relay_url: str, metric_prefix: str) -> float:
    status, raw = http_get(f"{relay_url}/metrics")
    assert status == 200, f"metrics returned {status}"
    total = 0.0
    for line in raw.decode("utf-8").splitlines():
        if line.startswith("#") or not line.strip():
            continue
        if line.startswith(metric_prefix):
            # Exact metric name followed by space or label brace
            rest = line[len(metric_prefix) :]
            if rest.startswith(" ") or rest.startswith("{") or rest.startswith("_total"):
                total += float(line.rsplit(None, 1)[-1])
    return total


def container_rss_mib() -> float | None:
    try:
        pid = subprocess.check_output(
            [CONTAINER_ENGINE, "inspect", "--format", "{{.State.Pid}}", RELAY_CONTAINER],
            text=True,
            timeout=5,
        ).strip()
        if pid.isdigit() and int(pid) > 0:
            status_path = Path(f"/proc/{pid}/status")
            if status_path.is_file():
                for line in status_path.read_text(encoding="utf-8").splitlines():
                    if line.startswith("VmRSS:"):
                        kib = int(line.split()[1])
                        return kib / 1024.0
    except Exception:
        pass
    try:
        out = subprocess.check_output(
            [CONTAINER_ENGINE, "stats", "--no-stream", "--format", "{{.MemUsage}}", RELAY_CONTAINER],
            text=True,
            timeout=10,
        ).strip()
        used = out.split("/")[0].strip()
        if used.endswith("MiB"):
            return float(used[:-3])
        if used.endswith("KiB"):
            return float(used[:-3]) / 1024.0
        if used.endswith("GiB"):
            return float(used[:-3]) * 1024.0
    except Exception:
        pass
    return None


def main() -> None:
    small_bytes = SMALL_FILE.read_bytes()

    # Verify /plugins/ route is completely removed from both web gateways.
    for web in (WEB_A, WEB_B):
        st, _ = http_get(f"{web}/plugins/storage_local/files/test")
        assert st == 404, f"expected 404 on /plugins/ at {web}, got {st}"

    # 1. Horizontal 2-replica scaling: resolve on Core A, stream same ticket via Relay A AND Relay B.
    resolved = rpc(
        WEB_A,
        "PlaybackService/ResolvePlayback",
        {
            "profileId": PROFILE_ID,
            "canonicalMediaId": MEDIA_ID,
            "canonicalEpisodeId": EP1_ID,
            "client": DIRECT_CLIENT,
        },
    )
    raw_resolved = json.dumps(resolved)
    assert "plugin-runner" not in raw_resolved and "relay-upstream" not in raw_resolved
    stream = resolved["primaryStream"]
    assert stream["deliveryMode"] == "DELIVERY_MODE_DIRECT_STREAM"
    assert stream["streamUrl"].startswith("/media/streams/v1.")
    assert not stream.get("requiredHeaders")
    sid = stream["sessionId"]
    ticket_path = stream["streamUrl"]

    st_a, chunk_a = http_get(f"{WEB_A}{ticket_path}", {"Range": "bytes=0-4095"})
    assert st_a == 206 and chunk_a == small_bytes[:4096], f"replica A mismatch: {st_a} len={len(chunk_a)}"
    st_b, chunk_b = http_get(f"{WEB_B}{ticket_path}", {"Range": "bytes=4096-8191"})
    assert st_b == 206 and chunk_b == small_bytes[4096:8192], f"replica B mismatch: {st_b} len={len(chunk_b)}"
    print("PASS [1/5] Horizontal 2-replica scaling: same ticket served byte-exact by both replicas", flush=True)

    # 2. Zero per-range Core RPCs on hot path (grant cache hit on 25 consecutive ranges).
    misses_before = metric_sum(RELAY_A, "suyori_media_relay_grant_cache_misses")
    hits_before = metric_sum(RELAY_A, "suyori_media_relay_grant_cache_hits")
    for idx in range(25):
        start = (idx * 512) % max(1, len(small_bytes) - 1024)
        end = start + 511
        st, part = http_get(f"{WEB_A}{ticket_path}", {"Range": f"bytes={start}-{end}"})
        assert st == 206 and part == small_bytes[start : end + 1]
    misses_after = metric_sum(RELAY_A, "suyori_media_relay_grant_cache_misses")
    hits_after = metric_sum(RELAY_A, "suyori_media_relay_grant_cache_hits")
    assert misses_after == misses_before, f"expected 0 Core RPCs on hot path, got {misses_after - misses_before}"
    assert hits_after - hits_before >= 25, f"expected >=25 cache hits, got {hits_after - hits_before}"
    print(
        f"PASS [2/5] Zero per-range Core RPCs: 25 ranges -> {int(hits_after - hits_before)} cache hits, 0 misses",
        flush=True,
    )

    # 3. Transparent upstream URL renewal on upstream 403/expiry.
    renewals_before = metric_sum(RELAY_A, "suyori_media_relay_grant_renewals")
    arm_req = urllib.request.Request(f"{UPSTREAM}/admin/arm-expiry", data=b"{}", method="POST")
    with urllib.request.urlopen(arm_req, timeout=10) as arm_resp:
        assert arm_resp.status == 200
    st_r, part_r = http_get(f"{WEB_A}{ticket_path}", {"Range": "bytes=1024-3071"})
    assert st_r == 206 and part_r == small_bytes[1024:3072], f"renewal failed: status={st_r}"
    _, stats_raw = http_get(f"{UPSTREAM}/admin/stats")
    gate_stats = json.loads(stats_raw)
    assert gate_stats["rejected403"] == 1, f"expected 1 upstream 403, got {gate_stats}"
    renewals_after = metric_sum(RELAY_A, "suyori_media_relay_grant_renewals")
    assert renewals_after >= renewals_before + 1, f"expected renewal metric bump: {renewals_before} -> {renewals_after}"
    print(
        f"PASS [3/5] Transparent upstream 403 renewal: client saw HTTP 206, renewals={int(renewals_after)}",
        flush=True,
    )

    # 4. Instant cross-replica revocation on stop (stop on Core B, verify BOTH Relay A & Relay B reject).
    rev_a_before = metric_sum(RELAY_A, "suyori_media_relay_revocations")
    rev_b_before = metric_sum(RELAY_B, "suyori_media_relay_revocations")
    stopped = rpc(
        WEB_B,
        "PlaybackService/StopPlaybackSession",
        {"profileId": PROFILE_ID, "playbackSessionId": sid},
    )
    assert stopped.get("released") is True

    deadline = time.monotonic() + 3.0
    while True:
        st_rev_a, _ = http_get(f"{WEB_A}{ticket_path}", {"Range": "bytes=0-1023"})
        st_rev_b, _ = http_get(f"{WEB_B}{ticket_path}", {"Range": "bytes=0-1023"})
        if st_rev_a == 410 and st_rev_b == 410:
            break
        if time.monotonic() >= deadline:
            raise AssertionError(f"cross-replica revocation timed out: A={st_rev_a}, B={st_rev_b}")
        time.sleep(0.1)
    assert metric_sum(RELAY_A, "suyori_media_relay_revocations") > rev_a_before
    assert metric_sum(RELAY_B, "suyori_media_relay_revocations") > rev_b_before
    print("PASS [4/5] Instant cross-replica revocation: both replicas returned 410 Gone", flush=True)

    # 5. Bounded memory under large-file (128 MiB) streaming.
    large_size = LARGE_FILE.stat().st_size
    assert large_size >= 128 * 1024 * 1024
    large_resolved = rpc(
        WEB_A,
        "PlaybackService/ResolvePlayback",
        {
            "profileId": PROFILE_ID,
            "canonicalMediaId": MEDIA_ID,
            "canonicalEpisodeId": EP2_ID,
            "client": DIRECT_CLIENT,
        },
    )
    large_stream = large_resolved["primaryStream"]
    large_sid = large_stream["sessionId"]
    large_path = large_stream["streamUrl"]
    assert large_path.startswith("/media/streams/v1.")

    rss_before = container_rss_mib()
    peak_rss = rss_before or 0.0
    stop_sampling = threading.Event()

    def sampler():
        nonlocal peak_rss
        while not stop_sampling.is_set():
            sample = container_rss_mib()
            if sample is not None and sample > peak_rss:
                peak_rss = sample
            stop_sampling.wait(0.15)

    t = threading.Thread(target=sampler, daemon=True)
    t.start()
    try:
        parsed = urlsplit(WEB_A)
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=60)
        try:
            conn.request("GET", large_path)
            resp = conn.getresponse()
            assert resp.status == 200, f"large stream returned {resp.status}"
            hasher = hashlib.sha256()
            received = 0
            while True:
                buf = resp.read(65536)
                if not buf:
                    break
                hasher.update(buf)
                received += len(buf)
        finally:
            conn.close()
        assert received == large_size, f"received {received} != {large_size}"
        assert hasher.hexdigest() == LARGE_SHA256, "128 MiB streamed SHA-256 mismatch"
    finally:
        stop_sampling.set()
        t.join(timeout=5)
        rpc(
            WEB_A,
            "PlaybackService/StopPlaybackSession",
            {"profileId": PROFILE_ID, "playbackSessionId": large_sid},
        )

    assert peak_rss > 0, "failed to observe media-relay RSS"
    assert peak_rss < 64.0, f"media-relay RSS exceeded 64 MiB bound during 128 MiB stream: {peak_rss:.1f} MiB"
    print(
        f"PASS [5/5] Bounded memory under 128 MiB streaming: before={rss_before:.1f} MiB, peak={peak_rss:.1f} MiB (< 64 MiB)",
        flush=True,
    )


if __name__ == "__main__":
    main()
