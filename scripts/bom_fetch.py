#!/usr/bin/env python3
"""Manifest readers for BOM transitive dependency verification."""

from __future__ import annotations

import base64
import json
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

# File fetcher returns UTF-8 text when present, or None when absent (404).
FileFetcher = Callable[[str, str, str], str | None]
RootLister = Callable[[str, str], set[str]]


class RemoteFetchError(RuntimeError):
    """Raised when a GitHub API or local checkout read fails unexpectedly."""


def _github_json(url: str, token: str | None) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "suyori-deploy-bom-verifier",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=15) as resp:
        if resp.status != 200:
            raise RemoteFetchError(f"{url} returned HTTP {resp.status}")
        return json.loads(resp.read().decode("utf-8"))


def make_github_lister(token: str | None) -> RootLister:
    def list_root(name: str, commit: str) -> set[str]:
        url = f"https://api.github.com/repos/suyori-project/{name}/contents?ref={commit}"
        try:
            payload = _github_json(url, token)
        except urllib.error.HTTPError as err:
            raise RemoteFetchError(
                f"remote listing for `{name}`@{commit[:8]} failed: HTTP {err.code}"
            ) from err
        except urllib.error.URLError as err:
            raise RemoteFetchError(
                f"remote listing for `{name}`@{commit[:8]} failed: {err.reason}"
            ) from err
        if not isinstance(payload, list):
            raise RemoteFetchError(
                f"remote listing for `{name}`@{commit[:8]} returned unexpected payload"
            )
        return {
            item["name"]
            for item in payload
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        }

    return list_root


def make_github_fetcher(token: str | None) -> FileFetcher:
    def fetch_file(name: str, commit: str, filename: str) -> str | None:
        url = (
            f"https://api.github.com/repos/suyori-project/{name}/contents/{filename}"
            f"?ref={commit}"
        )
        try:
            payload = _github_json(url, token)
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise RemoteFetchError(
                f"remote fetch for `{name}/{filename}`@{commit[:8]} failed: HTTP {err.code}"
            ) from err
        except urllib.error.URLError as err:
            raise RemoteFetchError(
                f"remote fetch for `{name}/{filename}`@{commit[:8]} failed: {err.reason}"
            ) from err
        if not isinstance(payload, dict) or payload.get("encoding") != "base64":
            raise RemoteFetchError(
                f"remote fetch for `{name}/{filename}`@{commit[:8]} returned unsupported encoding"
            )
        raw = base64.b64decode(payload.get("content", ""))
        return raw.decode("utf-8")

    return fetch_file


def make_workspace_fetcher(workspace: Path) -> tuple[RootLister, FileFetcher]:
    def list_root(name: str, commit: str) -> set[str]:
        comp_dir = workspace / name
        if not comp_dir.is_dir():
            raise RemoteFetchError(f"missing local checkout for component `{name}` at {comp_dir}")
        return {entry.name for entry in comp_dir.iterdir() if entry.is_file()}

    def fetch_file(name: str, commit: str, filename: str) -> str | None:
        path = workspace / name / filename
        if not path.is_file():
            return None
        return path.read_text(encoding="utf-8")

    return list_root, fetch_file
