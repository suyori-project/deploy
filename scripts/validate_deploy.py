#!/usr/bin/env python3
"""Validate Suyori deployment stacks, v1 JSON Schemas, HA topology invariants, and BOM."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import jsonschema
import verify_bom
import yaml
from referencing import Registry, Resource
from services import check_compose_proxies
from topology import (
    HA_CHECK_SUBSYSTEMS,
    check_server_topology,
    validate_plugin_runner_config,
)

ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = ROOT / "schemas" / "v1"

REQUIRED_SCHEMAS = (
    "catalog-bundle.schema.json",
    "config.schema.json",
    "export-manifest.schema.json",
    "export-record.schema.json",
    "shelf-bundle.schema.json",
    "smart-view-bundle.schema.json",
)

CONFIG_SCHEMA_MAP = {
    "server.yaml": "config.schema.json",
    "catalogs.yaml": "catalog-bundle.schema.json",
    "smart-views.yaml": "smart-view-bundle.schema.json",
    "shelves.yaml": "shelf-bundle.schema.json",
}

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

    missing_schemas = sorted(set(REQUIRED_SCHEMAS) - set(loaded))
    if missing_schemas:
        raise SystemExit(f"Missing required v1 JSON schemas in {SCHEMAS_DIR}: {', '.join(missing_schemas)}")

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
            relay_replicas = [
                name for name in services if name.startswith("media-relay")
            ]
            if len(relay_replicas) < 2:
                failures.append(
                    f"{compose_path}: HA compose stack must declare at least 2 media-relay replicas (found {relay_replicas})"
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
        failures.extend(check_compose_proxies(str(compose_path), services))

        config_dir = stack_dir / "config"
        runner_cfg_path = config_dir / "plugin-runner.yaml"
        if not runner_cfg_path.is_file():
            failures.append(f"compose/{stack_name}/config/plugin-runner.yaml: missing runner config")
        else:
            failures.extend(
                validate_plugin_runner_config(
                    f"compose/{stack_name}/config/plugin-runner.yaml",
                    yaml.safe_load(runner_cfg_path.read_text(encoding="utf-8")),
                    yaml.safe_load((config_dir / "server.yaml").read_text(encoding="utf-8")),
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
                for sub in (*HA_CHECK_SUBSYSTEMS, "outbox_queue"):
                    expected = "postgres" if expected_ha or sub == "outbox_queue" else "in_memory"
                    if infra.get(sub, {}).get("backend") != expected:
                        failures.append(f"{label}: expected infrastructure.{sub}.backend={expected}")
                if doc["database"]["postgres"]["tls_mode"] != "verify-full":
                    failures.append(f"{label}: PostgreSQL certificate verification is required")
                if "http://localhost:3000" not in doc["server"].get("cors_allowed_origins", []):
                    failures.append(f"{label}: missing browser origin for Watch Together")
                if not isinstance(doc.get("media_relay"), dict):
                    failures.append(f"{label}: server.yaml must declare media_relay")

    return failures


def validate_kubernetes_manifests(
    schemas: dict[str, dict[str, Any]],
    registry: Registry,
) -> list[str]:
    failures: list[str] = []
    k8s_dir = ROOT / "kubernetes" / "base"

    found_ops_netpol = False
    found_relay_control_netpol = False
    found_relay_hpa = False
    base_runner = None
    for path in sorted(k8s_dir.glob("*.yaml")):
        docs = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8")) if d is not None]
        if not docs:
            failures.append(f"{path}: empty YAML manifest")
            continue
        print(f"[k8s ok] kubernetes/base/{path.name} ({len(docs)} doc(s))")

        for doc in docs:
            kind = doc.get("kind")
            if kind == "ConfigMap" and isinstance(doc.get("data"), dict):
                base_runner = yaml.safe_load(doc["data"].get("plugin-runner.yaml", ""))
                failures.extend(validate_plugin_runner_config(
                    path.name,
                    base_runner,
                    yaml.safe_load(doc["data"].get("server.yaml", "")),
                ))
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
                        if not isinstance(embedded.get("media_relay"), dict):
                            failures.append(f"{label}: server.yaml must declare media_relay")
            elif kind == "NetworkPolicy":
                for rule in doc.get("spec", {}).get("ingress", []):
                    ports = [p.get("port") for p in rule.get("ports", [])]
                    if 9090 in ports and rule.get("from"):
                        found_ops_netpol = True
                    if 9091 in ports and rule.get("from"):
                        peers = [
                            peer.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/component")
                            for peer in rule.get("from", [])
                        ]
                        if peers == ["media-relay"]:
                            found_relay_control_netpol = True
            elif kind == "HorizontalPodAutoscaler":
                target = doc.get("spec", {}).get("scaleTargetRef", {})
                if target.get("kind") == "Deployment" and target.get("name") == "suyori-media-relay":
                    found_relay_hpa = True

    if not found_ops_netpol:
        failures.append(
            "kubernetes/base/networkpolicy.yaml: missing NetworkPolicy ingress rule isolating ops port 9090"
        )
    if not found_relay_control_netpol:
        failures.append(
            "kubernetes/base/networkpolicy.yaml: missing NetworkPolicy ingress rule isolating relay-control port 9091 strictly to media-relay"
        )
    if not found_relay_hpa:
        failures.append(
            "kubernetes/base/: missing HorizontalPodAutoscaler targeting suyori-media-relay"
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
    operator_plugins = []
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
            elif api_version == "suyori.io/v1alpha1" and kind == "SuyoriPlugin":
                spec = doc.get("spec", {})
                operator_plugins.append({"id": spec.get("plugin_id"), "endpoint": spec.get("endpoint")})
            elif api_version == "suyori.io/v1alpha1" and kind == "SuyoriCatalog":
                spec = doc.get("spec", {})
                catalog_bundle = {
                    "apiVersion": "suyori.io/v1",
                    "kind": "CatalogBundle",
                    "catalogs": spec.get("catalogs", []),
                }
                failures.extend(
                    validate_doc_against_schema(
                        f"kubernetes/overlays/ha-full/{path.name}::SuyoriCatalog",
                        catalog_bundle,
                        "catalog-bundle.schema.json",
                        schemas,
                        registry,
                    )
                )
            elif api_version == "suyori.io/v1alpha1" and kind == "SuyoriInstance":
                found_operator_instance = True
                spec = doc.get("spec", {})
                if not isinstance(spec.get("media_relay"), dict):
                    failures.append(
                        f"kubernetes/overlays/ha-full/{path.name}: SuyoriInstance must declare spec.media_relay"
                    )
                if spec.get("ha_mode"):
                    infra = spec.get("infrastructure", {})
                    for sub in (*HA_CHECK_SUBSYSTEMS, "outbox_queue"):
                        if infra.get(sub, {}).get("backend") == "in_memory":
                            failures.append(
                                f"kubernetes/overlays/ha-full/{path.name}: SuyoriInstance ha_mode=true forbids {sub}=in_memory"
                            )

    operator_server = {"plugins": operator_plugins}
    failures.extend(check_server_topology("operator-example.yaml", operator_server))
    failures.extend(validate_plugin_runner_config("operator-example.yaml", base_runner, operator_server))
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
        "deployment-media-relay.yaml",
        "service-core.yaml",
        "service-media-relay.yaml",
        "hpa-media-relay.yaml",
        "networkpolicy-ops.yaml",
        "networkpolicy-media-relay.yaml",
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
    stack = yaml.safe_load((ROOT / "e2e/docker-compose.e2e.yml").read_text(encoding="utf-8"))
    failures.extend(check_compose_proxies("e2e", stack["services"]))
    for suite in ("config", "ecosystem"):
        failures.extend(validate_suite(suite, schemas, registry))
    return failures


def validate_suite(
    suite: str, schemas: dict[str, dict[str, Any]], registry: Registry,
) -> list[str]:
    failures: list[str] = []
    e2e_cfg_dir = ROOT / "e2e" / suite
    if not e2e_cfg_dir.is_dir():
        return [f"e2e/{suite}: missing end-to-end configuration directory"]
    for filename, schema_name in CONFIG_SCHEMA_MAP.items():
        cfg_path = e2e_cfg_dir / filename
        doc = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
        label = f"e2e/{suite}/{filename}"
        failures.extend(validate_doc_against_schema(label, doc, schema_name, schemas, registry))
        if filename == "server.yaml" and isinstance(doc, dict):
            failures.extend(check_server_topology(label, doc))
    runner_path = e2e_cfg_dir / "plugin-runner.yaml"
    failures.extend(
        validate_plugin_runner_config(
            f"e2e/{suite}/plugin-runner.yaml",
            yaml.safe_load(runner_path.read_text(encoding="utf-8")),
            yaml.safe_load((e2e_cfg_dir / "server.yaml").read_text(encoding="utf-8")),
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
