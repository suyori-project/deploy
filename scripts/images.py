"""Verify that every workload consumes the matching BOM component."""

import re
from pathlib import Path

import yaml

BASE_IMAGES = {
    "client-web",
    "core",
    "media-relay",
    "ops-ui",
    "plugin-runner",
    "worker-ffmpeg",
}
BRIDGES = {"bridge-jellyfin", "bridge-webdav"}
RUNTIME_IMAGES = BASE_IMAGES | BRIDGES
REGISTRY = "ghcr.io/suyori-project/"
ALIASES = {
    "core-peer": "core",
    "core-1": "core",
    "core-2": "core",
    "client-peer": "client-web",
    "media-relay-peer": "media-relay",
    "media-relay-1": "media-relay",
    "media-relay-2": "media-relay",
}


def verify_stacks(root: Path, published: dict[str, str]) -> list[str]:
    failures = []
    common = {"client-web", "plugin-runner", "ops-ui"}
    stacks = {
        "e2e/docker-compose.e2e.yml": BASE_IMAGES
        | {"core-peer", "client-peer", "media-relay-peer"},
        "compose/single-node/docker-compose.yml": common | {"core", "media-relay"},
        "compose/ha-postgres/docker-compose.yml": common
        | {"core-1", "core-2", "media-relay-1", "media-relay-2"},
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


def verify_kubernetes(root: Path, published: dict[str, str]) -> list[str]:
    failures = []
    for path in sorted((root / "kubernetes").rglob("*.y*ml")):
        for doc in yaml.safe_load_all(path.read_text(encoding="utf-8")):
            if not doc:
                continue
            kind = doc.get("kind")
            spec = doc.get("spec", {})
            if kind == "SuyoriInstance":
                containers = [{"name": "core", "image": spec.get("image")}]
                if isinstance(spec.get("media_relay"), dict):
                    containers.append(
                        {
                            "name": "media-relay",
                            "image": spec["media_relay"].get("image"),
                        }
                    )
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
                if name in BRIDGES and container.get("imagePullPolicy") == "Never":
                    failures.append(
                        f"{path.name} must permit pulling the published {name} image"
                    )
                if (
                    not expected
                    and name not in RUNTIME_IMAGES
                    and not image.startswith(REGISTRY)
                ):
                    continue
                if not expected or image != expected:
                    failures.append(
                        f"{path.name} references an image outside the BOM for {name}"
                    )
    return failures


def validate_images(
    root: Path,
    published: dict[str, str],
    *,
    check_manifests: bool = True,
    require_media_relay: bool = True,
) -> list[str]:
    failures = []
    for name, image in published.items():
        if not re.fullmatch(
            re.escape(REGISTRY + name + "@sha256:") + "[0-9a-f]{64}", image
        ):
            failures.append(
                f"Invalid immutable image reference for {name} in bom/v1.yaml"
            )
    required_runtime = set(RUNTIME_IMAGES | {"operator"})
    if not require_media_relay:
        required_runtime.discard("media-relay")
    for name in sorted(required_runtime - published.keys()):
        failures.append(f"Missing published image for {name} in bom/v1.yaml")
    if not check_manifests:
        return failures
    failures.extend(verify_stacks(root, published))
    failures.extend(verify_kubernetes(root, published))
    chart = root / "charts" / "suyori" / "values.yaml"
    values = yaml.safe_load(chart.read_text(encoding="utf-8"))
    cfg = values["image"]
    if f"{cfg['repository']}@{cfg.get('digest', '')}" != published.get("core"):
        failures.append("charts/suyori/values.yaml must run the published core digest")
    relay_cfg = values.get("mediaRelay", {}).get("image", {})
    if (
        f"{relay_cfg.get('repository', '')}@{relay_cfg.get('digest', '')}"
        != published.get("media-relay")
    ):
        failures.append(
            "charts/suyori/values.yaml must run the published media-relay digest"
        )
    return failures
