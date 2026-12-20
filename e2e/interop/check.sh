#!/usr/bin/env bash
# Sourced from run.sh after both Core replicas and their web proxies are ready.
set -euo pipefail

assert_count() {
  local observed
  observed=$(sql "SELECT count(*) FROM $1")
  if [[ "${observed//$'\r'/}" != "$2" ]]; then
    echo "Unexpected $1 count. Expected $2, observed $observed" >&2
    return 1
  fi
}

probe() {
  compose --profile test run --rm interop "$1"
}

compose up -d bridge-webdav bridge-jellyfin jellyfin-peer
wait_for_url "Jellyfin peer" "http://jellyfin-peer:8081/healthz"
wait_for_url "bridge-webdav" "http://bridge-webdav:8081/healthz"
wait_for_url "bridge-jellyfin" "http://bridge-jellyfin:8081/healthz"
probe denied
compose --profile test run --rm playwright npm run test:ecosystem
compose exec -T postgres psql -X -U suyori -d suyori -v ON_ERROR_STOP=1 < ./interop/seed.sql
probe pending
notification="infra_outbox WHERE topic='notifications:notify_webhook'"
conflict="$notification AND payload_json->>'event_type'='sync.conflict'"
assert_count "$conflict AND attempts>0 AND completed_at IS NULL AND dead_lettered_at IS NULL" 1
restart_replicas
probe delivered
assert_count "$conflict AND completed_at IS NOT NULL AND dead_lettered_at IS NULL" 1

echo "=== Verifying library projections, authentication and playback ==="
assert_count playback_sessions 0
probe dav
probe jelly
assert_count playback_sessions 0
compose restart bridge-webdav bridge-jellyfin
wait_for_url "WebDAV restart" "http://bridge-webdav:8081/healthz"
wait_for_url "Jellyfin restart" "http://bridge-jellyfin:8081/healthz"
probe jelly-play
assert_count playback_sessions 0
assert_count "watched_episodes WHERE position_seconds=5" 1
probe dav-play
assert_count playback_sessions 1
# WebDAV has no stop request. Shorten just this lease and observe Core's reaper.
sql "UPDATE playback_sessions SET expires_at=now()-interval '1 second'"
for _ in $(seq 1 45); do
  remaining=$(sql 'SELECT count(*) FROM playback_sessions')
  [[ "${remaining//$'\r'/}" == 0 ]] && break
  sleep 1
done
assert_count playback_sessions 0

echo "=== Verifying signed streams, delivery, isolation and consent ==="
probe news
probe news-missing
probe alerts
compose --profile test run --rm playwright npm run test:interop -- --grep Owners
probe news-share
probe news-idle
assert_count playback_presence 0
probe news-revoke
compose --profile test run --rm playwright npm run test:interop -- --grep Revocation
probe news-off
assert_count playback_sessions 0
assert_count playback_presence 0
assert_count "$notification AND (completed_at IS NULL OR dead_lettered_at IS NOT NULL)" 0
echo "=== Verified both bridges, NNTP, signed webhook and Discord IPC in $E2E_BROWSER ==="
