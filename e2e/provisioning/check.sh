#!/usr/bin/env bash
# Sourced by run.sh inside its private Compose project.
set -euo pipefail

check_directory() {
  local phase=$1 expected=$2 observed
  # The reaper can remove revoked sessions between the HTTP and SQL checks.
  observed=$(sql "SELECT count(DISTINCT u.user_id),
    count(*) FILTER (WHERE s.session_id IS NOT NULL AND (s.revoked_at IS NULL OR s.refresh_token_hash IS NOT NULL
      OR s.idp_refresh_token_aead IS NOT NULL OR s.idp_refresh_nonce IS NOT NULL)),
    bool_and(NOT u.active AND cardinality(u.roles) = 0),
    bool_and(u.scim_id IS NULL)
    FROM users u LEFT JOIN user_sessions s USING(user_id)
    WHERE u.identity_plugin_id = 'identity_oidc' AND u.external_subject = 'alice-sub-001'")
  [[ "${observed//$'\r'/}" == "$expected" ]] || {
    echo "Database revocation check failed after $phase" >&2
    return 1
  }
  [[ "$(sql "SELECT pending FROM scim_projections WHERE identity_plugin_id = 'identity_oidc'")" == f ]]
  [[ "$(sql "SELECT count(*) FROM users u JOIN user_sessions s USING(user_id)
    WHERE u.identity_plugin_id = 'identity_oidc' AND u.external_subject = 'bob-sub-002'
      AND u.active AND u.scim_id IS NOT NULL AND u.roles = ARRAY['member']
      AND s.revoked_at IS NULL")" == 1 ]]
  printf '\n=== Verified stored revocation after %s ===\n' "$phase"
}

run_directory() {
  compose --profile test run --rm playwright npx --no-install playwright test \
    provisioning.spec.ts --grep "$1"
}

run_directory "Directory groups"
check_directory deactivation '1|0|t|f'
compose restart plugin-runner
wait_for_url "persisted directory" "http://plugin-runner:50051/healthz"
restart_replicas
check_directory restart '1|0|t|f'
run_directory "Directory state"
check_directory deletion '1|0|t|t'
echo "=== Directory provisioning verified in $E2E_BROWSER ==="
