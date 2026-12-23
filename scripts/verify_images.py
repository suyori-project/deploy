#!/usr/bin/env python3
"""Verify anonymous GHCR manifest pulls and SLSA build provenance against the BOM."""

import argparse
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path

import yaml
from verify_bom import BOM_PATH, verify_bom

SIGNER = "suyori-project/.github/.github/workflows/reusable-oci-image.yml"


def verify_image(entry: dict[str, str], directory: Path) -> None:
    name, revision, image = entry["name"], entry["commit"], entry["image"]
    repo, expected = image.split("@")
    manifest = subprocess.check_output(
        ["skopeo", "inspect", "--no-creds", "--raw", f"docker://{image}"]
    )
    if "sha256:" + hashlib.sha256(manifest).hexdigest() != expected:
        raise ValueError(f"{name} manifest digest mismatch")
    if not any(
        m.get("platform", {}).get("os") == "linux"
        and m["platform"].get("architecture") == "amd64"
        for m in json.loads(manifest).get("manifests", [])
    ):
        raise ValueError(f"{name} manifest lacks a linux/amd64 image")
    subject = directory / "manifest.json"
    subject.write_bytes(manifest)
    evidence = subprocess.check_output(
        [
            "gh",
            "attestation",
            "verify",
            str(subject),
            "--repo",
            f"suyori-project/{name}",
            "--signer-workflow",
            SIGNER,
            "--source-digest",
            revision,
            "--source-ref",
            "refs/heads/main",
            "--format",
            "json",
        ]
    )
    if not any(
        item["name"] == repo
        and item["digest"].get("sha256") == expected.removeprefix("sha256:")
        for proof in json.loads(evidence)
        for item in proof["verificationResult"]["statement"]["subject"]
    ):
        raise ValueError(f"{name} has no matching attested subject")
    print(f"[attested] {name} {revision[:12]} {expected}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify anonymous GHCR manifest pulls and SLSA provenance for every BOM image."
    )
    parser.add_argument(
        "--bom",
        type=Path,
        default=BOM_PATH,
        help="Path to a release BOM YAML file (defaults to bom/v1.yaml).",
    )
    args = parser.parse_args()
    errors = verify_bom(bom_path=args.bom)
    if errors:
        raise SystemExit("\n".join(errors))
    entries = yaml.safe_load(args.bom.read_text(encoding="utf-8"))["components"]
    verified = 0
    with tempfile.TemporaryDirectory() as folder:
        for component in entries:
            if "image" in component:
                verify_image(component, Path(folder))
                verified += 1
    print(f"[provenance ok] {args.bom.name}: {verified} OCI images verified anonymously with SLSA attestations")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
