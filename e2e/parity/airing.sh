#!/usr/bin/env bash
# Sourced after the public calendar and subtitle checks. Shorten the fixture's
# one future airing in the disposable database without changing either clock.
set -euo pipefail

check_airing_notice() {
  local scheduled fingerprint deadline remaining
  local notification="topic='notifications:notify_webhook' AND payload_json->>'event_type'='new_episode_aired'"
  scheduled=$(sql "
    WITH shifted AS (
      UPDATE canonical_episodes SET aired_at = now() + interval '15 seconds'
      WHERE canonical_episode_id = (
        SELECT e.canonical_episode_id FROM canonical_episodes e
        JOIN canonical_media m ON m.canonical_id = e.canonical_media_id
        JOIN library_entries l ON l.canonical_media_id = m.canonical_id
        WHERE m.domain = 'show' AND e.kind = 'regular' AND e.aired_at > now()
          AND e.season_number = 2 AND e.episode_number = 1
          AND l.status = 'watching' AND l.progress_count = 2
      ) AND NOT EXISTS (SELECT FROM infra_outbox WHERE $notification)
      RETURNING aired_at
    )
    SELECT floor(extract(epoch FROM aired_at) * 1000)::bigint FROM shifted")
  scheduled=${scheduled//$'\r'/}
  [[ "$scheduled" =~ ^[0-9]+$ ]] || { echo "Expected one upcoming episode for a watching profile" >&2; return 1; }

  # Allow another reconciliation pass with both replicas running. Do not count
  # sync conflicts, playback failures or unrelated provider health notices.
  deadline=$((SECONDS + 45))
  while (( SECONDS < deadline )); do
    fingerprint=$(sql "
      SELECT encode(sha256(convert_to(event_id::text, 'UTF8')), 'hex')
      FROM infra_outbox WHERE $notification AND dead_lettered_at IS NULL
        AND completed_at <= now() - interval '6 seconds'
        AND payload_json = '{\"event_type\":\"new_episode_aired\"}'::jsonb
        AND (SELECT count(*) FROM infra_outbox WHERE $notification) = 1
        AND (SELECT count(*) FROM episode_airing_notices n
             JOIN canonical_episodes e USING (canonical_episode_id)
             JOIN library_entries l ON l.profile_id = n.profile_id
               AND l.canonical_media_id = e.canonical_media_id
             WHERE floor(extract(epoch FROM e.aired_at) * 1000) = $scheduled
               AND l.status = 'watching') = 1")
    fingerprint=${fingerprint//$'\r'/}
    [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] && break
    sleep 1
  done
  [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || { echo "Expected one completed airing notification" >&2; return 1; }
  check_airing_receipt "$scheduled" "$fingerprint"
  echo "Verified one signed airing webhook after the scheduled instant"

  restart_replicas
  deadline=$((SECONDS + 7))
  browser_test new-airing.spec.ts
  # Observe a second scheduling pass after the restart before confirming no redelivery.
  remaining=$((deadline - SECONDS))
  if (( remaining > 0 )); then sleep "$remaining"; fi
  local count
  count=$(sql "SELECT count(*) FROM infra_outbox WHERE $notification")
  [[ "${count//$'\r'/}" == 1 ]] || { echo "Airing notification was requeued" >&2; return 1; }
  check_airing_receipt "$scheduled" "$fingerprint"
  echo "Verified no repeated airing webhook after two Core restarts"
}

check_airing_receipt() {
  local scheduled=$1 fingerprint=$2 receipt
  receipt=$(compose exec -T e2e-fixtures node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:4000/admin/airings", { signal: AbortSignal.timeout(3000) });
    const { airings, invalid } = await response.json();
    if (!response.ok || invalid || airings.length !== 1) throw Error("Unexpected webhook deliveries");
    const [event] = airings;
    if (event.attempts !== 1 || event.accepted !== 1 || !(event.receivedAt >= Number(process.argv[1])))
      throw Error("Early, repeated or rejected airing notification");
    process.stdout.write(event.fingerprint);
  ' "$scheduled")
  [[ "$fingerprint" == "${receipt//$'\r'/}" ]] || { echo "Airing receipt did not match the outbox" >&2; return 1; }
}

check_airing_notice
