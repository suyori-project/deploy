# Suyori Deploy

Declarative deployment stacks, Kubernetes manifests, Helm chart, end-to-end integration harness, and release compatibility matrix for [Suyori](https://github.com/suyori-project), licensed under `Apache-2.0`.

All configurations in this repository are validated in CI against the v1 Draft 2020-12 JSON Schemas from [`suyori-project/contracts`](https://github.com/suyori-project/contracts) and tested against live multi-container deployments.

## Contents

- [`compose/single-node/`](./compose/single-node/) — Single-instance Docker Compose stack mounting `plugin-runner.yaml` behind `/plugins/<id>`, file-mounted secrets (`/run/secrets/...`), `client-web` API/media proxying, and `ops-ui` isolated to `127.0.0.1:8090`.
- [`compose/ha-postgres/`](./compose/ha-postgres/) — Multi-replica Docker Compose stack running two `suyori-core` instances (`ha_mode: true`) backed by PostgreSQL 17 for event distribution, caching, presence, job leases, and the durable outbox.
- [`e2e/`](./e2e/) — Full multi-container Playwright end-to-end verification suite exercising real PostgreSQL 17, `plugin-runner`, `core`, `client-web`, `ops-ui`, RS256 OIDC PKCE login for two isolated users, bidirectional AniList sync + deletion diffing, hard `core` container restart persistence, real Chromium video + subtitle playback, and circuit-breaker fault recovery.
- [`kubernetes/base/`](./kubernetes/base/) — Kustomize base manifests including `plugin-runner.yaml`, health/readiness probes, and `NetworkPolicy` isolation restricting the internal `OpsService` port (`9090`) to `ops-ui` and monitoring workloads.
- [`kubernetes/overlays/ha-full/`](./kubernetes/overlays/ha-full/) — Experimental preview overlay for optional post-Milestone 1 components (`worker-ffmpeg`, `bridge-jellyfin`, `bridge-webdav`, and operator CRDs).
- [`charts/suyori/`](./charts/suyori/) — Helm v3 chart for `suyori-core` with declarative `ConfigMap`, separated public and ops `Service` definitions, and optional ops `NetworkPolicy`.
- [`bom/v1.yaml`](./bom/v1.yaml) — Release compatibility Bill of Materials pinning revisions, licenses, and OCI container images across public components.
- [`schemas/v1/`](./schemas/v1/) — Vendored v1 JSON Schemas used by [`scripts/validate_deploy.py`](./scripts/validate_deploy.py).

## Validation

```bash
yamllint .
python3 scripts/validate_deploy.py
python3 scripts/verify_bom.py

# Run full multi-container Playwright suite locally (requires sibling repo checkouts & Docker/Podman)
./e2e/run.sh
```

## Documentation & Contracts

- Operator setup and configuration guides: [`suyori-project/docs`](https://github.com/suyori-project/docs)
- Wire contracts and schemas (`v1`): [`suyori-project/contracts`](https://github.com/suyori-project/contracts)
- Contribution guidelines: [`CONTRIBUTING.md`](https://github.com/suyori-project/.github/blob/main/CONTRIBUTING.md)
