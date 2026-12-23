#!/usr/bin/env python3
"""Out-of-tree synthetic custom-provider ConnectRPC plugin set for modularity E2E.

Registers five invented plugins with invented namespaces and hash algorithms:
  - acme_tracker   (library, native namespace `acme_id`)
  - beta_meta      (metadata, native namespace `beta_id`, accepts `acme_id` + `beta_id`)
  - gamma_rec      (recommendation, seeds `beta_id`)
  - delta_sub      (subtitles, hash algorithm `custom_hash_64`)
  - epsilon_stream (storage, hash algorithm `custom_hash_64`, internal HTTP media)
"""

from __future__ import annotations

import base64
import json
import os
import signal
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

SDK_SRC = os.environ.get("SUYORI_SDK_PYTHON_SRC", "/sdk-python/src")
if SDK_SRC not in sys.path:
    sys.path.insert(0, SDK_SRC)

from suyori_sdk import (  # noqa: E402
    HealthReport,
    ManifestBuilder,
    MediaDomain,
    PluginCategory,
    PluginLifecycle,
    PluginManifest,
    PluginServer,
)

MEDIA_FILE = Path(os.environ.get("SYNTHETIC_MEDIA_FILE", "/media/starlight.mp4"))
MEDIA_URL = os.environ.get(
    "SYNTHETIC_MEDIA_URL", "http://synthetic-providers:4406/epsilon/starlight.mp4"
)

STATE_LOCK = threading.Lock()
STATE: dict[str, Any] = {
    "acme_progress": 1,
    "acme_notes": "initial-acme-note",
    "acme_pushed_ids": [],
    "gamma_seeds": [],
    "delta_sub_hashes": [],
    "delta_sub_fetches": 0,
    "epsilon_stat_calls": 0,
    "epsilon_media_fetches": 0,
}


class StaticLifecycle(PluginLifecycle):
    def __init__(self, plugin_id: str, name: str, categories: list[PluginCategory]) -> None:
        builder = ManifestBuilder(plugin_id, name, "1.1.0", "Apache-2.0")
        for cat in categories:
            builder = builder.category(cat)
        self._manifest = builder.domain(MediaDomain.SHOW).build()

    def manifest(self) -> PluginManifest:
        return self._manifest

    def health_check(self) -> HealthReport:
        return HealthReport.healthy(f"{self._manifest.id} ready")


def _show_700() -> dict[str, Any]:
    return {
        "domain": "MEDIA_DOMAIN_SHOW",
        "externalIds": [
            {"provider": "acme_id", "domain": "MEDIA_DOMAIN_SHOW", "value": "42", "confidence": 1.0},
            {"provider": "beta_id", "domain": "MEDIA_DOMAIN_SHOW", "value": "700", "confidence": 1.0},
        ],
        "releaseStatus": "RELEASE_STATUS_RELEASING",
        "titles": [{"language": "en", "value": "Starlight Chronicles"}],
        "synopses": [{"language": "en", "value": "Synthetic series proving zero provider knowledge."}],
        "totalEpisodes": 10,
        "runtimeSeconds": 1440,
    }


def _show_701() -> dict[str, Any]:
    return {
        "domain": "MEDIA_DOMAIN_SHOW",
        "externalIds": [
            {"provider": "beta_id", "domain": "MEDIA_DOMAIN_SHOW", "value": "701", "confidence": 1.0},
        ],
        "releaseStatus": "RELEASE_STATUS_FINISHED",
        "titles": [{"language": "en", "value": "Nebula Echoes"}],
        "synopses": [{"language": "en", "value": "Recommended synthetic series from gamma_rec."}],
        "totalEpisodes": 8,
        "runtimeSeconds": 1320,
    }


def _lookup_meta(ext: dict[str, Any]) -> dict[str, Any] | None:
    key = (ext.get("provider"), ext.get("value"))
    if key in {("acme_id", "42"), ("beta_id", "700")}:
        return _show_700()
    if key == ("beta_id", "701"):
        return _show_701()
    return None


