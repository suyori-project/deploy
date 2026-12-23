"""Trusted test origins and rendered frame checks. Never print grants or redirects."""

import json
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import requests

CA = "/run/ca.crt"
WEB = "https://client-web:8443"
DAV = "https://e2e-fixtures:4444"
JELLY = "https://e2e-fixtures:4445"


def actor(who):
    token = (Path("/grants") / who).read_text()
    profiles = rpc(token, "ProfileService/ListProfiles", {})["profiles"]
    profile = profiles[0]["profileId"]
    assert str(UUID(profile)) == profile
    return token, profile


def rpc(token, name, data, status=200, origin=WEB):
    reply = requests.post(
        origin + "/suyori.api.v1." + name,
        json=data,
        verify=CA,
        headers={"Authorization": "Bearer " + token, "Connect-Protocol-Version": "1"},
        timeout=30,
        allow_redirects=False,
    )
    if reply.status_code != status:
        print("Unexpected RPC result", name, reply.status_code, "expected", status)
        raise AssertionError
    return reply.json()


def fetch(url, status=200, method="GET", **kwargs):
    reply = requests.request(
        method, url, verify=CA, allow_redirects=False, timeout=15, **kwargs
    )
    if status is not None and reply.status_code != status:
        print("Unexpected", method, "status", reply.status_code, "expected", status)
        raise AssertionError
    return reply


def media_url(url, _mount="streams"):
    if url.startswith("/media/"):
        url = WEB + url
    parts = urlsplit(url)
    assert parts.scheme == "https" and parts.netloc == "client-web:8443"
    assert parts.path.startswith("/media/streams/") and len(parts.path) > len("/media/streams/")
    return url


def decode(blob):
    def command(args):
        return subprocess.run(
            args, input=blob, capture_output=True, check=True, timeout=20
        ).stdout

    probe = json.loads(
        command(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_streams",
                "-of",
                "json",
                "pipe:0",
            ]
        )
    )
    assert {s["codec_name"] for s in probe["streams"]} == {"h264", "aac"}
    pixels = command(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            "pipe:0",
            "-ss",
            "2.5",
            "-an",
            "-frames:v",
            "2",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
        ]
    )
    frame = 640 * 360
    assert len(pixels) == 2 * frame
    assert len(set(pixels[:frame])) > 32 and pixels[:frame] != pixels[frame:]


def play(stream, size):
    url = media_url(stream.headers["Location"])
    assert stream.status_code == 307 and not stream.content
    head = fetch(url, method="HEAD")
    assert int(head.headers["Content-Length"]) == size
    first = fetch(url, 206, headers={"Range": "bytes=9-1008"})
    assert first.headers["Content-Range"] == f"bytes 9-1008/{size}"
    movie = fetch(url, 206, headers={"Range": "bytes=0-"})
    assert len(movie.content) == size and first.content == movie.content[9:1009]
    decode(movie.content)


def status(action=None):
    url = "http://e2e-fixtures:4000/admin/interop"
    if action:
        return fetch(url, method="POST", params={"action": action}).json()
    return fetch(url).json()


def wait_for(condition, label, seconds=40):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        state = status()
        if condition(state):
            return state
        time.sleep(0.25)
    print("Timed out waiting for", label)
    print("Peer counters", state["news"], state["discord"])
    print("Delivery counters", state["webhook"])
    raise AssertionError


def plugin(mount, service="PluginService/HealthCheck", data=None, code=200):
    return fetch(
        f"http://plugin-runner:50051/plugins/{mount}/suyori.plugin.v1.{service}",
        code,
        "POST",
        headers={"Connect-Protocol-Version": "1"},
        json=data or {},
    ).json()
