#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
if [[ -n "${COMPOSE_CMD:-}" ]]; then
  read -r -a COMPOSE <<< "$COMPOSE_CMD"
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v podman-compose >/dev/null 2>&1; then
  COMPOSE=(podman-compose)
elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
  COMPOSE=(podman compose)
else
  echo "A Docker or Podman Compose provider is required" >&2
  exit 1
fi

case "${E2E_BROWSER:-both}" in
  both)
    E2E_BROWSER=chromium "$SCRIPT_DIR/run.sh"
    E2E_BROWSER=firefox "$SCRIPT_DIR/run.sh"
    exit 0
    ;;
  chromium|firefox) ;;
  *) echo "Expected E2E_BROWSER=chromium, firefox or both" >&2; exit 2 ;;
esac
export E2E_BROWSER
case "${E2E_SUITE:-both}" in
  both)
    E2E_SUITE=playback "$SCRIPT_DIR/run.sh"
    E2E_SUITE=ecosystem "$SCRIPT_DIR/run.sh"
    exit 0
    ;;
  playback|interop|provisioning|parity|visual|webgpu) export E2E_CONFIG_DIR=config ;;
  ecosystem) export E2E_CONFIG_DIR=ecosystem ;;
  *) echo "Expected E2E_SUITE=playback, ecosystem, interop, provisioning, parity, visual, webgpu or both" >&2; exit 2 ;;
esac
export E2E_SUITE
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-suyori-e2e-$E2E_BROWSER-$$}"
if [[ "$E2E_SUITE" == provisioning ]]; then
  # The runner owns private directory records and lock files.
  RUNTIME_DIR="$(mktemp -d "${TMPDIR:-/tmp}/suyori-directory.XXXXXXXX")"
else
  RUNTIME_DIR="$(mktemp -d "$SCRIPT_DIR/.runtime.XXXXXXXX")"
fi
export E2E_RUNTIME_DIR="$RUNTIME_DIR"
export E2E_VISUAL_HOST_DIR="${E2E_VISUAL_HOST_DIR:-$SCRIPT_DIR/visual-artifacts}"
mkdir -p "$E2E_VISUAL_HOST_DIR"
chmod 0777 "$E2E_VISUAL_HOST_DIR" || true

COMPOSE_FILE_PATH="$SCRIPT_DIR/docker-compose.e2e.yml"
compose() {
  "${COMPOSE[@]}" -f "$COMPOSE_FILE_PATH" "$@"
}

cleanup() {
  local status=$?
  if ! compose down -v --remove-orphans; then
    echo "E2E container cleanup failed" >&2
    status=1
  fi
  rm -rf "$RUNTIME_DIR"
  exit "$status"
}
trap cleanup EXIT

echo "=== Preparing ephemeral E2E secrets and media fixture ==="
if [[ "$E2E_SUITE" == parity ]]; then
  E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
  bash ./prepare-receiver.sh "$RUNTIME_DIR"
  bash ./make-media.sh "$RUNTIME_DIR/media"
  bash ./parity/compatibility.sh generate "$RUNTIME_DIR"
  chmod 0644 "$RUNTIME_DIR/media/"*
  python3 ./parity/stack.py "$RUNTIME_DIR"
  COMPOSE_FILE_PATH="$RUNTIME_DIR/compose.yml"
elif [[ "$E2E_SUITE" == interop ]]; then
  E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
  bash ./interop/prepare.sh "$RUNTIME_DIR"
  python3 ./interop/stack.py "$RUNTIME_DIR"
  COMPOSE_FILE_PATH="$RUNTIME_DIR/compose.yml"
elif [[ "$E2E_SUITE" == provisioning ]]; then
  E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
  python3 ./provisioning/stack.py "$RUNTIME_DIR"
  COMPOSE_FILE_PATH="$RUNTIME_DIR/compose.yml"
elif [[ "$E2E_SUITE" == webgpu ]]; then
  bash ./prepare.sh "$RUNTIME_DIR"
  rm -rf "$RUNTIME_DIR/media"
  bash ./webgpu/make-media.sh "$RUNTIME_DIR/media"
  chmod 0644 "$RUNTIME_DIR/media/"*
  python3 ./webgpu/stack.py "$RUNTIME_DIR"
  COMPOSE_FILE_PATH="$RUNTIME_DIR/compose.yml"
else
  bash ./prepare.sh "$RUNTIME_DIR"
fi

