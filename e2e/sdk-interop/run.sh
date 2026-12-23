#!/usr/bin/env bash
# Verify all four official SDKs (Rust, Go, TypeScript, Python) at exact BOM revisions
# against the live pinned Core and plugin-runner containers over real ConnectRPC wire.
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

RUNTIME_DIR="$(mktemp -d "$E2E_DIR/.runtime.sdk.XXXXXXXX")"
export E2E_RUNTIME_DIR="$RUNTIME_DIR"
PROJECT="suyori-sdk-$$"

compose() {
  "${COMPOSE[@]}" -p "$PROJECT" -f "$RUNTIME_DIR/compose.yml" "$@"
}

cleanup() {
  local status=$?
  if [[ -s "$RUNTIME_DIR/compose.yml" ]] && ! compose down -v --remove-orphans; then
    echo "SDK interop container cleanup failed" >&2
    status=1
  fi
  rm -rf -- "$RUNTIME_DIR"
  exit "$status"
}
trap cleanup EXIT

echo "=== Fetching pinned v1.0.0 SDK repositories from BOM ==="
mkdir -p "$RUNTIME_DIR/sdks"
python3 - "$RUNTIME_DIR/sdks" <<'PY'
import sys
from pathlib import Path

e2e_dir = Path.cwd()
sys.path.insert(0, str(e2e_dir))
sys.path.insert(0, str(e2e_dir / "sdk-interop"))
import release
import stack

sources = Path(sys.argv[1])
records = release.components()
contracts_rev = release.revisions(records, ("contracts",))["contracts"]
release.fetch(sources, records, stack.SDKS)
stack.check_contracts_locks(sources, contracts_rev)
print(f"PASS contracts.lock alignment across {', '.join(stack.SDKS)} ({contracts_rev[:12]})", flush=True)
PY

echo "=== Building TypeScript SDK and preparing pinned Core + plugin-runner stack ==="
(cd "$RUNTIME_DIR/sdks/sdk-ts" && npm ci --no-audit --no-fund && npm run build)
E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
python3 "$SCRIPT_DIR/stack.py" "$RUNTIME_DIR"

compose build e2e-fixtures
compose up -d postgres e2e-fixtures plugin-runner core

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

PUBLIC_ADDR="$(loopback core 8080)"
OPS_ADDR="$(loopback core 9090)"
RUNNER_ADDR="$(loopback e2e-fixtures 50051)"

for attempt in $(seq 1 90); do
  if curl --noproxy '*' --max-time 2 -fs "http://${PUBLIC_ADDR}/readyz" >/dev/null && \
     curl --noproxy '*' --max-time 2 -fs "http://${RUNNER_ADDR}/healthz" >/dev/null; then
    break
  fi
  if [[ "$attempt" == 90 ]]; then
    echo "Timed out waiting for Core and plugin-runner readiness" >&2
    exit 1
  fi
  sleep 1
done

echo "=== Seeding isolated operator + member sessions in PostgreSQL ==="
SEED_JSON="$(python3 - <<'PY'
import hashlib, json, secrets, uuid
ops_token = secrets.token_hex(32)
member_token = secrets.token_hex(32)
print(json.dumps({
    "ops_user": str(uuid.uuid4()),
    "member_user": str(uuid.uuid4()),
    "profile_id": str(uuid.uuid4()),
    "media_id": str(uuid.uuid4()),
    "ops_token": ops_token,
    "ops_hash": hashlib.sha256(ops_token.encode()).hexdigest(),
    "member_token": member_token,
    "member_hash": hashlib.sha256(member_token.encode()).hexdigest(),
}))
PY
)"

export SUYORI_PUBLIC_URL="http://${PUBLIC_ADDR}"
export SUYORI_OPS_URL="http://${OPS_ADDR}"
export SUYORI_RUNNER_STORAGE_URL="http://${RUNNER_ADDR}/plugins/storage_local"
export SUYORI_OPS_TOKEN="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["ops_token"])' "$SEED_JSON")"
export SUYORI_MEMBER_TOKEN="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["member_token"])' "$SEED_JSON")"
export SUYORI_PROFILE_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["profile_id"])' "$SEED_JSON")"
export SUYORI_MEDIA_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["media_id"])' "$SEED_JSON")"
OPS_USER="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["ops_user"])' "$SEED_JSON")"
MEMBER_USER="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["member_user"])' "$SEED_JSON")"
OPS_HASH="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["ops_hash"])' "$SEED_JSON")"
MEMBER_HASH="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["member_hash"])' "$SEED_JSON")"

compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U suyori -d suyori <<SQL
BEGIN;
INSERT INTO users(user_id, identity_plugin_id, external_subject, username, display_name, roles) VALUES
  ('${OPS_USER}', 'identity_oidc', '${OPS_USER}', 'sdk-ops', 'SDK Operator', ARRAY['operator']),
  ('${MEMBER_USER}', 'identity_oidc', '${MEMBER_USER}', 'sdk-member', 'SDK Member', ARRAY['member']);
INSERT INTO user_sessions(session_id, user_id, identity_plugin_id, access_token_hash, expires_at) VALUES
  (gen_random_uuid(), '${OPS_USER}', 'identity_oidc', decode('${OPS_HASH}', 'hex'), now() + interval '1 hour'),
  (gen_random_uuid(), '${MEMBER_USER}', 'identity_oidc', decode('${MEMBER_HASH}', 'hex'), now() + interval '1 hour');
INSERT INTO profiles(profile_id, user_id, name, is_default)
  VALUES ('${SUYORI_PROFILE_ID}', '${OPS_USER}', 'SDK Main', true);
INSERT INTO canonical_media(canonical_id, domain, primary_title, total_episodes)
  VALUES ('${SUYORI_MEDIA_ID}', 'anime', 'SDK Interop Verification', 12);
INSERT INTO library_entries(profile_id, canonical_media_id, status, progress_count)
  VALUES ('${SUYORI_PROFILE_ID}', '${SUYORI_MEDIA_ID}', 'watching', 3);
COMMIT;
SQL

echo "=== Running Python SDK live wire verification (JSON + Protobuf) ==="
SUYORI_SDK_PYTHON_SRC="$RUNTIME_DIR/sdks/sdk-python/src" python3 "$SCRIPT_DIR/check_python.py"

echo "=== Running TypeScript SDK live wire verification (JSON + Protobuf) ==="
SUYORI_SDK_TS_DIST="$RUNTIME_DIR/sdks/sdk-ts/dist/index.js" node "$SCRIPT_DIR/check_ts.mjs"

echo "=== Running Go SDK live wire + plugin-runner conformance verification (JSON + Protobuf) ==="
mkdir -p "$RUNTIME_DIR/sdks/sdk-go/cmd/sdk-interop-probe"
cp "$SCRIPT_DIR/check_go.go" "$RUNTIME_DIR/sdks/sdk-go/cmd/sdk-interop-probe/main.go"
(cd "$RUNTIME_DIR/sdks/sdk-go" && go run ./cmd/sdk-interop-probe)

echo "=== Running Rust SDK conformance suite ==="
(cd "$RUNTIME_DIR/sdks/sdk-rust" && cargo test --workspace --locked)

echo "=== All 4 official SDKs verified against pinned Core and plugin-runner ==="
