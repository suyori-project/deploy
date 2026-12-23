"""Exercise the release manifests in a new single-node cluster with isolated credentials."""

import os
import sys
import tempfile
from pathlib import Path

import fixtures
import isolation
import workloads

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release


def run(source, images):
    # Reuse the exact controller release's loopback, fresh-context and cleanup
    # guards, CRD byte comparison, TLS database and leader election checks.
    sys.path.insert(0, str(source / "tests/kind"))
    import cluster

    cluster.NAMESPACE = "suyori"
    import checks
    import database

    with cluster.ephemeral(images["operator"]) as current:
        checks.role(current)
        wait = cluster.wait
        leader = wait("operator election", lambda: checks.healthy_pair(current))
        database.initialize(current)
        fixtures.prepare(current, release.ROOT)
        workloads.install(current)
        wait(
            "all thirteen deployments ready",
            lambda: workloads.ready(current, images),
            timeout=300,
        )
        workloads.seed(current)
        workloads.services(current)
        wait(
            "runner and worker discovery via Ops", lambda: workloads.discovered(current)
        )
        isolation.verify(current, wait)
        current.kubectl("delete", "pod", leader, "--wait=false")
        wait("leader replacement", lambda: checks.healthy_pair(current, leader))
        workloads.replace(current, wait, images)
        workloads.alternative(current, wait, images)
    print("Removed disposable kind cluster", flush=True)


def main():
    if not __debug__ or os.getenv("CONTAINER_RUNTIME", "docker") not in (
        "docker",
        "podman",
    ):
        raise SystemExit("Use Docker or Podman with Python assertions enabled")
    os.umask(0o077)
    records = release.components()
    images = release.images(records, {name for name, _ in workloads.STATIC.values()})
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder)
        release.fetch(source, records, ("operator",))
        run(source / "operator", images)


if __name__ == "__main__":
    main()
