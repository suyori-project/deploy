#!/usr/bin/env bash
# Build the exact release clients, run the GPUI Wayland zero-copy probe,
# check Android JVM/bridge suites, and run the live native wire gate.
set -euo pipefail
cd "$(dirname "$0")"
sources=$(mktemp -d "$PWD/../.runtime.clients.XXXXXXXX")
trap 'rm -rf -- "$sources"' EXIT
export GIT_TERMINAL_PROMPT=0
export CARGO_TARGET_DIR="$sources/target" CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0

python3 clients.py "$sources"
cargo build --locked --manifest-path "$sources/client-core/Cargo.toml" --example native_gate
cargo build --locked --manifest-path "$sources/client-desktop/Cargo.toml" --bin suyori-desktop
"$CARGO_TARGET_DIR/debug/suyori-desktop" --capabilities > "$sources/desktop.json"

echo "=== Verifying GPUI zero-copy Wayland composition ==="
bash "$sources/client-desktop/tests/media/make.sh" "$sources/probe.mkv"
if [[ -z "${SUYORI_WAYLAND_COMPOSITOR:-}" ]]; then
  if command -v labwc >/dev/null 2>&1; then
    export SUYORI_WAYLAND_COMPOSITOR=labwc
  elif ! command -v weston >/dev/null 2>&1; then
    echo "Expected labwc or weston for GPUI Wayland compositor verification" >&2
    exit 1
  fi
fi
bash "$sources/client-desktop/tests/media/wayland.sh" \
  "$CARGO_TARGET_DIR/debug/suyori-desktop" --probe-compositor "$sources/probe.mkv" \
  > "$sources/desktop-probe.json"
python3 probe_check.py "$sources/desktop-probe.json"

echo "=== Verifying Android capability export and JVM/bridge client suites ==="
(
  cd "$sources/client-android"
  scripts/export-capabilities "$sources/android.json" hevc,h264 aac 2160 10 2
  env -u ANDROID_HOME -u ANDROID_SDK_ROOT ./gradlew --no-daemon :core-client:test
  ./gradlew --no-daemon -Psuyori.includeBridge=true :bridge:test
)

export E2E_ANDROID_DIR="$sources/client-android"
bash verify.sh "$CARGO_TARGET_DIR/debug/examples/native_gate" \
  "$sources/desktop.json" "$sources/android.json"
