#!/usr/bin/env bash
set -euo pipefail
out="$1"
mkdir -p "$out"
stem=frieren_154587_e01_360p_av1_opus
font="${FONT_PATH:-$(fc-match -f '%{file}' 'DejaVu Sans')}"
test -r "$font"
cat > "$out/$stem.en.ass" <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
ScaledBorderAndShadow: yes
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,34,&H00DFFF52,&H0000FFFF,&H00000000,&H66000000,-1,0,0,0,100,100,0,0,1,2,1,2,15,15,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.10,0:00:06.90,Default,,0,0,0,,{\an8\c&HFF00FF&}The first chapter
Dialogue: 0,0:00:07.00,0:00:16.00,Default,,0,0,0,,{\i1}A second sunrise
ASS
cat > "$out/$stem.vtt" <<'VTT'
WEBVTT

00:00:00.100 --> 00:00:15.900
Frieren E2E Subtitle Cue
VTT
cat > "$out/../chapters.ffmeta" <<'META'
;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=7000
title=First light
[CHAPTER]
TIMEBASE=1/1000
START=7000
END=16000
title=The journey
META
ffmpeg -nostdin -loglevel error -y -f lavfi -i 'testsrc2=duration=16:size=640x360:rate=24' \
  -f lavfi -i 'sine=frequency=440:duration=16' -c:v libaom-av1 -cpu-used 8 -row-mt 1 -threads 4 \
  -crf 47 -b:v 0 -g 24 -pix_fmt yuv420p -c:a libopus -b:a 64k -shortest "$out/$stem.webm"
ffmpeg -nostdin -loglevel error -y -i "$out/$stem.webm" -i "$out/$stem.en.ass" -i "$out/../chapters.ffmeta" \
  -map 0:v:0 -map 0:a:0 -map 1:s:0 -metadata:s:s:0 language=eng -map_chapters 2 \
  -c copy -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf "$out/frieren_154587_e02_360p_av1_opus.mkv"
ffprobe -v error -show_entries stream=codec_name:chapter=start_time,end_time -of compact "$out/frieren_154587_e02_360p_av1_opus.mkv"

# The two variants have different audio layouts and frame sizes.
ffmpeg -nostdin -loglevel error -y -i "$out/frieren_154587_e02_360p_av1_opus.mkv" \
  -f lavfi -i 'sine=frequency=880:duration=16' \
  -map 0:v:0 -map 0:a:0 -map 1:a:0 -map 0:s:0 -map 0:t:0 -map_chapters 0 \
  -metadata:s:a:0 language=jpn -metadata:s:a:1 language=eng \
  -c copy -c:a:1 libopus -b:a:1 64k \
  "$out/frieren_154587_e03_360p_av1_opus_1.0_dual_audio_sdr.mkv"
ffmpeg -nostdin -loglevel error -y -i "$out/$stem.webm" -vf scale=426:240 \
  -c:v libaom-av1 -cpu-used 8 -row-mt 1 -threads 4 -g 24 -crf 47 -b:v 0 \
  -c:a libopus -ac 2 -b:a 96k "$out/frieren_154587_e03_240p_av1_opus_2.0_sdr.webm"