def build_acme_tracker(port: int) -> PluginServer:
    srv = PluginServer(
        StaticLifecycle("acme_tracker", "Acme Fictional Tracker", [PluginCategory.LIBRARY]),
        host="0.0.0.0",
        port=port,
    )
    svc = "suyori.plugin.v1.LibraryPluginService"

    srv.register_rpc(
        svc,
        "GetLibraryCapabilities",
        lambda _req: {
            "capabilities": {
                "supportedDomains": ["MEDIA_DOMAIN_SHOW"],
                "supportedStatuses": ["WATCH_STATUS_WATCHING", "WATCH_STATUS_COMPLETED"],
                "supportsPull": True,
                "supportsPush": True,
                "supportsDelete": True,
                "supportsNotes": True,
                "supportsOauthLinking": True,
                "scoreMax": 100,
                "scoreStep": 1.0,
                "nativeIdProvider": "acme_id",
                "supportedIdProviders": ["acme_id", "beta_id"],
            }
        },
    )

    def list_remote_delta(_req: dict[str, Any]) -> dict[str, Any]:
        with STATE_LOCK:
            progress = STATE["acme_progress"]
            notes = STATE["acme_notes"]
        return {
            "upserted": [
                {
                    "externalId": {
                        "provider": "acme_id",
                        "domain": "MEDIA_DOMAIN_SHOW",
                        "value": "42",
                        "confidence": 1.0,
                    },
                    "status": "WATCH_STATUS_WATCHING",
                    "progressCount": progress,
                    "scoreNormalized": 85,
                    "notes": notes,
                    "remoteEntryId": "acme-entry-42",
                }
            ],
            "isFullSnapshot": True,
            "nextCursor": "acme-v1",
        }

    def upsert_remote_entries(req: dict[str, Any]) -> dict[str, Any]:
        entries = req.get("entries", [])
        with STATE_LOCK:
            for entry in entries:
                ext = entry.get("externalId")
                if isinstance(ext, dict):
                    STATE["acme_pushed_ids"].append(
                        {"provider": ext.get("provider"), "value": ext.get("value")}
                    )
                if "progressCount" in entry:
                    STATE["acme_progress"] = int(entry["progressCount"])
                if "notes" in entry:
                    STATE["acme_notes"] = str(entry["notes"])
        return {"saved": entries}

    srv.register_rpc(svc, "ListRemoteDelta", list_remote_delta)
    srv.register_rpc(svc, "ListRemoteEntries", lambda req: {"entries": list_remote_delta(req)["upserted"]})
    srv.register_rpc(svc, "UpsertRemoteEntries", upsert_remote_entries)
    srv.register_rpc(svc, "DeleteRemoteEntries", lambda _req: {})
    srv.register_rpc(
        svc,
        "StartTrackerOAuth",
        lambda req: {
            "authorizationUrl": f"https://acme.invalid/oauth/authorize?state={req.get('state', '')}",
            "flowContext": base64.b64encode(b"acme-flow-ctx").decode("ascii"),
        },
    )
    srv.register_rpc(
        svc,
        "ExchangeTrackerOAuth",
        lambda _req: {
            "auth": {
                "accountHandle": "acme_viewer",
                "accessToken": "acme-synthetic-access-token",
                "refreshToken": "acme-synthetic-refresh-token",
            }
        },
    )
    return srv


