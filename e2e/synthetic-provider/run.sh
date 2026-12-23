#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$E2E_DIR"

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

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-suyori-synthetic-e2e-$$}"
RUNTIME_DIR="$(mktemp -d "$E2E_DIR/.runtime.synthetic.XXXXXXXX")"
export E2E_RUNTIME_DIR="$RUNTIME_DIR"

compose() {
  "${COMPOSE[@]}" -f "$RUNTIME_DIR/compose.yml" "$@"
}

cleanup() {
  local status=$?
  if [[ -f "$RUNTIME_DIR/compose.yml" ]]; then
    compose down -v --remove-orphans || status=1
  fi
  rm -rf "$RUNTIME_DIR"
  exit "$status"
}
trap cleanup EXIT

echo "=== Fetching pinned sdk-python from BOM for out-of-tree synthetic plugins ==="
mkdir -p "$RUNTIME_DIR/sdks"
python3 - "$RUNTIME_DIR/sdks" <<'PY'
import sys
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import release
records = release.components()
release.fetch(Path(sys.argv[1]), records, ("sdk-python",))
PY

echo "=== Preparing ephemeral secrets and synthetic media fixture ==="
E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
mv "$RUNTIME_DIR/media/primary.mp4" "$RUNTIME_DIR/media/starlight.mp4"
chmod 0644 "$RUNTIME_DIR/media/starlight.mp4"

python3 "$SCRIPT_DIR/stack.py" "$RUNTIME_DIR" "$RUNTIME_DIR/sdks/sdk-python"

echo "=== Starting synthetic plugins and PostgreSQL first ==="
compose build e2e-fixtures
compose up -d postgres e2e-fixtures plugin-runner synthetic-providers

loopback() {
  local published
  published=$(compose port "$1" "$2")
  if [[ "$published" =~ ^[0-9]+$ ]]; then
    published="127.0.0.1:$published"
  fi
  if [[ ! "$published" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
    echo "Expected loopback-only binding for $1:$2 (got $published)" >&2
    return 1
  fi
  printf '%s' "$published"
}

SYNTHETIC_URL="http://$(loopback synthetic-providers 4406)"
for attempt in $(seq 1 60); do
  if curl --noproxy '*' --max-time 2 -fs "$SYNTHETIC_URL/healthz" >/dev/null; then
    break
  fi
  if [[ "$attempt" == 60 ]]; then
    echo "Timed out waiting for synthetic-providers" >&2
    compose logs synthetic-providers
    exit 1
  fi
  sleep 1
done

echo "=== Starting stock Core, media-relay, and stock client-web ==="
compose up -d core media-relay client-web
WEB_URL="http://$(loopback client-web 8080)"

for attempt in $(seq 1 90); do
  if curl --noproxy '*' --max-time 2 -fs "$WEB_URL/healthz" >/dev/null; then
    break
  fi
  if [[ "$attempt" == 90 ]]; then
    echo "Timed out waiting for $WEB_URL/healthz" >&2
    compose logs --tail=50
    exit 1
  fi
  sleep 1
done

for attempt in $(seq 1 90); do
  if compose exec -T e2e-fixtures node -e '
    Promise.all([
      fetch("http://core:8080/readyz").then(r => r.ok),
      fetch("http://media-relay:8082/readyz").then(r => r.ok),
    ]).then(([a, b]) => process.exit(a && b ? 0 : 1)).catch(() => process.exit(1));
  ' >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" == 90 ]]; then
    echo "Timed out waiting for core and media-relay readiness" >&2
    compose logs --tail=60
    exit 1
  fi
  sleep 1
done

SEED_JSON="$(python3 - <<'PY'
import hashlib, json, secrets, uuid
tok = secrets.token_hex(32)
print(json.dumps({
    "user_id": str(uuid.uuid4()),
    "profile_id": str(uuid.uuid4()),
    "token": tok,
    "hash": hashlib.sha256(tok.encode()).hexdigest(),
}))
PY
)"
USER_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["user_id"])' "$SEED_JSON")"
PROFILE_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["profile_id"])' "$SEED_JSON")"
TOKEN="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["token"])' "$SEED_JSON")"
HASH="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["hash"])' "$SEED_JSON")"

compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U suyori -d suyori <<SQL
BEGIN;
INSERT INTO users(user_id, identity_plugin_id, external_subject, username, display_name, roles)
  VALUES ('${USER_ID}', 'identity_oidc', '${USER_ID}', 'synthetic-ops', 'Synthetic Operator', ARRAY['operator']);
INSERT INTO user_sessions(session_id, user_id, identity_plugin_id, access_token_hash, expires_at)
  VALUES (gen_random_uuid(), '${USER_ID}', 'identity_oidc', decode('${HASH}', 'hex'), now() + interval '1 hour');
INSERT INTO profiles(profile_id, user_id, name, is_default)
  VALUES ('${PROFILE_ID}', '${USER_ID}', 'Synthetic Main', true);
COMMIT;
SQL

SUYORI_WEB_URL="$WEB_URL" \
SUYORI_SYNTHETIC_URL="$SYNTHETIC_URL" \
SUYORI_OPS_TOKEN="$TOKEN" \
SUYORI_PROFILE_ID="$PROFILE_ID" \
SUYORI_MEDIA_FILE="$RUNTIME_DIR/media/starlight.mp4" \
  python3 "$SCRIPT_DIR/verify.py"

remaining="$(compose exec -T postgres psql -XAt -U suyori -d suyori -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM playback_sessions')"
[[ "${remaining//$'\r'/}" == 0 ]] || { echo "Retained playback sessions: $remaining" >&2; exit 1; }
echo "=== Synthetic custom-provider modularity E2E verified end-to-end ==="
