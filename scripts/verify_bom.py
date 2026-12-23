#!/usr/bin/env python3
"""Verify Suyori release BOM compatibility, license policy, and manifest image alignment."""

from __future__ import annotations

import argparse
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import yaml
from bom_fetch import make_github_fetcher, make_github_lister, make_workspace_fetcher
from bom_pins import verify_bom_pins
from images import validate_images

ROOT = Path(__file__).resolve().parent.parent
BOM_PATH = ROOT / "bom" / "v1.yaml"

COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
SEMVER_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")

# Narrow exemption solely for the immutable historical v1.0.0 release BOM, which
# shipped before media-relay existed and before transitive pin checks were enforced.
# Never extend this exemption to v1.0.1, v1.1.0, or any newer release train.
HISTORICAL_V1_0_0_RELEASE = "1.0.0"
HISTORICAL_V1_0_0_OPTIONAL_COMPONENTS = frozenset({"media-relay"})

EXPECTED_LICENSES: dict[str, str] = {
    "contracts": "MIT OR Apache-2.0",
    "docs": "MIT OR Apache-2.0",
    "sdk-rust": "MIT OR Apache-2.0",
    "sdk-go": "MIT OR Apache-2.0",
    "sdk-ts": "MIT OR Apache-2.0",
    "sdk-python": "MIT OR Apache-2.0",
    "client-core": "MIT OR Apache-2.0",
    "core": "AGPL-3.0-or-later",
    "media-relay": "AGPL-3.0-or-later",
    "client-web": "AGPL-3.0-or-later",
    "ops-ui": "AGPL-3.0-or-later",
    "plugin-runner": "AGPL-3.0-or-later",
    "worker-ffmpeg": "AGPL-3.0-or-later",
    "bridge-jellyfin": "AGPL-3.0-or-later",
    "bridge-webdav": "AGPL-3.0-or-later",
    "client-desktop": "GPL-3.0-or-later",
    "client-android": "GPL-3.0-or-later",
    "cli": "Apache-2.0",
    "deploy": "Apache-2.0",
    "operator": "Apache-2.0",
}

COMPONENT_REQUIRED_CATEGORIES: dict[str, str] = {
    "media-relay": "server",
}

PUBLIC_PLUGINS = (
    "plugin-enrichment-aniskip",
    "plugin-identity-oidc",
    "plugin-indexer-newznab",
    "plugin-indexer-prowlarr",
    "plugin-indexer-torznab",
    "plugin-intel-rules",
    "plugin-library-anilist",
    "plugin-library-mal",
    "plugin-library-simkl",
    "plugin-library-trakt",
    "plugin-mapping-ids",
    "plugin-metadata-anidb",
    "plugin-metadata-anilist",
    "plugin-metadata-tmdb",
    "plugin-metadata-tvdb",
    "plugin-notify-webhook",
    "plugin-presence-discord",
    "plugin-source-http",
    "plugin-source-nntp",
    "plugin-storage-local",
    "plugin-subtitles-opensubtitles",
)
EXPECTED_LICENSES.update(dict.fromkeys(PUBLIC_PLUGINS, "AGPL-3.0-or-later"))

ALLOWED_CATEGORIES: set[str] = {
    "contracts",
    "docs",
    "sdk",
    "server",
    "client",
    "ops",
    "tooling",
    "deploy",
    "bridge",
    "plugin-identity",
    "plugin-library",
    "plugin-metadata",
    "plugin-mapping",
    "plugin-indexer",
    "plugin-release-intelligence",
    "plugin-source",
    "plugin-storage",
    "plugin-subtitles",
    "plugin-playback-enrichment",
    "plugin-playback-transform",
    "plugin-notifications",
    "plugin-presence",
}


