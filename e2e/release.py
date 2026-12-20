"""Use only exact public source and image revisions from the release BOM."""

import os
import re
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
ORG = "https://github.com/suyori-project"


def components():
    return yaml.safe_load((ROOT / "bom/v1.yaml").read_text())["components"]


def entry(records, name):
    if not re.fullmatch(r"[a-z0-9-]+", name):
        raise ValueError("Invalid component name")
    matches = [item for item in records if item["name"] == name]
    if len(matches) != 1 or matches[0]["repository"] != f"{ORG}/{name}":
        raise ValueError(f"Expected one official {name} repository")
    return matches[0]


def revisions(records, names):
    result = {}
    for name in names:
        commit = entry(records, name).get("commit")
        if not isinstance(commit, str) or not re.fullmatch("[0-9a-f]{40}", commit):
            raise ValueError(f"Expected a full {name} revision")
        result[name] = commit
    return result


def images(records, names):
    result = {}
    for name in names:
        image = entry(records, name).get("image")
        prefix = f"ghcr.io/suyori-project/{name}@sha256:"
        if not isinstance(image, str) or not re.fullmatch(
            re.escape(prefix) + "[0-9a-f]{64}", image
        ):
            raise ValueError(f"Expected an immutable {name} image")
        result[name] = image
    return result


def fetch(root, records, names):
    pins = revisions(records, names)
    os.environ["GIT_TERMINAL_PROMPT"] = "0"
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
    return pins
