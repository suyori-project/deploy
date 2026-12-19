#!/usr/bin/env bash
set -euo pipefail
runtime="$1"
test -d "$runtime"
mkdir "$runtime"/{secrets,media,state,tls}
chmod 0777 "$runtime/state"

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -nodes -days 2 -subj "/CN=Suyori E2E CA" -out "$runtime/secrets/ca.crt" -keyout "$runtime/ca.key" 2>/dev/null
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
  -nodes -subj "/CN=postgres" -out "$runtime/server.csr" -keyout "$runtime/tls/server.key" 2>/dev/null
printf 'subjectAltName=DNS:postgres\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/server.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial -out "$runtime/tls/server.crt" 2>/dev/null

python3 - "$runtime/secrets" <<'PY'
from pathlib import Path
from secrets import token_hex
import sys

root = Path(sys.argv[1])
for name in ("postgres_password", "token_kek", "session_signing_key", "storage_signing_key",
             "oidc_client_secret", "anilist_client_secret", "subtitle_user", "subtitle_key", "subtitle_password"):
    (root / name).write_text(token_hex(32))
password = (root / "postgres_password").read_text()
(root / "postgres_dsn").write_text(
    f"postgres://suyori:{password}@postgres:5432/suyori?sslrootcert=/run/secrets/ca.crt"
)
PY
chmod 0644 "$runtime/tls/server.key" "$runtime/tls/server.crt" "$runtime/secrets/"*
bash ./make-media.sh "$runtime/media"
chmod 0644 "$runtime/media/"*
