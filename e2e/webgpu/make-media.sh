#!/usr/bin/env bash
set -euo pipefail
out="$1"
mkdir -p "$out"
font="${FONT_PATH:-$(fc-match -f '%{file}' 'DejaVu Sans')}"
test -r "$font"

cat > "$out/../styled.ass" <<'ASS'
[Script Info]
Title: Suyori Real WebGPU Playback E2E
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,22,&H0000FFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,1,2,10,10,12,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:15.00,Default,,0,0,0,,{\an8\c&HFF00FF&}Suyori WebGPU ASS Line 1
Dialogue: 0,0:00:15.00,0:00:30.00,Default,,0,0,0,,{\i1}Suyori WebGPU ASS Line 2
ASS

cat > "$out/../chapters.ffmeta" <<'META'
;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=12000
title=Opening
[CHAPTER]
TIMEBASE=1/1000
START=12000
END=30000
title=Main Part
META

ffmpeg -nostdin -loglevel error -y \
  -f lavfi -i 'testsrc2=size=320x180:rate=15:duration=30' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=30' \
  -f lavfi -i 'sine=frequency=660:sample_rate=48000:duration=30' \
  -i "$out/../styled.ass" \
  -i "$out/../chapters.ffmeta" \
  -map 0:v:0 -map 1:a:0 -map 2:a:0 -map 3:s:0 -map_metadata 4 \
  -c:v libx265 -pix_fmt yuv420p10le -profile:v main10 -preset ultrafast \
  -x265-params 'log-level=error:keyint=15:min-keyint=15' \
  -c:a:0 flac -ac:a:0 2 -metadata:s:a:0 language=jpn -metadata:s:a:0 "title=Japanese FLAC" -disposition:a:0 default \
  -c:a:1 libopus -ac:a:1 2 -b:a:1 64k -metadata:s:a:1 language=eng -metadata:s:a:1 "title=English Opus" \
  -c:s ass -metadata:s:s:0 language=eng -metadata:s:s:0 "title=English Styled ASS" \
  -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf \
  "$out/frieren_154587_e01_360p_hevc10_flac.mkv"

ffprobe -v error -show_entries stream=codec_name,pix_fmt:chapter=start_time,end_time -of compact \
  "$out/frieren_154587_e01_360p_hevc10_flac.mkv"