def build_beta_meta(port: int) -> PluginServer:
    srv = PluginServer(
        StaticLifecycle("beta_meta", "Beta Fictional Metadata", [PluginCategory.METADATA]),
        host="0.0.0.0",
        port=port,
    )
    svc = "suyori.plugin.v1.MetadataPluginService"

    srv.register_rpc(
        svc,
        "GetMetadataCapabilities",
        lambda _req: {
            "capabilities": {
                "supportedDomains": ["MEDIA_DOMAIN_SHOW"],
                "nativeIdProvider": "beta_id",
                "supportedIdProviders": ["acme_id", "beta_id"],
                "supportsEpisodes": True,
                "maxBatchSize": 50,
            }
        },
    )
    srv.register_rpc(
        svc,
        "GetMediaMetadata",
        lambda req: {"metadata": _lookup_meta(req.get("externalId", {})) or _show_700()},
    )
    srv.register_rpc(
        svc,
        "BatchGetMediaMetadata",
        lambda req: {
            "items": [
                item
                for ext in req.get("externalIds", [])
                if (item := _lookup_meta(ext)) is not None
            ]
        },
    )
    srv.register_rpc(
        svc,
        "GetEpisodesMetadata",
        lambda req: {
            "episodes": (
                [
                    {
                        "episodeRef": {
                            "kind": "EPISODE_KIND_REGULAR",
                            "seasonNumber": 1,
                            "episodeNumber": 1,
                            "externalIds": [
                                {
                                    "provider": "beta_ep",
                                    "domain": "MEDIA_DOMAIN_SHOW",
                                    "value": "ep-700-1",
                                    "confidence": 1.0,
                                    "globallyUniqueEpisodeId": True,
                                }
                            ],
                        },
                        "titles": [{"language": "en", "value": "First Horizon"}],
                        "runtimeSeconds": 1440,
                    }
                ]
                if req.get("externalId", {}).get("value") in {"700", "42"}
                else []
            )
        },
    )
    srv.register_rpc(
        svc,
        "SearchMediaMetadata",
        lambda _req: {"items": [_show_700(), _show_701()]},
    )
    return srv


def build_gamma_rec(port: int) -> PluginServer:
    srv = PluginServer(
        StaticLifecycle("gamma_rec", "Gamma Fictional Recommendations", [PluginCategory.RECOMMENDATION]),
        host="0.0.0.0",
        port=port,
    )
    svc = "suyori.plugin.v1.RecommendationPluginService"

    srv.register_rpc(
        svc,
        "GetRecommendationCapabilities",
        lambda _req: {
            "capabilities": {
                "supportedDomains": ["MEDIA_DOMAIN_SHOW"],
                "supportsSeedMedia": True,
                "supportsProfileHistory": True,
                "supportedSeedIdProviders": ["beta_id"],
            }
        },
    )

    def get_recommendations(req: dict[str, Any]) -> dict[str, Any]:
        with STATE_LOCK:
            STATE["gamma_seeds"].extend(req.get("seeds", []))
        return {
            "recommendations": [
                {
                    "externalId": {
                        "provider": "beta_id",
                        "domain": "MEDIA_DOMAIN_SHOW",
                        "value": "701",
                        "confidence": 1.0,
                    }
                }
            ]
        }

    srv.register_rpc(svc, "GetRecommendations", get_recommendations)
    return srv


def build_delta_sub(port: int) -> PluginServer:
    srv = PluginServer(
        StaticLifecycle("delta_sub", "Delta Fictional Subtitles", [PluginCategory.SUBTITLES]),
        host="0.0.0.0",
        port=port,
    )
    svc = "suyori.plugin.v1.SubtitlesPluginService"

    srv.register_rpc(
        svc,
        "GetSubtitleCapabilities",
        lambda _req: {
            "capabilities": {
                "supportsFileHashSearch": True,
                "supportedHashAlgorithms": ["custom_hash_64"],
            }
        },
    )

    def search_subtitles(req: dict[str, Any]) -> dict[str, Any]:
        with STATE_LOCK:
            STATE["delta_sub_hashes"].append(dict(req.get("fileHashes", {})))
        return {
            "tracks": [
                {
                    "trackId": "delta-sub-1",
                    "label": "English (Delta Synthetic)",
                    "language": "en",
                    "format": "srt",
                }
            ]
        }

    def fetch_subtitle(_req: dict[str, Any]) -> dict[str, Any]:
        with STATE_LOCK:
            STATE["delta_sub_fetches"] += 1
        srt = b"1\n00:00:00,100 --> 00:00:03,800\nSynthetic Delta Caption\n"
        return {
            "format": "srt",
            "contentType": "text/plain; charset=utf-8",
            "payload": base64.b64encode(srt).decode("ascii"),
        }

    srv.register_rpc(svc, "SearchSubtitles", search_subtitles)
    srv.register_rpc(svc, "FetchSubtitle", fetch_subtitle)
    return srv


