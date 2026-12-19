"""Deployment topology and plugin routing checks."""

from typing import Any
from urllib.parse import urlsplit

HA_CHECK_SUBSYSTEMS = (
    "event_bus",
    "distributed_cache",
    "presence_store",
    "lease_coordinator",
)

EXTERNAL_ENDPOINT_BACKENDS = {"valkey", "redis", "nats"}


def check_server_topology(label: str, doc: dict[str, Any]) -> list[str]:
    failures: list[str] = []
    ha_mode = bool(doc.get("server", {}).get("ha_mode", False))
    infra = doc.get("infrastructure", {})

    for subsystem in (*HA_CHECK_SUBSYSTEMS, "outbox_queue"):
        spec = infra.get(subsystem, {})
        backend = spec.get("backend")
        if ha_mode and backend == "in_memory":
            failures.append(
                f"{label}: server.ha_mode=true forbids infrastructure.{subsystem}.backend=in_memory"
            )
        if (
            backend in EXTERNAL_ENDPOINT_BACKENDS
            and not str(spec.get("endpoint", "")).strip()
        ):
            failures.append(
                f"{label}: infrastructure.{subsystem}.endpoint is required for backend={backend}"
            )

    seen_ids: set[str] = set()
    for plugin in doc.get("plugins", []):
        pid = plugin.get("id")
        if pid in seen_ids:
            failures.append(f"{label}: duplicate plugin id `{pid}`")
        seen_ids.add(pid)
        try:
            endpoint = urlsplit(str(plugin.get("endpoint", "")))
        except ValueError:
            failures.append(f"{label}: malformed endpoint for plugin `{pid}`")
            continue
        if uses_runner(endpoint.hostname) and (
            endpoint.path.rstrip("/") != f"/plugins/{pid}"
            or endpoint.query
            or endpoint.fragment
            or endpoint.username is not None
        ):
            failures.append(f"{label}: plugin `{pid}` must route to /plugins/{pid}")

    return failures


def uses_runner(host: str | None) -> bool:
    return (host or "").split(".")[0] in {"plugin-runner", "suyori-plugin-runner"}


def validate_plugin_runner_config(label: str, doc: Any, server: Any) -> list[str]:
    failures: list[str] = []
    if not isinstance(doc, dict):
        return [f"{label}: plugin-runner.yaml must be a YAML mapping"]
    plugins = doc.get("plugins")
    if not isinstance(plugins, list) or not plugins:
        return [f"{label}: plugin-runner.yaml must declare at least one plugin"]
    seen_mounts: set[str] = set()
    for entry in plugins:
        if not isinstance(entry, dict) or not entry.get("kind"):
            failures.append(f"{label}: invalid plugin mount")
            continue
        if not entry.get("enabled", True):
            continue
        mount_id = str(entry.get("id") or entry.get("kind") or "").strip()
        if not mount_id:
            failures.append(f"{label}: plugin entry missing `kind`/`id`")
            continue
        if mount_id in seen_mounts:
            failures.append(f"{label}: duplicate mounted plugin id `{mount_id}`")
        seen_mounts.add(mount_id)
    if isinstance(server, dict):
        for plugin in server.get("plugins", []):
            if not isinstance(plugin, dict) or not plugin.get("enabled", True):
                continue
            pid = plugin.get("id")
            try:
                endpoint = urlsplit(str(plugin.get("endpoint", "")))
            except ValueError:
                failures.append(f"{label}: malformed endpoint for plugin `{pid}`")
                continue
            if uses_runner(endpoint.hostname) and pid not in seen_mounts:
                failures.append(f"{label}: no enabled runner mount for `{pid}`")
            elif pid in seen_mounts and not uses_runner(endpoint.hostname):
                failures.append(f"{label}: plugin `{pid}` does not target the runner")
    if not failures:
        print(f"[runner ok] {label} ({len(seen_mounts)} mounted plugins)")
    return failures