wait_for_url() {
  local label="$1" url="$2"
  for _ in $(seq 1 60); do
    if compose exec -T e2e-fixtures node --input-type=module -e '
      const url = new URL(process.argv[1]);
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2500) });
      if (response.status !== 200) process.exit(1);
      if (url.pathname === "/readyz") {
        const text = await response.text();
        if (text.trim().startsWith("{")) {
          const body = JSON.parse(text);
          if (body.status !== "ready" && body.ready !== true) process.exit(1);
        }
      } else await response.body?.cancel();
    ' "$url" >/dev/null 2>&1; then
      echo "Ready: $label"
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for $label" >&2
  return 1
}

sql() {
  compose exec -T postgres psql -XAt -U suyori -d suyori -v ON_ERROR_STOP=1 -c "$1"
}

check_database() {
  local verified
  verified=$(sql "SELECT count(DISTINCT client_addr) >= 2 AND bool_and(ssl)
    FROM pg_stat_ssl JOIN pg_stat_activity USING (pid)
    WHERE datname = 'suyori' AND client_addr IS NOT NULL")
  [[ "${verified//$'\r'/}" == t ]] || { echo "PostgreSQL TLS check failed" >&2; return 1; }
}

echo "=== Building fixture and browser containers for $E2E_BROWSER ==="
compose --profile test build
echo "=== Starting stack ==="
compose up -d postgres e2e-fixtures plugin-runner worker-ffmpeg core media-relay client-web ops-ui
wait_for_url "e2e-fixtures" "http://127.0.0.1:4000/healthz"
wait_for_url "plugin-runner" "http://plugin-runner:50051/healthz"
wait_for_url "worker" "http://worker-ffmpeg:8081/healthz"
wait_for_url "core" "http://core:8080/readyz"
wait_for_url "media-relay" "http://media-relay:8082/readyz"
compose up -d core-peer media-relay-peer client-peer
wait_for_url "core-peer" "http://core-peer:8080/readyz"
wait_for_url "media-relay-peer" "http://media-relay-peer:8082/readyz"
wait_for_url "client-peer" "http://client-peer:8080/healthz"
wait_for_url "client-web" "http://client-web:8080/healthz"
wait_for_url "ops-ui" "http://ops-ui:8090/healthz"
check_database

ecosystem_sql() {
  compose exec -T postgres psql -X -U suyori -d suyori -v ON_ERROR_STOP=1 < "./ecosystem/$1.sql"
}

restart_replicas() {
  compose kill -s SIGKILL core core-peer
  if [[ "$E2E_SUITE" == interop ]]; then
    # Bind the IPC plugin only after OIDC has established the real owner.
    local profile
    profile=$(sql "SELECT DISTINCT profile_id FROM library_entries")
    python3 ./interop/stack.py "$RUNTIME_DIR" "${profile//$'\r'/}"
    compose restart plugin-runner
    wait_for_url "plugin-runner (bound)" "http://plugin-runner:50051/healthz"
  fi
  compose start core core-peer
  wait_for_url "core (post-restart)" "http://core:8080/readyz"
  wait_for_url "core-peer (post-restart)" "http://core-peer:8080/readyz"
  wait_for_url "media-relay (post-restart)" "http://media-relay:8082/readyz"
  wait_for_url "media-relay-peer (post-restart)" "http://media-relay-peer:8082/readyz"
  check_database

  # Core may be ready before the web proxies have refreshed their DNS entries.
  # Each proxy must reach the protected API and reject an anonymous request.
  compose exec -T e2e-fixtures node --input-type=module -e '
    import { setTimeout as wait } from "node:timers/promises";
    async function check(host) {
      const url = "http://" + host + ":8080/suyori.api.v1.ProfileService/ListProfiles";
      const deadline = Date.now() + 30_000;
      do {
        const res = await fetch(url, {
          method: "POST", headers: {"Content-Type":"application/json"},
          body: "{}", redirect: "manual", signal: AbortSignal.timeout(2000),
        }).catch(() => null);
        await res?.body?.cancel();
        if (res?.status === 401) return;
        if (res && ![502,503,504].includes(res.status)) {
          throw new Error(host + " unexpected unauthenticated status " + res.status);
        }
        await wait(250);
      } while (Date.now() < deadline);
      throw new Error(host + " protected API did not recover");
    }
    await Promise.all(["client-web","client-peer"].map(check));
  '
  echo "Ready: both web proxies rejected anonymous profile requests after restart"
}

if [[ "$E2E_SUITE" == parity ]]; then
  source ./parity/check.sh
  exit 0
fi

if [[ "$E2E_SUITE" == provisioning ]]; then
  source ./provisioning/check.sh
  exit 0
fi

if [[ "$E2E_SUITE" == interop ]]; then
  source ./interop/check.sh
  exit 0
fi

if [[ "$E2E_SUITE" == ecosystem ]]; then
  echo "=== Verifying tracker import, OAuth and review in $E2E_BROWSER ==="
  compose --profile test run --rm playwright npm run test:ecosystem
  ecosystem_sql pending
  echo "=== Restarting both replicas with open conflicts ==="
  restart_replicas
  ecosystem_sql pending
  echo "=== Verifying conflict decisions, tracker writes and release ranking in $E2E_BROWSER ==="
  compose --profile test run --rm playwright npm run test:resolution
  echo "=== Verifying catalog, search, SmartView and profile isolation in $E2E_BROWSER ==="
  compose --profile test run --rm playwright npm run test:discovery
  ecosystem_sql check
  compose --profile test run --rm playwright npm run test:unlink
  remaining=$(sql 'SELECT (SELECT count(*) FROM profile_tracker_links) +
                           (SELECT count(*) FROM tracker_sync_snapshots) +
                           (SELECT count(*) FROM tracker_oauth_states)')
  [[ "${remaining//$'\r'/}" == 0 ]] || { echo "Retained tracker state after unlink" >&2; exit 1; }
  echo "=== Ecosystem verified in $E2E_BROWSER ==="
  exit 0
fi

if [[ "$E2E_SUITE" == webgpu ]]; then
  echo "=== Bootstrapping session state for real WebGPU playback E2E ==="
  compose --profile test run --rm playwright npm run test:phase1
  echo "=== Running real WebGPU + forced progressive fallback E2E ==="
  compose --profile test run --rm playwright npm run test:webgpu
  remaining=$(sql 'SELECT count(*) FROM playback_sessions')
  [[ "${remaining//$'\r'/}" == 0 ]] || { echo "Core retained playback sessions after webgpu E2E" >&2; exit 1; }
  leftover=$(compose exec -T worker-ffmpeg find /scratch -type f -print -quit)
  [[ -z "$leftover" ]] || { echo "Worker retained temporary files after webgpu E2E" >&2; exit 1; }
  echo "=== Real WebGPU & forced FFmpeg fallback E2E verified ==="
  exit 0
fi

if [[ "$E2E_SUITE" == visual ]]; then
  echo "=== Bootstrapping session state for multi-viewport visual gate ==="
  compose --profile test run --rm playwright npm run test:phase1
  echo "=== Running multi-viewport visual verification gate in $E2E_BROWSER ==="
  compose --profile test run --rm playwright npm run test:visual
  remaining=$(sql 'SELECT count(*) FROM playback_sessions')
  [[ "${remaining//$'\r'/}" == 0 ]] || { echo "Core retained playback sessions after visual gate" >&2; exit 1; }
  leftover=$(compose exec -T worker-ffmpeg find /scratch -type f -print -quit)
  [[ -z "$leftover" ]] || { echo "Worker retained temporary files after visual gate" >&2; exit 1; }
  echo "=== Visual verification gate passed in $E2E_BROWSER ==="
  exit 0
fi

echo "=== Verifying OIDC isolation, tracker import, deletion and outage in $E2E_BROWSER ==="
compose --profile test run --rm playwright npm run test:phase1

echo "=== Restarting both Core replicas with a pending tracker write ==="
restart_replicas

echo "=== Verifying sessions, playback, rooms, sync and recovery in $E2E_BROWSER ==="
compose --profile test run --rm playwright npm run test:phase2
if [[ "$E2E_BROWSER" == firefox ]]; then
  echo "=== Testing Firefox MP4 remux, playback and session teardown ==="
  compose --profile test run --rm playwright npm run test:remux
fi
echo "=== Verifying profiles, Matroska, quick filters, manual versions and offline replay in $E2E_BROWSER ==="
compose --profile test run --rm playwright npm run test:versions
echo "=== Verifying mobile touch controls and HLS session preemption lifecycle in $E2E_BROWSER ==="
compose --profile test run --rm playwright npm run test:m17
if [[ "$E2E_BROWSER" == chromium ]]; then
  echo "=== Running multi-viewport visual verification gate in $E2E_BROWSER ==="
  compose --profile test run --rm playwright npm run test:visual
fi
remaining=$(sql 'SELECT count(*) FROM playback_sessions')
[[ "${remaining//$'\r'/}" == 0 ]] || { echo "Core retained playback sessions after teardown" >&2; exit 1; }
leftover=$(compose exec -T worker-ffmpeg find /scratch -type f -print -quit)
[[ -z "$leftover" ]] || { echo "Worker retained temporary files after teardown" >&2; exit 1; }
echo "=== Playback verified in $E2E_BROWSER, no playback sessions or worker files left ==="
