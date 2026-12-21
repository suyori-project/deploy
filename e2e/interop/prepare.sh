#!/usr/bin/env bash
# All credentials and certificates are unique to this disposable stack.
set -euo pipefail
runtime=$1
bash "$(dirname "$0")/../prepare-receiver.sh" "$runtime"
for name in news_user news_password; do
  openssl rand -hex 32 > "$runtime/secrets/$name"
done
openssl rand -base64 32 > "$runtime/secrets/jellyfin_key"
chmod 0644 "$runtime/secrets/"*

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
