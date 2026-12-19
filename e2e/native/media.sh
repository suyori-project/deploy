#!/usr/bin/env bash
set -euo pipefail
dir=$1
out="$dir/frieren_154587_e04_360p_hevc_10bit_aac_ass.mkv"
ffmpeg -nostdin -loglevel error -y -i "$dir/frieren_154587_e02_360p_av1_opus.mkv" \
  -map 0:v -map 0:a -map 0:s -c:v libx265 -preset ultrafast -g 24 \
  -x265-params 'pools=2:log-level=error' -pix_fmt yuv420p10le -c:a aac -c:s copy "$out"
ffprobe -v error -show_entries stream=codec_name,pix_fmt,profile:format=format_name \
  -of json "$out" | python3 -c '
import json, sys
media = json.load(sys.stdin)
streams = {s["codec_name"]: s for s in media["streams"]}
if ("matroska" not in media["format"]["format_name"]
        or not {"hevc", "aac", "ass"}.issubset(streams)
        or streams["hevc"]["profile"] != "Main 10"
        or streams["hevc"]["pix_fmt"] != "yuv420p10le"):
    raise SystemExit("Expected HEVC Main 10, AAC and ASS in the Matroska fixture")
print("Verified HEVC Main 10, AAC and embedded ASS in Matroska")'
chmod 0644 "$out"
