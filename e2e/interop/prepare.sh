#!/usr/bin/env bash
# All credentials and certificates are unique to this disposable stack.
set -euo pipefail
runtime=$1
mkdir "$runtime/peer"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj "/CN=e2e-fixtures" -out "$runtime/peer.csr" -keyout "$runtime/peer/key.pem" 2>/dev/null
printf 'subjectAltName=DNS:e2e-fixtures,DNS:receiver.test,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$runtime/ext"
openssl x509 -req -in "$runtime/peer.csr" -days 1 -extfile "$runtime/ext" \
  -CA "$runtime/secrets/ca.crt" -CAkey "$runtime/ca.key" -CAcreateserial -out "$runtime/peer/cert.pem" 2>/dev/null
for name in webhook_key news_user news_password; do
  openssl rand -hex 32 > "$runtime/secrets/$name"
done
openssl rand -base64 32 > "$runtime/secrets/jellyfin_key"
printf 'https://receiver.test:4446/events\n' > "$runtime/secrets/webhook_url"
chmod 0644 "$runtime/secrets/"* "$runtime/peer/"*.pem

# Use real local files with repeat episode numbers, known lengths and
# observed modification times. Keep news-only media outside the storage mount.
ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=duration=16:size=640x360:rate=12' \
  -f lavfi -i 'sine=frequency=440:duration=16' -c:v libx264 -threads 2 -g 4 \
  -c:a aac -pix_fmt yuv420p -movflags +faststart "$runtime/peer/garden.mp4"
for name in Sample.Film Season.Story.S01E01 Season.Story.S02E01; do
  cp "$runtime/peer/garden.mp4" "$runtime/media/$name.360p.H264.AAC.mp4"
done
TZ=UTC touch -t 202502030405.06 "$runtime/media/Sample.Film.360p.H264.AAC.mp4"
chmod 0644 "$runtime/media/"*
