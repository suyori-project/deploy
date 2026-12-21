#!/usr/bin/env bash
# All credentials and certificates are unique to this disposable stack.
set -euo pipefail
runtime=$1
mkdir -m 0755 "$runtime/peer"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj "/CN=e2e-fixtures" -out "$runtime/peer.csr" -keyout "$runtime/peer/key.pem" 2>/dev/null
printf 'subjectAltName=DNS:e2e-fixtures,DNS:receiver.test,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/peer.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial -out "$runtime/peer/cert.pem" 2>/dev/null
openssl rand -hex 32 > "$runtime/secrets/webhook_key"
printf 'https://receiver.test:4446/events\n' > "$runtime/secrets/webhook_url"
chmod 0644 "$runtime/secrets/webhook_key" "$runtime/secrets/webhook_url" "$runtime/peer/"*.pem
