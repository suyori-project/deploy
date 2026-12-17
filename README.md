# Suyori Deploy

Declarative deployment stacks, Kubernetes manifests, Helm chart, and release compatibility matrix for [Suyori](https://github.com/suyori-project), licensed under `Apache-2.0`.

All example configurations in this repository are validated in CI against the v1 Draft 2020-12 JSON Schemas from [`suyori-project/contracts`](https://github.com/suyori-project/contracts) and enforce Suyori's high-availability topology invariants.

## Contents

- [`compose/single-node/`](./compose/single-node/) — Single-instance Docker Compose stack using in-memory coordination defaults (`ha_mode: false`), file-mounted secrets (`/run/secrets/...`), and `ops-ui` isolated to `127.0.0.1:8090`.
- [`compose/ha-postgres/`](./compose/ha-postgres/) — Multi-replica Docker Compose stack running two `suyori-core` instances (`ha_mode: true`) backed by PostgreSQL 17 for event distribution, caching, presence, job leases, and the durable outbox.
- [`kubernetes/base/`](./kubernetes/base/) — Kustomize base manifests including `NetworkPolicy` isolation restricting the internal `OpsService` port (`9090`) to `ops-ui` and monitoring workloads.
- [`kubernetes/overlays/ha-full/`](./kubernetes/overlays/ha-full/) — Kustomize overlay adding `worker-ffmpeg`, stateless `bridge-jellyfin` and `bridge-webdav` deployments with public-API-only network policy, plus example `suyori.io/v1alpha1` operator CRDs.
- [`charts/suyori/`](./charts/suyori/) — Helm v3 chart for `suyori-core` with declarative `ConfigMap`, separated public and ops `Service` definitions, and optional ops `NetworkPolicy`.
- [`bom/v1.yaml`](./bom/v1.yaml) — Release compatibility Bill of Materials pinning revisions, licenses, and OCI container images across all public v1 components.
- [`schemas/v1/`](./schemas/v1/) — Vendored v1 JSON Schemas used by [`scripts/validate_deploy.py`](./scripts/validate_deploy.py).

## Validation

```bash
yamllint .
python3 scripts/validate_deploy.py
python3 scripts/verify_bom.py
```

## Documentation & Contracts

- Operator setup and configuration guides: [`suyori-project/docs`](https://github.com/suyori-project/docs)
- Wire contracts and schemas (`v1`): [`suyori-project/contracts`](https://github.com/suyori-project/contracts)
- Contribution guidelines: [`CONTRIBUTING.md`](https://github.com/suyori-project/.github/blob/main/CONTRIBUTING.md)
