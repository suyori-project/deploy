#!/usr/bin/env bash
set -euo pipefail
runtime="$1"
test -d "$runtime"
# The outer mktemp directory stays private. Container UIDs must be able to
# traverse the specific read-only mounts even with a restrictive host umask.
mkdir "$runtime"/{secrets,state}
mkdir -m 0755 "$runtime"/{media,tls,providers}
chmod 0777 "$runtime/state"

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -nodes -days 2 -subj "/CN=Suyori E2E CA" -out "$runtime/secrets/ca.crt" -keyout "$runtime/ca.key" 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -nodes -subj "/CN=postgres" -out "$runtime/server.csr" -keyout "$runtime/tls/server.key" 2>/dev/null
printf 'subjectAltName=DNS:postgres\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/server.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial -out "$runtime/tls/server.crt" 2>/dev/null

mkdir -m 0755 "$runtime/web"
cp ./auth.conf "$runtime/web/auth.conf"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -nodes -subj "/CN=client-web" -out "$runtime/web.csr" -keyout "$runtime/web/web.key" 2>/dev/null
printf 'subjectAltName=DNS:client-web,DNS:client-peer\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/web.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial -out "$runtime/web/web.crt" 2>/dev/null
chmod 0644 "$runtime/web/"*

python3 - "$runtime/secrets" <<'PY'
from pathlib import Path
from secrets import token_hex
import sys

root = Path(sys.argv[1])
for name in ("postgres_password", "token_kek", "session_signing_key", "storage_signing_key",
             "relay_ticket_signing_key", "relay_control_auth_token",
             "oidc_client_secret", "anilist_client_secret", "subtitle_user", "subtitle_key", "subtitle_password"):
    (root / name).write_text(token_hex(32))
providers = root.parent / "providers"
for name in ("mal_id", "mal_secret", "simkl_id", "simkl_secret", "trakt_id", "tmdb", "tvdb",
             "prowlarr_key", "torznab_key", "newznab_key"):
    (providers / name).write_text(token_hex(24))
(providers / "anidb_client").write_text("test" + token_hex(4))
password = (root / "postgres_password").read_text()
(root / "postgres_dsn").write_text(
    f"postgres://suyori:{password}@postgres:5432/suyori?sslrootcert=/run/secrets/ca.crt"
)
PY
chmod 0644 "$runtime/tls/server.key" "$runtime/tls/server.crt" "$runtime/secrets/"*
chmod 0644 "$runtime/providers/"*
if [[ "${E2E_SUITE:-playback}" == ecosystem ]]; then
  ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=duration=4:size=320x240:rate=12' \
    -f lavfi -i 'sine=frequency=401:duration=4' -c:v libx264 -threads 2 -g 12 \
    -c:a aac -pix_fmt yuv420p -movflags +faststart "$runtime/media/primary.mp4"
else
  bash ./make-media.sh "$runtime/media"
fi
chmod 0644 "$runtime/media/"*
