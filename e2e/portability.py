#!/usr/bin/env python3
"""Run the pinned CLI's TLS restore suite in its disposable container network."""

import os
import subprocess
import tempfile
from pathlib import Path

import release


def main():
    engine = os.getenv("CONTAINER_RUNTIME", "docker")
    if engine not in ("docker", "podman") or not __debug__:
        raise SystemExit("Use Docker or Podman with Python assertions enabled")
    records = release.components()
    pins = release.images(records, ("core", "plugin-runner", "client-web"))
    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch)
        release.fetch(root, records, ("cli",))
        # The CLI fixture owns its network, database volumes and credentials.
        # Only the release images and container runtime come from this caller.
        subprocess.run(
            ["bash", "tests/container/run.sh", engine],
            cwd=root / "cli",
            env=dict(
                os.environ,
                CORE_IMAGE=pins["core"],
                RUNNER_IMAGE=pins["plugin-runner"],
                WEB_IMAGE=pins["client-web"],
            ),
            check=True,
        )
    print("Verified the release CLI restore and replay over TLS")


if __name__ == "__main__":
    main()
