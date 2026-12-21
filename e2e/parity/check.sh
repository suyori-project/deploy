#!/usr/bin/env bash
# Sourced by run.sh after the stack is ready.
set -euo pipefail

browser_test() {
  compose --profile test run --rm playwright npx --no-install playwright test "$@"
}

wait_for_worker_health() {
  compose exec -T e2e-fixtures node --input-type=module -e '
    import { setTimeout as delay } from "node:timers/promises";
    const expected = "HEALTH_STATE_" + process.argv[1];
    async function health(host) {
      const result = await fetch("http://" + host + ":9090/suyori.ops.v1.OpsService/ListPluginStatuses", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        signal: AbortSignal.timeout(3000),
      });
      if (!result.ok) throw Error("Missing plugin status");
      const { plugins } = await result.json();
      const workers = plugins.filter(p => p.endpoint === "http://e2e-fixtures:4101");
      if (workers.length !== 1 || workers[0].health !== expected) return false;
      const state = workers[0].circuitBreaker;
      return expected === "HEALTH_STATE_HEALTHY"
        ? state === "CIRCUIT_BREAKER_STATE_CLOSED"
        : ["CIRCUIT_BREAKER_STATE_OPEN", "CIRCUIT_BREAKER_STATE_HALF_OPEN"].includes(state);
    }
    for (let i = 0; i < 40; i++) {
      if ((await Promise.all(["core", "core-peer"].map(health))).every(Boolean)) process.exit(0);
      await delay(1000);
    }
    throw Error("Both replicas did not report " + expected);
  ' "$1"
}

check_released() {
  local remaining left
  remaining=$(sql 'SELECT count(*) FROM playback_sessions')
  [[ "${remaining//$'\r'/}" == 0 ]] || { echo "Retained playback session or reservation" >&2; exit 1; }
  left=$(compose exec -T worker-ffmpeg find /scratch -type f -print -quit)
  [[ -z "$left" ]] || { echo "Worker retained output after stop" >&2; exit 1; }
  compose exec -T e2e-fixtures node --input-type=module -e '
    const result = await fetch("http://127.0.0.1:4000/source/stats");
    if (!result.ok) throw Error("Missing source counters");
    const stats = await result.json();
    const warm = stats.leases.warmed;
    if (warm.length !== 2 || !warm[0].h264 || !warm[1].av1 ||
        warm.some(item => item.episodeNumber !== 3 || item.allowUncached)) {
      throw Error("Unexpected next-episode source request");
    }
    if (stats.invalid || stats.active || stats.leases.pending || stats.opened !== stats.released) {
      throw Error("Unbalanced source counters");
    }
  '
}

echo "=== Checking release discovery and playback in $E2E_BROWSER ==="
# Save both users' sessions before testing preferences with restored logins.
browser_test ecosystem.spec.ts
browser_test preferences.spec.ts
ecosystem_sql pending
restart_replicas
ecosystem_sql pending
# Keep the initial search and first inspection ahead of subsequent cache hits.
browser_test inspection.spec.ts
browser_test options.spec.ts
browser_test preview.spec.ts
wait_for_worker_health HEALTHY
compose stop worker-ffmpeg
wait_for_worker_health UNHEALTHY
browser_test recovery.spec.ts
wait_for_worker_health UNHEALTHY
echo "Verified direct playback and acquisition while both replicas reported worker loss"
compose start worker-ffmpeg
wait_for_url "restarted worker" "http://worker-ffmpeg:8081/healthz"
wait_for_worker_health HEALTHY
browser_test compatibility.spec.ts
bash ./parity/compatibility.sh verify "$RUNTIME_DIR"
browser_test selection.spec.ts
browser_test schedule.spec.ts
check_database
check_released
# shellcheck source=airing.sh
source ./parity/airing.sh
check_database
check_released
echo "=== Release checks passed in $E2E_BROWSER, no sessions, reservations or worker files left ==="
