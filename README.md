# Suyori deployments

Choose a [Compose stack](#compose), a [Kustomize base or Helm chart](#kubernetes), or the [isolated browser, SDK, and native tests](#verification).
The [v1.1.1 release bill of materials](./bom/v1.1.1.yaml) (also tracked at [bom/v1.yaml](./bom/v1.yaml)) records the frozen source revisions, licenses, and immutable OCI image digests used by these deployments. See the [operator documentation](https://github.com/suyori-project/docs) for deployment and configuration guidance.

## Compose

- [Single node](./compose/single-node/) runs one Core with a durable PostgreSQL outbox. Its cache, presence, event bus and leases are in memory.
- [HA with PostgreSQL](./compose/ha-postgres/) shares all five backends across two Core replicas. The web and ops proxies use the first replica. Supply a health-aware upstream for automatic failover.

In the chosen directory, create `media/` and a private `secrets/` directory. Mount media read-only. Provision the following files from your secret store, readable by the containers that use them.

| Files under `secrets/` | Purpose |
| --- | --- |
| `postgres-password`, `postgres-dsn` | PostgreSQL password and matching connection URI for user and database `suyori` at `postgres:5432`. Include `sslrootcert=/run/secrets/postgres_ca` in the URI query. |
| `postgres.crt`, `postgres.key`, `postgres-ca.crt` | Server certificate with DNS SAN `postgres`, private key and trusted CA for full verification. |
| `token-kek`, `session-signing-key`, `storage-signing-key` | Three distinct persistent keys shared by replicas. Keep them stable across restarts. |
| `relay-ticket-signing-key`, `relay-control-auth-token` | Shared HMAC ticket signing key (≥ 16 bytes) and bearer token shared strictly between Core and `media-relay`. |
| `oidc-client-secret`, `anilist-client-secret` | Credentials for the registered applications. |

Set the matching issuer and client IDs in `config/plugin-runner.yaml` and register the web callback URLs with your providers. Configure the browser origin in `config/server.yaml` and the storage URL base in `config/plugin-runner.yaml` together. The default web address is [localhost:3000](http://localhost:3000). Review published ports before exposing the stack to a network. Keep Ops UI on [loopback:8090](http://127.0.0.1:8090) and Core's internal ops port off the public network.

```bash
docker compose config --quiet
docker compose up -d
docker compose ps
```

The runner loads a [pinned Fribb mapping dataset](https://github.com/Fribb/anime-lists/tree/e16607d1ebd757222d8368ff7b91bbfb4c03945a) over HTTPS. For offline startup, mount a local dataset and set `dataset_paths` or persist an already populated `cache_dir` across container replacements. Check mapping health in Ops UI. AniSkip is enabled. To add authenticated subtitles, follow the [plugin runner configuration](https://github.com/suyori-project/plugin-runner) and mount the required credentials as files. Register each plugin at its own `/plugins/<id>` endpoint in Core.

## Kubernetes

The [Kustomize base](./kubernetes/base/) expects an external PostgreSQL instance, a `suyori-core-secrets` Secret, and a separate `suyori-media-relay-secrets` Secret (containing `ticket-signing-key` and `control-auth-token`) shared strictly between Core and `media-relay`. Mount the CA referenced by the DSN. Replace the example hosts, issuer and application IDs, and supply a read-only media volume. The mapping cache uses ephemeral storage by default. Use a network policy provider and restrict access to the ops gateway, relay-control listener, and monitoring namespaces.

The [HA overlay](./kubernetes/overlays/ha-full/) adds both bridges and registers the FFmpeg worker with Core. Render with kubectl 1.36.4 (Kustomize 5.8.1) or a compatible version that supports replacements in embedded YAML. Set `SUYORI_WORKER_PUBLIC_BASE_URL` to the browser origin and restrict `SUYORI_MEDIA_RELAY_ORIGIN` to the internal `media-relay` Service origin (zero provider CDN allowlists). Route `/media/` to `media-relay` and only `/sessions/` to the worker through the web proxy, disabling request logging for signed URLs. Hardware acceleration and full video transcodes are off by default.

The [Helm chart](./charts/suyori/) installs Core with two replicas, an internal Ops Service, an isolated Relay Control Service, and a horizontally scalable `media-relay` Deployment + HPA. Supply `existingSecret` (`suyori-core-secrets`), `mediaRelay.existingSecret` (`suyori-media-relay-secrets`), and set `config.corsAllowedOrigins`. Point `config.pluginRunnerEndpoint` at a separately deployed runner. The chart appends each plugin path. Keep the public, ops, and relay-control ports distinct and allow monitoring only from the configured namespace.

The [operator example](./kubernetes/overlays/ha-full/operator-example.yaml) replaces the static Core and `media-relay` Deployments. Install the matching [controller and CRDs](https://github.com/suyori-project/operator) first. Provide `suyori-postgres-secret` with `dsn` and `ca.crt`, `suyori-security-secret` with `token-kek` and `session-signing-key`, and `suyori-media-relay-secrets` with `ticket-signing-key` and `control-auth-token`. The DSN must reference the mounted CA at `/run/secrets/postgres/ca.crt`. Keep the runner and worker available at the endpoints in the example. Avoid running both Core controllers against overlapping pod selectors.

### Optional compatibility bridges

The HA overlay runs two replicas each of the [Jellyfin](https://github.com/suyori-project/bridge-jellyfin) and [WebDAV](https://github.com/suyori-project/bridge-webdav) bridges. Use the base if you do not need them. Supply these resources in the `suyori` namespace before applying the overlay.

| Resource | Key | Value |
| --- | --- | --- |
| ConfigMap `suyori-bridge-settings` | `core-https-origin` | HTTPS origin serving Core's Public API |
| ConfigMap `suyori-bridge-settings` | `core-ca.crt` | PEM trust bundle for that origin |
| ConfigMap `suyori-bridge-settings` | `jellyfin-https-origin` | Client-facing HTTPS origin of the Jellyfin bridge |
| Secret `suyori-jellyfin` | `jellyfin-ticket-key` | Standard base64 text encoding 32 random bytes, shared across replicas |

Terminate TLS at a trusted gateway. The bridge policy admits port 8081 from namespaces labeled `suyori.io/ingress-gateway=true`. Disable logging of credentials, request targets and redirects. Clients must trust the signed media origins and drop bridge credentials on cross-origin redirects. Follow each bridge's instructions for profile login and supported playback features.

## Verification

The validation tools use Python 3.11 or newer, PyYAML, jsonschema, referencing and yamllint. The [schemas](./schemas/v1/) come from [contracts](https://github.com/suyori-project/contracts).

```bash
yamllint .
python3 scripts/validate_deploy.py
python3 scripts/verify_bom.py
python3 -m unittest discover -s scripts/tests -v
bash scripts/render.sh
```

Use `python3 scripts/verify_bom.py --bom bom/v1.1.1.yaml --check-remote` for GitHub commit lookups and transitive pin checks, and `python3 scripts/verify_images.py --bom bom/v1.1.1.yaml` with Skopeo and the GitHub CLI for anonymous GHCR manifest digest, platform, and SLSA build provenance checks. The rendering check uses Helm 3, kubectl and kubeconform with strict Kubernetes 1.36.4 schemas. See [the CI installer](./scripts/ci-tools.sh) for tested versions.

### Cluster and restore checks

Run these on a Linux host with Git, OpenSSL, Python, the validation tools and Docker. The cluster test also needs kind. Set `CONTAINER_RUNTIME=podman` for Podman with kind's rootless prerequisites.

```bash
python3 -Bu e2e/kind/run.py
python3 -Bu e2e/portability.py
```

The [cluster test](./e2e/kind/) uses a new single-node cluster, an isolated kubeconfig and temporary credentials. It checks the HA overlay, a Helm release and the separate operator example. It also tests which clients can reach each port and checks that a replacement Core pod detects a worker outage and recovery. Test your own network policy provider, storage and multi-node failover before production use.

The [restore test](./e2e/portability.py) builds the CLI at the BOM revision. It replaces only its own disposable PostgreSQL volume. It exports over TLS, verifies the archive, dry-runs the import, compares the restored export byte for byte and replays it after restart. This checks a viewer's portable data. A full database restore requires a separate backup.

### Browser and native checks

The [browser suite](./e2e/) runs Chromium and Firefox against the pinned services, two Core replicas, PostgreSQL over TLS and isolated provider fixtures. Each suite starts with fresh credentials, media and database state. Use Docker Compose or Podman Compose, OpenSSL, Python 3, FFmpeg with AV1, Opus, H.264 and AAC encoders, ffprobe, Fontconfig and DejaVu Sans.

- `playback` tests two-user isolation, a pending tracker write across a hard restart, rendered subtitles, room synchronization, Firefox remux, version selection, offline replay and cleanup.
- [`ecosystem`](./e2e/ecosystem/) tests search, SmartViews, catalogs and recommendations across Anime, Show and Movie. It links four trackers over HTTPS callbacks, restarts both replicas with unresolved changes and checks the browser's decisions in PostgreSQL and both affected upstreams. It also compares ranked releases against a second profile and checks the selected payloads with a test-only source service.
- [`parity`](./e2e/parity/) lists releases on one Core replica and selects a shared result on another. It checks how Core handles duplicate releases, per-episode limits and device capabilities. With the worker stopped, the test reports a failed redirect to Core, then decodes and seeks through another release in the browser. Two simultaneous players request different codecs for the next episode. After the worker recovers, the test verifies audio conversion without re-encoding the video. It also covers opt-in acquisition, airing dates, sequels, subtitle matching and the lifetime of preview images. Install the Python validation dependencies listed above and use an FFmpeg build with 10-bit libx265, E-AC-3 encoding and the libass subtitle filter.
- `provisioning` signs in two viewers in a test directory. It checks role changes and session revocation through both Core replicas, restarts the runner and Core, and checks reactivation and deletion. It uses a private TLS listener and the Python validation dependencies listed above. Provisioning stays disabled in the default stacks.
- The separate [interop suite](./e2e/interop/) checks Jellyfin and rclone over TLS, signed multipart NNTP playback, durable webhook delivery and consent with a Discord IPC test peer. It uses generated media and local protocol fixtures. It does not check visibility in a signed-in Discord client. Install the Python validation dependencies listed above.

```bash
# Run playback and ecosystem
./e2e/run.sh
# Run one browser during development
E2E_BROWSER=firefox ./e2e/run.sh
# Run only the multi-provider suite
E2E_SUITE=ecosystem ./e2e/run.sh
# Check discovery, playback recovery and episode schedules
E2E_SUITE=parity ./e2e/run.sh
# Run the directory lifecycle in both browsers
E2E_SUITE=provisioning ./e2e/run.sh
# Run both browsers with the optional services
E2E_SUITE=interop ./e2e/run.sh
```

The [native suite](./e2e/native/) builds the pinned client-core example, desktop executable and Android Kotlin/UniFFI capability exporter in a temporary directory. It requires the browser suite's host tools, plus curl, Git, stable Rust, JDK 21, Python validation dependencies and an FFmpeg build with libx265 and AAC. Run it on Linux with network access to fetch the pinned sources and build dependencies.

The [SDK interoperability suite](./e2e/sdk-interop/) fetches `sdk-rust`, `sdk-go`, `sdk-ts`, and `sdk-python` at their pinned BOM commits, verifies their `contracts.lock` alignment, and exercises live ConnectRPC calls (both JSON and binary Protobuf) against pinned Core and `plugin-runner` containers.

```bash
./e2e/native/run.sh
./e2e/sdk-interop/run.sh
```

The test uses a temporary CA, loopback ports and a dedicated database. It signs in with OIDC and PKCE, restores credentials, replays offline progress, waits for a real bearer expiry and checks revocation after logout. It asks Core to select a stream for a generated 10-bit HEVC Matroska file with embedded ASS subtitles. Both clients must negotiate direct playback with no worker transform requests.

The Android export uses a specified HEVC Main 10 decoder profile. For actual device and display playback checks, see [Android](https://github.com/suyori-project/client-android) and [desktop](https://github.com/suyori-project/client-desktop).

See the [contribution guide](https://github.com/suyori-project/.github/blob/main/CONTRIBUTING.md). This repository is licensed under Apache-2.0.
