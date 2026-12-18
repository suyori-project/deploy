#!/usr/bin/env python3
"""Validate Suyori deployment stacks, v1 JSON Schemas, HA topology invariants, and BOM."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import jsonschema
import yaml
from referencing import Registry, Resource

import verify_bom

ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = ROOT / "schemas" / "v1"

CONFIG_SCHEMA_MAP = {
    "server.yaml": "config.schema.json",
    "catalogs.yaml": "catalog-bundle.schema.json",
    "smart-views.yaml": "smart-view-bundle.schema.json",
    "shelves.yaml": "shelf-bundle.schema.json",
}

HA_CHECK_SUBSYSTEMS = (
    "event_bus",
    "distributed_cache",
    "presence_store",
    "lease_coordinator",
)

EXTERNAL_ENDPOINT_BACKENDS = {"valkey", "redis", "nats"}


def load_schemas() -> tuple[dict[str, dict[str, Any]], Registry]:
    loaded: dict[str, dict[str, Any]] = {}
    resources = []

    schema_files = sorted(SCHEMAS_DIR.glob("*.schema.json"))
    if not schema_files:
        raise SystemExit(f"No JSON schemas found in {SCHEMAS_DIR}")

    for schema_path in schema_files:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        jsonschema.Draft202012Validator.check_schema(schema)
        loaded[schema_path.name] = schema
        if "$id" in schema:
            resources.append((schema["$id"], Resource.from_contents(schema)))
        resources.append((schema_path.name, Resource.from_contents(schema)))
        print(f"[schema ok] {schema_path.name}")

    return loaded, Registry().with_resources(resources)


def validate_doc_against_schema(
    label: str,
    doc: Any,
    schema_name: str,
    schemas: dict[str, dict[str, Any]],
    registry: Registry,
) -> list[str]:
    validator = jsonschema.Draft202012Validator(schemas[schema_name], registry=registry)
    errors = sorted(validator.iter_errors(doc), key=lambda err: list(err.path))
    if errors:
        return [
            f"{label} ({schema_name}) at {'.'.join(str(p) for p in err.path) or '<root>'}: {err.message}"
            for err in errors
        ]
    print(f"[valid] {label} -> {schema_name}")
    return []


def check_server_topology(label: str, doc: dict[str, Any]) -> list[str]:
    failures: list[str] = []
    ha_mode = bool(doc.get("server", {}).get("ha_mode", False))
    infra = doc.get("infrastructure", {})

    for subsystem in HA_CHECK_SUBSYSTEMS:
        spec = infra.get(subsystem, {})
        backend = spec.get("backend")
        if ha_mode and backend == "in_memory":
            failures.append(
                f"{label}: server.ha_mode=true forbids infrastructure.{subsystem}.backend=in_memory"
            )
        if backend in EXTERNAL_ENDPOINT_BACKENDS and not str(spec.get("endpoint", "")).strip():
            failures.append(
                f"{label}: infrastructure.{subsystem}.endpoint is required for backend={backend}"
            )

    seen_ids: set[str] = set()
    for plugin in doc.get("plugins", []):
        pid = plugin.get("id")
        if pid in seen_ids:
            failures.append(f"{label}: duplicate plugin id `{pid}`")
        seen_ids.add(pid)
        endpoint = str(plugin.get("endpoint", ""))
        if "plugin-runner" in endpoint and f"/plugins/{pid}" not in endpoint:
            failures.append(
                f"{label}: plugin `{pid}` endpoint `{endpoint}` must include path prefix `/plugins/{pid}`"
            )

    return failures


def validate_plugin_runner_config(label: str, doc: Any) -> list[str]:
    failures: list[str] = []
    if not isinstance(doc, dict):
        return [f"{label}: plugin-runner.yaml must be a YAML mapping"]
    plugins = doc.get("plugins")
    if not isinstance(plugins, list) or not plugins:
        return [f"{label}: plugin-runner.yaml must declare at least one plugin"]
    seen_mounts: set[str] = set()
    for entry in plugins:
        if not isinstance(entry, dict) or not entry.get("enabled", True):
            continue
        mount_id = str(entry.get("id") or entry.get("kind") or "").strip()
        if not mount_id:
            failures.append(f"{label}: plugin entry missing `kind`/`id`")
            continue
        if mount_id in seen_mounts:
            failures.append(f"{label}: duplicate mounted plugin id `{mount_id}`")
        seen_mounts.add(mount_id)
    if not failures:
        print(f"[runner ok] {label} ({len(seen_mounts)} mounted plugins)")
    return failures


def validate_compose_stacks(
    schemas: dict[str, dict[str, Any]],
    registry: Registry,
) -> list[str]:
    failures: list[str] = []

    for stack_name, expected_ha in (("single-node", False), ("ha-postgres", True)):
        stack_dir = ROOT / "compose" / stack_name
        compose_path = stack_dir / "docker-compose.yml"
        compose_doc = yaml.safe_load(compose_path.read_text(encoding="utf-8"))
        if not isinstance(compose_doc, dict) or "services" not in compose_doc:
            failures.append(f"{compose_path}: invalid docker-compose.yml structure")
            continue
        services = compose_doc["services"]
        print(f"[compose ok] compose/{stack_name}/docker-compose.yml ({len(services)} services)")

        # Verify ops-ui is isolated to 127.0.0.1
        ops_ui = services.get("ops-ui", {})
        ops_ports = ops_ui.get("ports", [])
        if not ops_ports or not all(str(p).startswith("127.0.0.1:") for p in ops_ports):
            failures.append(
                f"{compose_path}: ops-ui ports must bind strictly to 127.0.0.1 (got {ops_ports!r})"
            )

        if expected_ha:
            core_replicas = [name for name in services if name.startswith("core")]
            if len(core_replicas) < 2:
                failures.append(
                    f"{compose_path}: HA compose stack must declare at least 2 core replicas (found {core_replicas})"
                )
            if "postgres" not in services:
                failures.append(f"{compose_path}: HA compose stack must declare postgres service")

        # Verify plugin-runner mounts plugin-runner.yaml and web/ops configure upstream proxies
        runner_svc = services.get("plugin-runner", {})
        runner_vols = [str(v) for v in runner_svc.get("volumes", [])]
        if not any("plugin-runner.yaml" in v for v in runner_vols):
            failures.append(
                f"{compose_path}: plugin-runner service must mount plugin-runner.yaml"
            )
        web_env = services.get("client-web", {}).get("environment", {})
        if not web_env.get("SUYORI_CORE_UPSTREAM") or not web_env.get("SUYORI_PLUGIN_RUNNER_UPSTREAM"):
            failures.append(
                f"{compose_path}: client-web must set SUYORI_CORE_UPSTREAM and SUYORI_PLUGIN_RUNNER_UPSTREAM"
            )
        ops_env = ops_ui.get("environment", {})
        if not ops_env.get("SUYORI_OPS_UPSTREAM"):
            failures.append(f"{compose_path}: ops-ui must set SUYORI_OPS_UPSTREAM")

        config_dir = stack_dir / "config"
        runner_cfg_path = config_dir / "plugin-runner.yaml"
        if not runner_cfg_path.is_file():
            failures.append(f"compose/{stack_name}/config/plugin-runner.yaml: missing runner config")
        else:
            failures.extend(
                validate_plugin_runner_config(
                    f"compose/{stack_name}/config/plugin-runner.yaml",
                    yaml.safe_load(runner_cfg_path.read_text(encoding="utf-8")),
                )
            )
        for filename, schema_name in CONFIG_SCHEMA_MAP.items():
            cfg_path = config_dir / filename
            doc = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
            label = f"compose/{stack_name}/config/{filename}"
            failures.extend(validate_doc_against_schema(label, doc, schema_name, schemas, registry))
            if filename == "server.yaml" and isinstance(doc, dict):
                failures.extend(check_server_topology(label, doc))
                actual_ha = bool(doc.get("server", {}).get("ha_mode"))
                if actual_ha != expected_ha:
                    failures.append(
                        f"{label}: expected server.ha_mode={expected_ha}, got {actual_ha}"
                    )
                infra = doc.get("infrastructure", {})
                if expected_ha:
                    for sub in (*HA_CHECK_SUBSYSTEMS, "outbox_queue"):
                        if infra.get(sub, {}).get("backend") != "postgres":
                            failures.append(
                                f"{label}: HA stack must configure infrastructure.{sub}.backend=postgres"
                            )
                else:
                    for sub in HA_CHECK_SUBSYSTEMS:
                        if infra.get(sub, {}).get("backend") != "in_memory":
                            failures.append(
                                f"{label}: single-node stack expected infrastructure.{sub}.backend=in_memory"
                            )

    return failures


def validate_kubernetes_manifests(
    schemas: dict[str, dict[str, Any]],
    registry: Registry,
) -> list[str]:
    failures: list[str] = []
    k8s_dir = ROOT / "kubernetes" / "base"

    found_ops_netpol = False
    for path in sorted(k8s_dir.glob("*.yaml")):
        docs = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8")) if d is not None]
        if not docs:
            failures.append(f"{path}: empty YAML manifest")
            continue
        print(f"[k8s ok] kubernetes/base/{path.name} ({len(docs)} doc(s))")

        for doc in docs:
            kind = doc.get("kind")
            if kind == "ConfigMap" and isinstance(doc.get("data"), dict):
                for key, schema_name in CONFIG_SCHEMA_MAP.items():
                    if key not in doc["data"]:
                        failures.append(f"kubernetes/base/{path.name}: missing ConfigMap key `{key}`")
                        continue
                    embedded = yaml.safe_load(doc["data"][key])
                    label = f"kubernetes/base/{path.name}::{key}"
                    failures.extend(
                        validate_doc_against_schema(label, embedded, schema_name, schemas, registry)
                    )
                    if key == "server.yaml" and isinstance(embedded, dict):
                        failures.extend(check_server_topology(label, embedded))
            elif kind == "NetworkPolicy":
                for rule in doc.get("spec", {}).get("ingress", []):
                    ports = [p.get("port") for p in rule.get("ports", [])]
                    if 9090 in ports and rule.get("from"):
                        found_ops_netpol = True

    if not found_ops_netpol:
        failures.append(
            "kubernetes/base/networkpolicy.yaml: missing NetworkPolicy ingress rule isolating ops port 9090"
        )

    overlay_dir = ROOT / "kubernetes" / "overlays" / "ha-full"
    if not overlay_dir.is_dir():
        failures.append("kubernetes/overlays/ha-full: missing ha-full overlay directory")
        return failures

    kustomization_path = overlay_dir / "kustomization.yaml"
    if not kustomization_path.is_file():
        failures.append("kubernetes/overlays/ha-full/kustomization.yaml: missing Kustomization file")
    else:
        kust_doc = yaml.safe_load(kustomization_path.read_text(encoding="utf-8")) or {}
        for res in kust_doc.get("resources", []):
            res_path = (overlay_dir / str(res)).resolve()
            if not res_path.exists():
                failures.append(f"kubernetes/overlays/ha-full/kustomization.yaml: missing resource `{res}`")

    found_operator_instance = False
    for path in sorted(overlay_dir.glob("*.yaml")):
        docs = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8")) if d is not None]
        if not docs:
            failures.append(f"{path}: empty YAML manifest")
            continue
        print(f"[k8s overlay ok] kubernetes/overlays/ha-full/{path.name} ({len(docs)} doc(s))")

        for doc in docs:
            kind = doc.get("kind")
            api_version = doc.get("apiVersion")
            if kind == "NetworkPolicy" and path.name == "networkpolicy-bridges.yaml":
                for rule in doc.get("spec", {}).get("ingress", []):
                    ports = [p.get("port") for p in rule.get("ports", [])]
                    if 9090 in ports:
                        failures.append(
                            "kubernetes/overlays/ha-full/networkpolicy-bridges.yaml: bridges must never access ops port 9090"
                        )
            elif api_version == "suyori.io/v1alpha1" and kind == "SuyoriInstance":
                found_operator_instance = True
                spec = doc.get("spec", {})
                if spec.get("ha_mode"):
                    infra = spec.get("infrastructure", {})
                    for sub in HA_CHECK_SUBSYSTEMS:
                        if infra.get(sub, {}).get("backend") == "in_memory":
                            failures.append(
                                f"kubernetes/overlays/ha-full/{path.name}: SuyoriInstance ha_mode=true forbids {sub}=in_memory"
                            )

    if not found_operator_instance:
        failures.append("kubernetes/overlays/ha-full/operator-example.yaml: missing SuyoriInstance example CRD")

    return failures


def validate_helm_and_bom() -> list[str]:
    failures: list[str] = []

    chart_path = ROOT / "charts" / "suyori" / "Chart.yaml"
    values_path = ROOT / "charts" / "suyori" / "values.yaml"
    chart_doc = yaml.safe_load(chart_path.read_text(encoding="utf-8"))
    values_doc = yaml.safe_load(values_path.read_text(encoding="utf-8"))

    if chart_doc.get("apiVersion") != "v2" or chart_doc.get("name") != "suyori":
        failures.append(f"{chart_path}: expected Helm v2 chart named suyori")
    else:
        print(f"[helm ok] charts/suyori/Chart.yaml (v{chart_doc.get('version')})")

    if not isinstance(values_doc, dict) or values_doc.get("replicaCount", 0) < 1:
        failures.append(f"{values_path}: invalid Helm values.yaml")
    else:
        print("[helm ok] charts/suyori/values.yaml")

    for tmpl in (
        "_helpers.tpl",
        "deployment-core.yaml",
        "service-core.yaml",
        "networkpolicy-ops.yaml",
        "configmap.yaml",
    ):
        tmpl_path = ROOT / "charts" / "suyori" / "templates" / tmpl
        if not tmpl_path.is_file() or not tmpl_path.read_text(encoding="utf-8").strip():
            failures.append(f"charts/suyori/templates/{tmpl}: missing or empty template")
        else:
            print(f"[helm template ok] charts/suyori/templates/{tmpl}")

    failures.extend(verify_bom.verify_bom(check_remote=False))

    return failures


def validate_e2e_configs(
    schemas: dict[str, dict[str, Any]],
    registry: Registry,
) -> list[str]:
    failures: list[str] = []
    e2e_cfg_dir = ROOT / "e2e" / "config"
    if not e2e_cfg_dir.is_dir():
        return ["e2e/config: missing end-to-end configuration directory"]
    for filename, schema_name in CONFIG_SCHEMA_MAP.items():
        cfg_path = e2e_cfg_dir / filename
        doc = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
        label = f"e2e/config/{filename}"
        failures.extend(validate_doc_against_schema(label, doc, schema_name, schemas, registry))
        if filename == "server.yaml" and isinstance(doc, dict):
            failures.extend(check_server_topology(label, doc))
    runner_path = e2e_cfg_dir / "plugin-runner.yaml"
    failures.extend(
        validate_plugin_runner_config(
            "e2e/config/plugin-runner.yaml",
            yaml.safe_load(runner_path.read_text(encoding="utf-8")),
        )
    )
    return failures


def main() -> int:
    schemas, registry = load_schemas()
    failures: list[str] = []
    failures.extend(validate_compose_stacks(schemas, registry))
    failures.extend(validate_e2e_configs(schemas, registry))
    failures.extend(validate_kubernetes_manifests(schemas, registry))
    failures.extend(validate_helm_and_bom())

    if failures:
        print("DEPLOY VALIDATION FAILED:", file=sys.stderr)
        for item in failures:
            print(f"  - {item}", file=sys.stderr)
        return 1

    print("All deploy schemas, HA topology invariants, manifests, Helm metadata, and BOM checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
