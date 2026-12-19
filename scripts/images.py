"""Verify that every workload consumes the matching BOM component."""

import re
from pathlib import Path

import yaml

RUNTIME_IMAGES = {"client-web", "core", "ops-ui", "plugin-runner", "worker-ffmpeg"}
SOURCE_BUILDS = {"bridge-jellyfin", "bridge-webdav"}
REGISTRY = "ghcr.io/suyori-project/"
ALIASES = {
    "core-peer": "core",
    "core-1": "core",
    "core-2": "core",
    "client-peer": "client-web",
}


def verify_stacks(root: Path, published: dict[str, str]) -> list[str]:
    failures = []
    common = {"client-web", "plugin-runner", "ops-ui"}
    stacks = {
        "e2e/docker-compose.e2e.yml": RUNTIME_IMAGES | {"core-peer", "client-peer"},
        "compose/single-node/docker-compose.yml": common | {"core"},
        "compose/ha-postgres/docker-compose.yml": common | {"core-1", "core-2"},
    }
    for path, required in stacks.items():
        services = yaml.safe_load((root / path).read_text(encoding="utf-8"))["services"]
        label = "E2E" if path.startswith("e2e/") else path
        for service in sorted(required | set(services)):
            spec = services.get(service, {})
            name = ALIASES.get(service, service)
            image = spec.get("image") or ""
            if (
                service not in required
                and name not in published
                and not image.startswith(REGISTRY)
            ):
                continue
            if not image or image != published.get(name) or "build" in spec:
                failures.append(
                    f"{label} service {service} must run the published {name} digest"
                )
    return failures


def verify_kubernetes(
    root: Path, published: dict[str, str], revisions: dict[str, str]
) -> list[str]:
    failures = []
    for path in sorted((root / "kubernetes").rglob("*.y*ml")):
        for doc in yaml.safe_load_all(path.read_text(encoding="utf-8")):
            if not doc:
                continue
            kind = doc.get("kind")
            spec = doc.get("spec", {})
            if kind == "SuyoriInstance":
                containers = [{"name": "core", "image": spec.get("image")}]
            elif kind in {"Deployment", "StatefulSet", "DaemonSet"}:
                containers = (
                    spec.get("template", {}).get("spec", {}).get("containers", [])
                )
            else:
                continue
            for container in containers:
                name = container["name"]
                image = container.get("image") or ""
                expected = published.get(name)
                if (
                    name in SOURCE_BUILDS
                    and name in revisions
                    and not expected
                    and path.parent == root / "kubernetes/overlays/ha-full"
                ):
                    expected = (
                        f"localhost/suyori-project/{name}:sha-{revisions[name][:7]}"
                    )
                    if container.get("imagePullPolicy") != "Never":
                        failures.append(f"{path.name} must load the local {name} build")
                if (
                    not expected
                    and name not in SOURCE_BUILDS | RUNTIME_IMAGES
                    and not image.startswith(REGISTRY)
                ):
                    continue
                if not expected or image != expected:
                    failures.append(
                        f"{path.name} references an image outside the BOM for {name}"
                    )
    return failures


def validate_images(
    root: Path, published: dict[str, str], revisions: dict[str, str]
) -> list[str]:
    failures = []
    for name, image in published.items():
        if not re.fullmatch(
            re.escape(REGISTRY + name + "@sha256:") + "[0-9a-f]{64}", image
        ):
            failures.append(
                f"Invalid immutable image reference for {name} in bom/v1.yaml"
            )
    for name in sorted(RUNTIME_IMAGES - published.keys()):
        failures.append(f"Missing published image for {name} in bom/v1.yaml")
    failures.extend(verify_stacks(root, published))
    failures.extend(verify_kubernetes(root, published, revisions))
    chart = root / "charts" / "suyori" / "values.yaml"
    cfg = yaml.safe_load(chart.read_text(encoding="utf-8"))["image"]
    if f"{cfg['repository']}@{cfg.get('digest', '')}" != published.get("core"):
        failures.append("charts/suyori/values.yaml must run the published core digest")
    return failures
