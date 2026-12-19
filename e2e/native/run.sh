#!/usr/bin/env bash
# Build the exact release clients, then run the socket test on a fresh stack.
set -euo pipefail
cd "$(dirname "$0")"
sources=$(mktemp -d "$PWD/../.runtime.clients.XXXXXXXX")
trap 'rm -rf -- "$sources"' EXIT
export GIT_TERMINAL_PROMPT=0
export CARGO_TARGET_DIR="$sources/target" CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0

python3 clients.py "$sources"
cargo build --locked --manifest-path "$sources/client-core/Cargo.toml" --example native_gate
cargo run --locked --manifest-path "$sources/client-desktop/Cargo.toml" \
  --bin suyori-desktop -- --capabilities > "$sources/desktop.json"
(
  cd "$sources/client-android"
  scripts/export-capabilities "$sources/android.json" hevc,h264 aac 2160 10 2
)
bash verify.sh "$CARGO_TARGET_DIR/debug/examples/native_gate" \
  "$sources/desktop.json" "$sources/android.json"
