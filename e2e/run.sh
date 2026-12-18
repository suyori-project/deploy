#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [[ -n "${COMPOSE_CMD:-}" ]]; then
  # shellcheck disable=SC2206
  COMPOSE=($COMPOSE_CMD)
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
  COMPOSE=(podman compose)
elif command -v podman-compose >/dev/null 2>&1; then
  COMPOSE=(podman-compose)
else
  echo "error: neither 'docker compose', 'podman compose', nor 'podman-compose' is available" >&2
  exit 1
fi

export E2E_REPOS_DIR="${E2E_REPOS_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.e2e.yml"
RUNTIME_DIR="$SCRIPT_DIR/.runtime"

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "=== E2E FAILED (exit $status) — dumping container logs ===" >&2
    "${COMPOSE[@]}" -f "$COMPOSE_FILE" logs --tail=120 || true
  fi
  "${COMPOSE[@]}" -f "$COMPOSE_FILE" --profile test down -v --remove-orphans || true
  rm -rf "$RUNTIME_DIR"
  exit "$status"
}
trap cleanup EXIT

echo "=== Preparing ephemeral E2E secrets and media fixture ==="
rm -rf "$RUNTIME_DIR"
mkdir -p "$RUNTIME_DIR/secrets" "$RUNTIME_DIR/media" "$RUNTIME_DIR/state" "$RUNTIME_DIR/tls"

if [[ "${COMPOSE[0]}" == podman* ]] && [[ -z "${CONTAINERS_REGISTRIES_CONF:-}" ]]; then
  printf 'unqualified-search-registries = ["docker.io"]\n' > "$RUNTIME_DIR/registries.conf"
  export CONTAINERS_REGISTRIES_CONF="$RUNTIME_DIR/registries.conf"
fi

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -nodes -days 2 -subj "/CN=postgres" -addext "subjectAltName=DNS:postgres" \
  -keyout "$RUNTIME_DIR/tls/server.key" -out "$RUNTIME_DIR/tls/server.crt" 2>/dev/null
chmod 0644 "$RUNTIME_DIR/tls/server.key" "$RUNTIME_DIR/tls/server.crt"

printf 'suyori_e2e_pg_pass' > "$RUNTIME_DIR/secrets/postgres_password"
printf 'postgres://suyori:suyori_e2e_pg_pass@postgres:5432/suyori?sslmode=require' > "$RUNTIME_DIR/secrets/postgres_dsn"
python3 -c 'import os, sys; sys.stdout.write(os.urandom(32).hex())' > "$RUNTIME_DIR/secrets/token_kek"
python3 -c 'import os, sys; sys.stdout.write(os.urandom(32).hex())' > "$RUNTIME_DIR/secrets/session_signing_key"
printf 'suyori-e2e-oidc-secret' > "$RUNTIME_DIR/secrets/oidc_client_secret"
printf 'suyori-e2e-anilist-secret' > "$RUNTIME_DIR/secrets/anilist_client_secret"
python3 -c 'import os, sys; sys.stdout.write(os.urandom(32).hex())' > "$RUNTIME_DIR/secrets/storage_signing_key"
chmod 0644 "$RUNTIME_DIR/secrets/"*
chmod 0777 "$RUNTIME_DIR/state"

VIDEO_PATH="$RUNTIME_DIR/media/frieren_154587_e01_720p_av1_opus.webm"
VTT_PATH="$RUNTIME_DIR/media/frieren_154587_e01_720p_av1_opus.vtt"

cat > "$VTT_PATH" <<'EOF'
WEBVTT

00:00:00.500 --> 00:00:05.500
Frieren E2E Subtitle Cue
EOF

if command -v ffmpeg >/dev/null 2>&1; then
  if ffmpeg -hide_banner -encoders 2>/dev/null | grep -q 'libsvtav1'; then
    AV1_ARGS=(-c:v libsvtav1 -preset 10 -crf 45)
  else
    AV1_ARGS=(-c:v libaom-av1 -cpu-used 8 -row-mt 1 -crf 45 -b:v 0)
  fi
  ffmpeg -y -hide_banner -loglevel error \
    -f lavfi -i testsrc=duration=6:size=320x180:rate=24 \
    -f lavfi -i sine=frequency=440:duration=6 \
    "${AV1_ARGS[@]}" -pix_fmt yuv420p \
    -c:a libopus -b:a 64k -shortest "$VIDEO_PATH"
else
  ENGINE="${COMPOSE[0]}"
  "$ENGINE" run --rm -v "$RUNTIME_DIR/media:/out" docker.io/linuxserver/ffmpeg:latest \
    -y -hide_banner -loglevel error \
    -f lavfi -i testsrc=duration=6:size=320x180:rate=24 \
    -f lavfi -i sine=frequency=440:duration=6 \
    -c:v libsvtav1 -preset 10 -crf 45 -pix_fmt yuv420p \
    -c:a libopus -b:a 64k -shortest /out/frieren_154587_e01_720p_av1_opus.webm
fi
chmod 0644 "$VIDEO_PATH" "$VTT_PATH"

wait_for_url() {
  local label="$1"
  local url="$2"
  echo "Waiting for $label ($url)..."
  for _ in $(seq 1 60); do
    if "${COMPOSE[@]}" -f "$COMPOSE_FILE" exec -T e2e-fixtures \
      node -e "fetch('$url').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      echo "Ready: $label"
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for $label ($url)" >&2
  return 1
}

echo "=== Building real Suyori containers from $E2E_REPOS_DIR ==="
"${COMPOSE[@]}" -f "$COMPOSE_FILE" --profile test build

echo "=== Starting stack ==="
"${COMPOSE[@]}" -f "$COMPOSE_FILE" up -d postgres e2e-fixtures plugin-runner core client-web ops-ui

wait_for_url "e2e-fixtures" "http://127.0.0.1:4000/healthz"
wait_for_url "plugin-runner" "http://plugin-runner:50051/healthz"
wait_for_url "core" "http://core:8080/readyz"
wait_for_url "client-web" "http://client-web:8080/healthz"
wait_for_url "ops-ui" "http://ops-ui:8090/healthz"

echo "=== Running E2E Phase 1 (OIDC multi-user isolation, AniList import & remote deletion) ==="
"${COMPOSE[@]}" -f "$COMPOSE_FILE" --profile test run --rm playwright npm run test:phase1

echo "=== Restarting core container to prove PostgreSQL persistence across hard restart ==="
"${COMPOSE[@]}" -f "$COMPOSE_FILE" restart core
wait_for_url "core (post-restart)" "http://core:8080/readyz"

echo "=== Running E2E Phase 2 (Post-restart persistence, Chromium video+subtitles, AniList sync-back, ops-ui circuit breaker) ==="
"${COMPOSE[@]}" -f "$COMPOSE_FILE" --profile test run --rm playwright npm run test:phase2

echo "=== ALL MILESTONE 1 END-TO-END TESTS PASSED ==="