def build_epsilon_stream(port: int) -> PluginServer:
    srv = PluginServer(
        StaticLifecycle("epsilon_stream", "Epsilon Fictional Stream Storage", [PluginCategory.STORAGE]),
        host="0.0.0.0",
        port=port,
    )
    svc = "suyori.plugin.v1.StoragePluginService"
    media_size = MEDIA_FILE.stat().st_size

    def base_item() -> dict[str, Any]:
        return {
            "itemId": "eps-item-1",
            "path": "/library/Starlight.Chronicles.S01E01.H264.AAC.mp4",
            "sizeBytes": str(media_size),
        }

    srv.register_rpc(
        svc,
        "GetStorageCapabilities",
        lambda _req: {
            "capabilities": {
                "readOnly": True,
                "supportsDirectUrl": True,
                "supportsByteRange": True,
                "supportsFileHashing": True,
                "hashAlgorithms": ["custom_hash_64"],
            }
        },
    )
    srv.register_rpc(svc, "ListStorageItems", lambda _req: {"items": [base_item()]})

    def stat_item(_req: dict[str, Any]) -> dict[str, Any]:
        with STATE_LOCK:
            STATE["epsilon_stat_calls"] += 1
        item = base_item()
        item["hashes"] = {"custom_hash_64": "DEADBEEFCAFEBABE"}
        return {"item": item}

    srv.register_rpc(svc, "StatStorageItem", stat_item)
    srv.register_rpc(svc, "GetStorageDirectUrl", lambda _req: {"url": MEDIA_URL})
    return srv


class MediaAndStatsHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _fmt: str, *_args: Any) -> None:
        return

    def _serve_media(self, head_only: bool) -> None:
        data = MEDIA_FILE.read_bytes()
        size = len(data)
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        status = 200
        if rng and rng.startswith("bytes="):
            spec = rng[len("bytes=") :].split(",", 1)[0].strip()
            lo, _, hi = spec.partition("-")
            if lo:
                start = int(lo)
                if hi:
                    end = min(end, int(hi))
            elif hi:
                start = max(0, size - int(hi))
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        with STATE_LOCK:
            STATE["epsilon_media_fetches"] += 1
        chunk = data[start : end + 1]
        self.send_response(status)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(len(chunk)))
        self.send_header("Connection", "close")
        self.end_headers()
        if not head_only:
            self.wfile.write(chunk)

    def do_HEAD(self) -> None:
        if urlsplit(self.path).path == "/epsilon/starlight.mp4":
            return self._serve_media(head_only=True)
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path == "/healthz":
            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/admin/stats":
            with STATE_LOCK:
                body = json.dumps(STATE).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/epsilon/starlight.mp4":
            return self._serve_media(head_only=False)
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()


def main() -> None:
    servers = [
        build_acme_tracker(4401),
        build_beta_meta(4402),
        build_gamma_rec(4403),
        build_delta_sub(4404),
        build_epsilon_stream(4405),
    ]
    for srv in servers:
        srv.start()

    media_http = ThreadingHTTPServer(("0.0.0.0", 4406), MediaAndStatsHandler)
    media_http.allow_reuse_address = True
    media_thread = threading.Thread(target=media_http.serve_forever, daemon=True)
    media_thread.start()

    print(
        "Synthetic providers listening: acme_tracker:4401 beta_meta:4402 gamma_rec:4403 "
        "delta_sub:4404 epsilon_stream:4405 media/stats:4406",
        flush=True,
    )

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()

    media_http.shutdown()
    media_http.server_close()
    for srv in servers:
        srv.stop()


if __name__ == "__main__":
    main()
