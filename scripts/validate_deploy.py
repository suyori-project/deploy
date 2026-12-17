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

        config_dir = stack_dir / "config"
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

    bom_path = ROOT / "bom" / "v1.yaml"
    bom_doc = yaml.safe_load(bom_path.read_text(encoding="utf-8"))
    if (
        not isinstance(bom_doc, dict)
        or bom_doc.get("apiVersion") != "suyori.io/v1"
        or bom_doc.get("kind") != "ReleaseBillOfMaterials"
        or bom_doc.get("contract_version") != "v1"
    ):
        failures.append(f"{bom_path}: invalid BOM header")
    else:
        components = bom_doc.get("components", [])
        if not isinstance(components, list) or len(components) < 10:
            failures.append(f"{bom_path}: expected Phase 1 public component entries")
        else:
            seen: set[str] = set()
            for comp in components:
                name = comp.get("name")
                if not name or name in seen:
                    failures.append(f"{bom_path}: invalid or duplicate component `{name}`")
                seen.add(name)
                if comp.get("contract_version") != "v1":
                    failures.append(f"{bom_path}: component `{name}` must target contract_version v1")
                if not comp.get("license_spdx"):
                    failures.append(f"{bom_path}: component `{name}` missing license_spdx")
            print(f"[bom ok] bom/v1.yaml ({len(components)} public components)")

    return failures


def main() -> int:
    schemas, registry = load_schemas()
    failures: list[str] = []
    failures.extend(validate_compose_stacks(schemas, registry))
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
