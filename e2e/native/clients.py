"""Fetch the three public native clients at the revisions in the release BOM."""

import sys
import tomllib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release

CLIENTS = ("client-core", "client-desktop", "client-android")


def check_pins(root, expected):
    desktop = root / "client-desktop" / "Cargo.toml"
    android = root / "client-android" / "gradle" / "client-core.rev"
    dep = tomllib.loads(desktop.read_text())["dependencies"]["suyori-client-core"]
    if dep.get("git") != f"{release.ORG}/client-core" or dep.get("rev") != expected:
        raise ValueError("Desktop client-core dependency differs from the release BOM")
    if android.read_text().strip() != expected:
        raise ValueError("Android client-core dependency differs from the release BOM")


if __name__ == "__main__":
    root = Path(sys.argv[1])
    pins = release.fetch(root, release.components(), CLIENTS)
    check_pins(root, pins["client-core"])
