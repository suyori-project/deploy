#!/usr/bin/env bash
# Run the native wire test with independently built client capabilities.
set -euo pipefail
if [[ $# != 3 || ! -x "$1" || ! -s "$2" || ! -s "$3" ]]; then
  echo "Expected native_gate executable and desktop and Android capability files" >&2
  exit 2
fi
gate=$(realpath "$1")
desktop=$(realpath "$2")
android=$(realpath "$3")
cd "$(dirname "$0")/.."
if [[ -n "${COMPOSE_CMD:-}" ]]; then
  read -r -a compose_cmd <<< "$COMPOSE_CMD"
elif command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  compose_cmd=(docker compose)
elif command -v podman-compose >/dev/null 2>&1; then
  compose_cmd=(podman-compose)
elif command -v podman >/dev/null 2>&1 && podman compose version >/dev/null 2>&1; then
  compose_cmd=(podman compose)
else
  echo "A Docker or Podman Compose provider is required" >&2
  exit 1
fi
runtime=$(mktemp -d "$PWD/.runtime.native.XXXXXXXX")
export E2E_RUNTIME_DIR="$runtime"
project="suyori-native-$$"
compose() {
  "${compose_cmd[@]}" -p "$project" -f "$runtime/compose.yml" "$@"
}
cleanup() {
  local status=$?
  if [[ -s "$runtime/compose.yml" ]] && ! compose down -v --remove-orphans; then
    echo "Native container cleanup failed" >&2
    status=1
  fi
  rm -rf -- "$runtime"
  exit "$status"
}
trap cleanup EXIT
bash ./prepare.sh "$runtime"
bash native/media.sh "$runtime/media"

mkdir "$runtime/native"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj /CN=localhost -out "$runtime/native.csr" -keyout "$runtime/native/server.key" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/native.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial \
  -out "$runtime/native/server.crt" 2>/dev/null

python3 native/stack.py "$runtime"
compose build e2e-fixtures
compose up -d postgres e2e-fixtures plugin-runner worker-ffmpeg core media-relay client-web

loopback() {
  local published
  published=$(compose port e2e-fixtures "$1")
  # podman-compose prints only the port number for a loopback binding.
  if [[ "$published" =~ ^[0-9]+$ ]]; then
    published="127.0.0.1:$published"
  fi
  if [[ ! "$published" =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
    echo "Expected loopback-only port for $1" >&2
    return 1
  fi
  printf '%s' "$published"
}
api="https://$(loopback 4443)"
issuer="http://$(loopback 4000)"
ca="$runtime/secrets/ca.crt"
for attempt in {1..90}; do
  if curl --noproxy '*' --max-time 2 --cacert "$ca" -fs "$api/readyz" >/dev/null; then
    break
  fi
  if [[ "$attempt" = 90 ]]; then echo "TLS readiness timed out" >&2; exit 1; fi
  sleep 1
done
"$gate" "$api" "$ca" "$issuer" "$desktop" "$android"

if [[ "${E2E_ANDROID_LIVE_CORE:-0}" == "1" && -n "${E2E_ANDROID_DIR:-}" ]]; then
  core_port="${api##*:}"
  fixture_port="${issuer##*:}"
  mkdir -p "$E2E_ANDROID_DIR/app/build/generated/live"
  cp "$ca" "$E2E_ANDROID_DIR/app/build/generated/live/fixture-ca.crt"
  adb reverse "tcp:$core_port" "tcp:$core_port"
  adb reverse "tcp:$fixture_port" "tcp:$fixture_port"
  (
    cd "$E2E_ANDROID_DIR"
    ./gradlew --no-daemon :app:connectedDebugAndroidTest \
      -Psuyori.liveCore=true \
      -Pandroid.testInstrumentationRunnerArguments.corePort="$core_port" \
      -Pandroid.testInstrumentationRunnerArguments.fixturePort="$fixture_port" \
      -Pandroid.testInstrumentationRunnerArguments.class=io.suyori.android.LiveCoreTest
  )
fi

result=$(compose exec -T postgres psql -XAt -v ON_ERROR_STOP=1 -U suyori -d suyori < native/check.sql)
[[ "${result//$'\r'/}" == t ]] || { echo "Native database invariants failed" >&2; exit 1; }
compose exec -T e2e-fixtures node -e '
  fetch("http://127.0.0.1:4101/counts").then(r => r.json()).then(counts => {
    if (!(counts.probes > 0 && counts.inspections > 0 && counts.previews > 0) ||
        counts.transforms !== 0 || counts.previews !== counts.stops) {
      console.error("Expected media inspection, balanced preview sessions and zero transforms")
      process.exitCode = 1
      return
    }
    console.log("Verified native media inspection, preview cleanup and zero transforms")
  }).catch(() => {
    console.error("Worker request counters unavailable")
    process.exitCode = 1
  })
'
left=$(compose exec -T worker-ffmpeg find /scratch -type f -print -quit)
[[ -z "$left" ]] || { echo "Native gate retained worker files" >&2; exit 1; }
echo "Verified PostgreSQL TLS, unwatched replay, logout and direct session cleanup"
