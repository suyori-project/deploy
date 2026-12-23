#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$E2E_DIR"

if [[ -n "${COMPOSE_CMD:-}" ]]; then
  read -r -a COMPOSE <<< "$COMPOSE_CMD"
  ENGINE="${COMPOSE[0]}"
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
  ENGINE=docker
elif command -v podman-compose >/dev/null 2>&1; then
  COMPOSE=(podman-compose)
  ENGINE=podman
elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
  COMPOSE=(podman compose)
  ENGINE=podman
else
  echo "A Docker or Podman Compose provider is required" >&2
  exit 1
fi

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-suyori-relay-e2e-$$}"
RUNTIME_DIR="$(mktemp -d "$E2E_DIR/.runtime.relay.XXXXXXXX")"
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

echo "=== Preparing ephemeral secrets, primary.mp4, and 128 MiB streaming fixture ==="
E2E_SUITE=ecosystem bash ./prepare.sh "$RUNTIME_DIR"
mv "$RUNTIME_DIR/media/primary.mp4" "$RUNTIME_DIR/media/frieren_154587_e01_360p_h264_aac.mp4"
LARGE_FILE="$RUNTIME_DIR/media/frieren_154587_e02_360p_h264_aac.mp4"
LARGE_SHA256="$(python3 - "$LARGE_FILE" <<'PY'
import hashlib, sys
from pathlib import Path
out = Path(sys.argv[1])
h = hashlib.sha256()
block = bytes((i * 31 + 17) & 0xFF for i in range(1024 * 1024))
with out.open("wb") as fh:
    for idx in range(128):
        chunk = bytes([idx & 0xFF]) + block[1:]
        fh.write(chunk)
        h.update(chunk)
print(h.hexdigest())
PY
)"
chmod 0644 "$RUNTIME_DIR/media/"*

python3 "$SCRIPT_DIR/stack.py" "$RUNTIME_DIR"

echo "=== Building fixtures and starting 2x Core + 2x media-relay stack ==="
compose build e2e-fixtures relay-upstream
compose up -d postgres e2e-fixtures plugin-runner relay-upstream core core-peer media-relay media-relay-peer client-web client-peer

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

WEB_A="http://$(loopback client-web 8080)"
WEB_B="http://$(loopback client-peer 8080)"
RELAY_A="http://$(loopback media-relay 8082)"
RELAY_B="http://$(loopback media-relay-peer 8082)"
UPSTREAM="http://$(loopback relay-upstream 4300)"

for url in "$WEB_A/healthz" "$WEB_B/healthz" "$RELAY_A/readyz" "$RELAY_B/readyz" "$UPSTREAM/healthz"; do
  for attempt in $(seq 1 90); do
    if curl --noproxy '*' --max-time 2 -fs "$url" >/dev/null; then
      break
    fi
    if [[ "$attempt" == 90 ]]; then
      echo "Timed out waiting for $url" >&2
      compose logs --tail=50
      exit 1
    fi
    sleep 1
  done
done

echo "=== Seeding authenticated session and episode mappings in PostgreSQL ==="
SEED_JSON="$(python3 - <<'PY'
import hashlib, json, secrets, uuid
tok = secrets.token_hex(32)
print(json.dumps({
    "user_id": str(uuid.uuid4()),
    "profile_id": str(uuid.uuid4()),
    "media_id": str(uuid.uuid4()),
    "ep1_id": str(uuid.uuid4()),
    "ep2_id": str(uuid.uuid4()),
    "token": tok,
    "hash": hashlib.sha256(tok.encode()).hexdigest(),
}))
PY
)"

USER_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["user_id"])' "$SEED_JSON")"
PROFILE_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["profile_id"])' "$SEED_JSON")"
MEDIA_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["media_id"])' "$SEED_JSON")"
EP1_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["ep1_id"])' "$SEED_JSON")"
EP2_ID="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["ep2_id"])' "$SEED_JSON")"
TOKEN="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["token"])' "$SEED_JSON")"
HASH="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["hash"])' "$SEED_JSON")"

compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U suyori -d suyori <<SQL
BEGIN;
INSERT INTO users(user_id, identity_plugin_id, external_subject, username, display_name, roles)
  VALUES ('${USER_ID}', 'identity_oidc', '${USER_ID}', 'relay-ops', 'Relay Operator', ARRAY['operator']);
INSERT INTO user_sessions(session_id, user_id, identity_plugin_id, access_token_hash, expires_at)
  VALUES (gen_random_uuid(), '${USER_ID}', 'identity_oidc', decode('${HASH}', 'hex'), now() + interval '1 hour');
INSERT INTO profiles(profile_id, user_id, name, is_default)
  VALUES ('${PROFILE_ID}', '${USER_ID}', 'Relay Main', true);
INSERT INTO canonical_media(canonical_id, domain, primary_title, total_episodes)
  VALUES ('${MEDIA_ID}', 'anime', 'Frieren: Beyond Journey''s End', 28);
INSERT INTO media_external_ids(canonical_id, provider, domain, external_value, source_plugin_id)
  VALUES ('${MEDIA_ID}', 'anilist', 'anime', '154587', 'metadata_anilist');
INSERT INTO canonical_episodes(canonical_episode_id, canonical_media_id, season_number, episode_number, kind) VALUES
  ('${EP1_ID}', '${MEDIA_ID}', 1, 1, 'regular'),
  ('${EP2_ID}', '${MEDIA_ID}', 1, 2, 'regular');
COMMIT;
SQL

RELAY_CONTAINER="$("$ENGINE" ps -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" --filter "label=com.docker.compose.service=media-relay" | head -n 1)"

SUYORI_WEB_A="$WEB_A" \
SUYORI_WEB_B="$WEB_B" \
SUYORI_RELAY_A="$RELAY_A" \
SUYORI_RELAY_B="$RELAY_B" \
SUYORI_UPSTREAM="$UPSTREAM" \
SUYORI_OPS_TOKEN="$TOKEN" \
SUYORI_PROFILE_ID="$PROFILE_ID" \
SUYORI_MEDIA_ID="$MEDIA_ID" \
SUYORI_EP1_ID="$EP1_ID" \
SUYORI_EP2_ID="$EP2_ID" \
SUYORI_SMALL_FILE="$RUNTIME_DIR/media/frieren_154587_e01_360p_h264_aac.mp4" \
SUYORI_LARGE_FILE="$LARGE_FILE" \
SUYORI_LARGE_SHA256="$LARGE_SHA256" \
SUYORI_RELAY_CONTAINER="$RELAY_CONTAINER" \
SUYORI_CONTAINER_ENGINE="$ENGINE" \
  python3 "$SCRIPT_DIR/verify.py"

remaining="$(compose exec -T postgres psql -XAt -U suyori -d suyori -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM playback_sessions')"
[[ "${remaining//$'\r'/}" == 0 ]] || { echo "Retained playback sessions: $remaining" >&2; exit 1; }
echo "=== All 5 media-relay guarantees verified across 2 Core + 2 media-relay replicas ==="
