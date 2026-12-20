"""Fetch the three public native clients at the revisions in the release BOM."""

import re
import subprocess
import sys
import tomllib
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
CLIENTS = ("client-core", "client-desktop", "client-android")
ORG = "https://github.com/suyori-project"


def revisions(components):
    result = {}
    for name in CLIENTS:
        entries = [item for item in components if item["name"] == name]
        if len(entries) != 1 or entries[0]["repository"] != f"{ORG}/{name}":
            raise ValueError(f"Expected one official {name} repository")
        commit = entries[0].get("commit")
        if not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit):
            raise ValueError(f"Expected a full {name} revision")
        result[name] = commit
    return result


def check_pins(root, expected):
    desktop = root / "client-desktop" / "Cargo.toml"
    android = root / "client-android" / "gradle" / "client-core.rev"
    dep = tomllib.loads(desktop.read_text())["dependencies"]["suyori-client-core"]
    if dep.get("git") != f"{ORG}/client-core" or dep.get("rev") != expected:
        raise ValueError("Desktop client-core dependency differs from the release BOM")
    if android.read_text().strip() != expected:
        raise ValueError("Android client-core dependency differs from the release BOM")


def fetch(root, pins):
    for name, commit in pins.items():
        dest = root / name
        dest.mkdir()
        git = ["git", "-C", str(dest)]
        subprocess.run([*git, "init", "--quiet"], check=True)
        subprocess.run(
            [
                *git,
                "fetch",
                "--quiet",
                "--depth=1",
                "--no-tags",
                f"{ORG}/{name}.git",
                commit,
            ],
            check=True,
        )
        subprocess.run([*git, "checkout", "--quiet", "--detach", commit], check=True)
        actual = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        if actual != commit:
            raise ValueError(f"Unexpected {name} revision")
        print(f"Verified {name} at {actual}", flush=True)
    check_pins(root, pins["client-core"])


if __name__ == "__main__":
    bom = yaml.safe_load((ROOT / "bom" / "v1.yaml").read_text())
    fetch(Path(sys.argv[1]), revisions(bom["components"]))
