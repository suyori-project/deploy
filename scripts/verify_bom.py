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

ROOT = Path(__file__).resolve().parent.parent
BOM_PATH = ROOT / "bom" / "v1.yaml"

COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
SEMVER_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
IMAGE_REF_RE = re.compile(r"ghcr\.io/suyori-project/([a-z0-9-]+):([0-9A-Za-z._-]+)")

EXPECTED_LICENSES: dict[str, str] = {
    "contracts": "MIT OR Apache-2.0",
    "docs": "MIT OR Apache-2.0",
    "sdk-rust": "MIT OR Apache-2.0",
    "sdk-go": "MIT OR Apache-2.0",
    "sdk-ts": "MIT OR Apache-2.0",
    "sdk-python": "MIT OR Apache-2.0",
    "client-core": "MIT OR Apache-2.0",
    "core": "AGPL-3.0-or-later",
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


def expected_license_for(name: str, category: str) -> str | None:
    if name in EXPECTED_LICENSES:
        return EXPECTED_LICENSES[name]
    if name.startswith("plugin-") or category.startswith("plugin-"):
        return "AGPL-3.0-or-later"
    if category == "sdk":
        return "MIT OR Apache-2.0"
    if category == "bridge":
        return "AGPL-3.0-or-later"
    return None


def collect_referenced_images() -> list[tuple[str, str]]:
    """Collect (relative_path, image_ref) across compose, kubernetes, and charts."""
    refs: list[tuple[str, str]] = []

    for subdir in ("compose", "kubernetes"):
        base = ROOT / subdir
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*.y*ml")):
            rel = str(path.relative_to(ROOT))
            text = path.read_text(encoding="utf-8")
            for match in IMAGE_REF_RE.finditer(text):
                refs.append((rel, match.group(0)))

    values_path = ROOT / "charts" / "suyori" / "values.yaml"
    if values_path.is_file():
        values_doc = yaml.safe_load(values_path.read_text(encoding="utf-8")) or {}
        chart_doc = yaml.safe_load((ROOT / "charts" / "suyori" / "Chart.yaml").read_text(encoding="utf-8")) or {}
        image_cfg = values_doc.get("image", {})
        repo = str(image_cfg.get("repository", "")).strip()
        tag = str(image_cfg.get("tag", "") or chart_doc.get("appVersion", "")).strip()
        if repo.startswith("ghcr.io/suyori-project/") and tag:
            refs.append(("charts/suyori/values.yaml", f"{repo}:{tag}"))

    return refs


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


def verify_bom(check_remote: bool = False) -> list[str]:
    failures: list[str] = []

    if not BOM_PATH.is_file():
        return [f"{BOM_PATH}: missing BOM manifest"]

    doc: Any = yaml.safe_load(BOM_PATH.read_text(encoding="utf-8"))
    if not isinstance(doc, dict):
        return [f"{BOM_PATH}: BOM root must be a YAML mapping"]

    if doc.get("apiVersion") != "suyori.io/v1":
        failures.append(f"{BOM_PATH}: apiVersion must be `suyori.io/v1`")
    if doc.get("kind") != "ReleaseBillOfMaterials":
        failures.append(f"{BOM_PATH}: kind must be `ReleaseBillOfMaterials`")
    if doc.get("contract_version") != "v1":
        failures.append(f"{BOM_PATH}: contract_version must be `v1`")
    release_train = str(doc.get("release_train", ""))
    if not SEMVER_RE.match(release_train):
        failures.append(f"{BOM_PATH}: invalid SemVer release_train `{release_train}`")

    components = doc.get("components")
    if not isinstance(components, list) or len(components) < 35:
        failures.append(f"{BOM_PATH}: expected complete public release matrix (>= 35 components)")
        return failures

    seen_names: set[str] = set()
    seen_repos: set[str] = set()
    bom_images: set[str] = set()
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")

    for entry in components:
        if not isinstance(entry, dict):
            failures.append(f"{BOM_PATH}: component entry must be a mapping")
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
            failures.append(f"{BOM_PATH}: missing or duplicate component name `{name}`")
            continue
        seen_names.add(name)

        if name == "workspace":
            failures.append(f"{BOM_PATH}: private workspace must never appear in public BOM")

        expected_repo = f"https://github.com/suyori-project/{name}"
        if repo != expected_repo or repo in seen_repos:
            failures.append(f"{BOM_PATH}: component `{name}` repository must be `{expected_repo}` (got `{repo}`)")
        seen_repos.add(repo)

        if not SEMVER_RE.match(version):
            failures.append(f"{BOM_PATH}: component `{name}` has invalid SemVer version `{version}`")

        if contract_ver != "v1":
            failures.append(f"{BOM_PATH}: component `{name}` must target contract_version `v1`")

        if category not in ALLOWED_CATEGORIES:
            failures.append(f"{BOM_PATH}: component `{name}` has unsupported category `{category}`")

        if license_spdx == "UNLICENSED":
            failures.append(f"{BOM_PATH}: component `{name}` must not carry UNLICENSED in public BOM")
        expected_lic = expected_license_for(name, category)
        if expected_lic is None:
            failures.append(f"{BOM_PATH}: component `{name}` has no expected license rule")
        elif license_spdx != expected_lic:
            failures.append(
                f"{BOM_PATH}: component `{name}` license `{license_spdx}` violates policy (expected `{expected_lic}`)"
            )

        if name != "deploy":
            if not isinstance(commit, str) or not COMMIT_RE.match(commit):
                failures.append(f"{BOM_PATH}: component `{name}` must pin a 40-char lowercase hex commit SHA")
            elif check_remote:
                err = verify_remote_commit(name, commit, token)
                if err:
                    failures.append(err)

        if image is not None:
            expected_image = f"ghcr.io/suyori-project/{name}:{version}"
            if str(image) != expected_image:
                failures.append(
                    f"{BOM_PATH}: component `{name}` image `{image}` must match `{expected_image}`"
                )
            bom_images.add(str(image))

    missing_required = sorted(set(EXPECTED_LICENSES) - seen_names)
    if missing_required:
        failures.append(f"{BOM_PATH}: missing required public components: {', '.join(missing_required)}")

    for rel_path, image_ref in collect_referenced_images():
        if image_ref not in bom_images:
            failures.append(
                f"{rel_path}: image `{image_ref}` is not pinned in bom/v1.yaml"
            )
        else:
            print(f"[bom image ok] {rel_path} -> {image_ref}")

    if not failures:
        remote_note = " (with remote commit verification)" if check_remote else ""
        print(
            f"[bom verified] {len(components)} public components, "
            f"{len(bom_images)} container images aligned with manifests{remote_note}"
        )

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify Suyori release BOM v1 compatibility.")
    parser.add_argument(
        "--check-remote",
        action="store_true",
        help="Verify each pinned component commit SHA against the GitHub REST API.",
    )
    args = parser.parse_args()

    failures = verify_bom(check_remote=args.check_remote)
    if failures:
        print("BOM VERIFICATION FAILED:", file=sys.stderr)
        for item in failures:
            print(f"  - {item}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