def verify_remote_commit(name: str, commit: str, token: str | None) -> str | None:
    url = f"https://api.github.com/repos/suyori-project/{name}/commits/{commit}"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "suyori-deploy-bom-verifier",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            if resp.status != 200:
                return f"remote check for `{name}`@{commit[:8]} returned HTTP {resp.status}"
    except urllib.error.HTTPError as err:
        return f"remote check for `{name}`@{commit[:8]} failed: HTTP {err.code}"
    except urllib.error.URLError as err:
        return f"remote check for `{name}`@{commit[:8]} failed: {err.reason}"
    return None


def verify_bom(
    check_remote: bool = False,
    bom_path: Path | None = None,
    check_pins: bool = False,
    workspace: Path | None = None,
) -> list[str]:
    failures: list[str] = []
    target_path = bom_path or BOM_PATH

    if not target_path.is_file():
        return [f"{target_path}: missing BOM manifest"]

    for notice_file in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
        notice_path = ROOT / notice_file
        if not notice_path.is_file() or not notice_path.read_text(encoding="utf-8").strip():
            failures.append(f"{notice_path}: missing or empty license/notice file")

    raw_text = target_path.read_text(encoding="utf-8")
    doc: Any = yaml.safe_load(raw_text)
    if not isinstance(doc, dict):
        return [f"{target_path}: BOM root must be a YAML mapping"]

    if doc.get("apiVersion") != "suyori.io/v1":
        failures.append(f"{target_path}: apiVersion must be `suyori.io/v1`")
    if doc.get("kind") != "ReleaseBillOfMaterials":
        failures.append(f"{target_path}: kind must be `ReleaseBillOfMaterials`")
    if doc.get("contract_version") != "v1":
        failures.append(f"{target_path}: contract_version must be `v1`")
    release_train = str(doc.get("release_train", ""))
    is_historical_v1_0_0 = release_train == HISTORICAL_V1_0_0_RELEASE
    if not SEMVER_RE.match(release_train):
        failures.append(f"{target_path}: invalid SemVer release_train `{release_train}`")
    elif target_path.resolve() == (ROOT / "bom" / "v1.yaml").resolve():
        if "-" not in release_train:
            versioned_path = ROOT / "bom" / f"v{release_train}.yaml"
            if not versioned_path.is_file():
                failures.append(
                    f"{versioned_path}: missing versioned release BOM matching release_train `{release_train}`"
                )
            elif versioned_path.read_text(encoding="utf-8") != raw_text:
                failures.append(
                    f"{versioned_path}: versioned release BOM diverges from bom/v1.yaml"
                )

    components = doc.get("components")
    if not isinstance(components, list):
        failures.append(f"{target_path}: components must be a list")
        return failures

    seen_names: set[str] = set()
    seen_repos: set[str] = set()
    bom_images: dict[str, str] = {}
    bom_commits: dict[str, str] = {}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")

    for entry in components:
        if not isinstance(entry, dict):
            failures.append(f"{target_path}: component entry must be a mapping")
            continue

        name = str(entry.get("name", "")).strip()
        repo = str(entry.get("repository", "")).strip()
        version = str(entry.get("version", "")).strip()
        contract_ver = str(entry.get("contract_version", "")).strip()
        license_spdx = str(entry.get("license_spdx", "")).strip()
        category = str(entry.get("category", "")).strip()
        commit = entry.get("commit")
        image = entry.get("image")

        if not name or name in seen_names:
            failures.append(f"{target_path}: missing or duplicate component name `{name}`")
            continue
        seen_names.add(name)

        if name not in EXPECTED_LICENSES:
            failures.append(f"{target_path}: unrecognized component in public release matrix")
            continue

        expected_repo = f"https://github.com/suyori-project/{name}"
        if repo != expected_repo or repo in seen_repos:
            failures.append(f"{target_path}: component `{name}` repository must be `{expected_repo}` (got `{repo}`)")
        seen_repos.add(repo)

        if not SEMVER_RE.match(version):
            failures.append(f"{target_path}: component `{name}` has invalid SemVer version `{version}`")

        if contract_ver != "v1":
            failures.append(f"{target_path}: component `{name}` must target contract_version `v1`")

        if category not in ALLOWED_CATEGORIES:
            failures.append(f"{target_path}: component `{name}` has unsupported category `{category}`")
        required_category = COMPONENT_REQUIRED_CATEGORIES.get(name)
        if required_category is not None and category != required_category:
            failures.append(
                f"{target_path}: component `{name}` category `{category}` must be `{required_category}`"
            )

        if license_spdx == "UNLICENSED":
            failures.append(f"{target_path}: component `{name}` must not carry UNLICENSED in public BOM")
        expected_lic = EXPECTED_LICENSES[name]
        if license_spdx != expected_lic:
            failures.append(
                f"{target_path}: component `{name}` license `{license_spdx}` violates policy (expected `{expected_lic}`)"
            )

        if name != "deploy":
            if not isinstance(commit, str) or not COMMIT_RE.match(commit):
                failures.append(f"{target_path}: component `{name}` must pin a 40-char lowercase hex commit SHA")
            else:
                bom_commits[name] = commit
                if check_remote:
                    err = verify_remote_commit(name, commit, token)
                    if err:
                        failures.append(err)

        if image is not None:
            bom_images[name] = str(image)

    required_components = set(EXPECTED_LICENSES)
    if is_historical_v1_0_0:
        required_components -= HISTORICAL_V1_0_0_OPTIONAL_COMPONENTS
    missing_required = sorted(required_components - seen_names)
    if missing_required:
        failures.append(f"{target_path}: missing required public components: {', '.join(missing_required)}")

    should_check_pins = check_pins or workspace is not None or (check_remote and not is_historical_v1_0_0)
    pins_note = ""
    if check_pins and workspace is None and not check_remote:
        failures.append(f"{target_path}: --check-pins requires --check-remote or --workspace")
    elif should_check_pins:
        if workspace is not None:
            lister, fetcher = make_workspace_fetcher(workspace)
            pins_note = f", transitive pins checked against {workspace}"
        else:
            lister = make_github_lister(token)
            fetcher = make_github_fetcher(token)
            pins_note = ", transitive pins checked remotely"
        failures.extend(
            verify_bom_pins(
                bom_commits=bom_commits,
                public_plugins=PUBLIC_PLUGINS,
                contract_version=str(doc.get("contract_version", "v1")),
                fetch_file=fetcher,
                list_root=lister,
            )
        )
    elif check_remote and is_historical_v1_0_0:
        pins_note = " (historical v1.0.0: transitive pin checks skipped; pass --check-pins to enforce)"

    failures.extend(
        validate_images(
            ROOT,
            bom_images,
            check_manifests=(target_path.resolve() == BOM_PATH.resolve()),
            require_media_relay=(not is_historical_v1_0_0),
        )
    )

    if not failures:
        remote_note = " (with remote commit verification)" if check_remote else ""
        print(
            f"[bom verified] {target_path.name}: {len(components)} public components, "
            f"{len(bom_images)} container images aligned with manifests{remote_note}{pins_note}"
        )

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify Suyori release BOM v1 compatibility.")
    parser.add_argument(
        "--bom",
        type=Path,
        default=None,
        help="Path to a specific BOM YAML file (defaults to bom/v1.yaml).",
    )
    parser.add_argument(
        "--check-remote",
        action="store_true",
        help="Verify each pinned component commit SHA (and transitive pins for v1.1.0+) against GitHub.",
    )
    parser.add_argument(
        "--check-pins",
        action="store_true",
        help="Enforce transitive dependency pin checks even on historical v1.0.0 BOMs.",
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        default=None,
        help="Path to a directory containing local component checkouts for transitive pin checks.",
    )
    args = parser.parse_args()

    failures = verify_bom(
        check_remote=args.check_remote,
        bom_path=args.bom,
        check_pins=args.check_pins,
        workspace=args.workspace,
    )
    if failures:
        print("BOM VERIFICATION FAILED:", file=sys.stderr)
        for item in failures:
            print(f"  - {item}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
