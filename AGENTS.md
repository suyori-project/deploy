# Repository Instructions (`deploy`)

## Scope
Declarative deployment stacks, Kustomize manifests, Helm v3 chart, release Bill of Materials, and schema validation tooling for Suyori (`Apache-2.0`).

## Architectural Rules
- Validate every `server.yaml`, `catalogs.yaml`, `smart-views.yaml`, and `shelves.yaml` (including embedded Kubernetes `ConfigMap` payloads) against `schemas/v1/*.schema.json` and enforce startup HA invariants.
- Keep `server.ops_listen` (`9090`) and `ops-ui` (`8090`) isolated on loopback (`127.0.0.1`) in Compose stacks and protected by `NetworkPolicy` in Kubernetes and Helm manifests.
- Reference all credentials via mounted secret files (`file:///run/secrets/...`), never inline secrets or database passwords in YAML configs.
- Remain 100% protocol-generic and strictly public; never mention private repositories, private plugins, unofficial scrapers, or commercial debrid providers.

## Workflow
- Run `yamllint .` and `python3 scripts/validate_deploy.py` before committing, and sign commits (`git commit -S`).
