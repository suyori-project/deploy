#!/usr/bin/env python3
"""Validate embedded configuration after Helm or Kustomize renders it."""

import sys
from typing import TextIO

import yaml
from services import check_services, check_worker
from topology import check_server_topology, validate_plugin_runner_config
from validate_deploy import (
    CONFIG_SCHEMA_MAP,
    load_schemas,
    validate_doc_against_schema,
)


def check_manifest(stream: TextIO) -> list[str]:
    schemas, registry = load_schemas()
    resources = [doc for doc in yaml.safe_load_all(stream) if doc]
    failures = check_services(resources)
    found = False
    for obj in resources:
        if not obj or obj.get("kind") != "ConfigMap":
            continue
        data = obj.get("data", {})
        name = obj["metadata"]["name"]
        if "plugin-runner.yaml" in data:
            runner = yaml.safe_load(data["plugin-runner.yaml"])
            failures.extend(
                validate_plugin_runner_config(
                    name, runner, yaml.safe_load(data.get("server.yaml", ""))
                )
            )
        for key, schema in CONFIG_SCHEMA_MAP.items():
            if key not in data:
                continue
            label = f"{name}/{key}"
            doc = yaml.safe_load(data[key])
            errors = validate_doc_against_schema(label, doc, schema, schemas, registry)
            failures.extend(errors)
            if key == "server.yaml":
                found = True
                if not errors:
                    failures.extend(check_server_topology(label, doc))
                    namespace = obj["metadata"].get("namespace", "default")
                    failures.extend(check_worker(doc, namespace, resources))
    if not found:
        failures.append("No server.yaml ConfigMap in the rendered resources")
    return failures


if __name__ == "__main__":
    errors = check_manifest(sys.stdin)
    if errors:
        raise SystemExit("\n".join(errors))
