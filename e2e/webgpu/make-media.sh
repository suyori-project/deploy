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
Style: Default,DejaVu Sans,20,&H0000FFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,1,2,10,10,12,1
Style: Sign,DejaVu Sans,16,&H00FF00FF,&H000000FF,&H00101010,&H80000000,-1,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 1,0:00:00.00,0:00:12.00,Sign,,0,0,0,,{\an8\pos(160,20)\fad(150,150)\c&HFF00FF&}Episode 1: Opening Title
Dialogue: 0,0:00:00.00,0:00:15.00,Default,,0,0,0,,{\b1}Suyori WebGPU ASS Dialogue 1
Dialogue: 1,0:00:12.00,0:01:45.00,Sign,,0,0,0,,{\an8\c&HFF00FF&\bord2}Main Arc — Typeset Sign
Dialogue: 0,0:00:15.00,0:01:45.00,Default,,0,0,0,,{\i1}Suyori WebGPU ASS Dialogue 2
Dialogue: 0,0:01:45.00,0:02:00.00,Default,,0,0,0,,{\fad(100,200)}Suyori WebGPU ASS Ending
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
END=105000
title=Main Part
[CHAPTER]
TIMEBASE=1/1000
START=105000
END=120000
title=Ending
META

# Primary version: 720p-tagged BD HEVC 10-bit + FLAC/Opus dual-audio + complex styled ASS + embedded font + 3 chapters.
# Uses 160x90 @ 5fps testsrc2 (continuously animated grid + counter) with Main 10 yuv420p10le so single-threaded WASM HEVC
# decode + CPU SwiftShader stays well ahead of real-time and produces non-trivial pixel deltas across every frame interval.
ffmpeg -nostdin -loglevel error -y \
  -f lavfi -i 'testsrc2=size=160x90:rate=5:duration=120' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=120' \
  -f lavfi -i 'sine=frequency=660:sample_rate=48000:duration=120' \
  -i "$out/../styled.ass" \
  -i "$out/../chapters.ffmeta" \
  -map 0:v:0 -map 1:a:0 -map 2:a:0 -map 3:s:0 -map_metadata 4 \
  -c:v libx265 -pix_fmt yuv420p10le -profile:v main10 -preset ultrafast \
  -x265-params 'log-level=error:keyint=5:min-keyint=5:bframes=0' \
  -c:a:0 flac -ac:a:0 2 -metadata:s:a:0 language=jpn -metadata:s:a:0 "title=Japanese FLAC" -disposition:a:0 default \
  -c:a:1 libopus -ac:a:1 2 -b:a:1 64k -metadata:s:a:1 language=eng -metadata:s:a:1 "title=English Opus" \
  -c:s ass -metadata:s:s:0 language=eng -metadata:s:s:0 "title=English Styled ASS" \
  -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf \
  "$out/frieren_154587_e01_720p_bd_hevc10_flac_dual_audio.mkv"

# Alternate version: 360p-tagged HEVC 10-bit + Opus audio + same styled ASS + embedded font + chapters
# for verifying paused mid-episode version switching during WebGPU playback.
ffmpeg -nostdin -loglevel error -y \
  -f lavfi -i 'testsrc2=size=128x72:rate=5:duration=120' \
  -f lavfi -i 'sine=frequency=520:sample_rate=48000:duration=120' \
  -i "$out/../styled.ass" \
  -i "$out/../chapters.ffmeta" \
  -map 0:v:0 -map 1:a:0 -map 2:s:0 -map_metadata 3 \
  -c:v libx265 -pix_fmt yuv420p10le -profile:v main10 -preset ultrafast \
  -x265-params 'log-level=error:keyint=5:min-keyint=5:bframes=0' \
  -c:a:0 libopus -ac:a:0 2 -b:a:0 64k -metadata:s:a:0 language=jpn -metadata:s:a:0 "title=Japanese Opus" -disposition:a:0 default \
  -c:s ass -metadata:s:s:0 language=eng -metadata:s:s:0 "title=English Styled ASS" \
  -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf \
  "$out/frieren_154587_e01_360p_hevc10_opus.mkv"

# Episode 2 fixtures for worker-ffmpeg over-budget embedded font handling and Core FallbackTrace
# propagation: 1080p BD candidate attaches 2 TrueType fonts (exceeds SUYORI_WORKER_MAX_FONTS=1),
# while 720p fallback candidate attaches 1 TrueType font (within budget).
font_alt="${FONT_ALT_PATH:-$(fc-match -f '%{file}' 'DejaVu Sans:bold')}"
if [ ! -r "$font_alt" ]; then
  font_alt="$font"
fi

ffmpeg -nostdin -loglevel error -y \
  -f lavfi -i 'testsrc2=size=160x90:rate=5:duration=8' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=8' \
  -i "$out/../styled.ass" \
  -map 0:v:0 -map 1:a:0 -map 2:s:0 \
  -c:v libx265 -pix_fmt yuv420p10le -profile:v main10 -preset ultrafast \
  -x265-params 'log-level=error:keyint=5:min-keyint=5:bframes=0' \
  -c:a:0 flac -ac:a:0 2 -metadata:s:a:0 language=jpn -metadata:s:a:0 "title=Japanese FLAC" -disposition:a:0 default \
  -c:s ass -metadata:s:s:0 language=eng -metadata:s:s:0 "title=English Styled ASS" \
  -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf \
  -attach "$font_alt" -metadata:s:t:1 mimetype=font/ttf -metadata:s:t:1 filename=DejaVuSansAlt.ttf \
  "$out/frieren_154587_e02_1080p_bd_hevc10_2fonts.mkv"

ffmpeg -nostdin -loglevel error -y \
  -f lavfi -i 'testsrc2=size=160x90:rate=5:duration=8' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=8' \
  -i "$out/../styled.ass" \
  -map 0:v:0 -map 1:a:0 -map 2:s:0 \
  -c:v libx265 -pix_fmt yuv420p10le -profile:v main10 -preset ultrafast \
  -x265-params 'log-level=error:keyint=5:min-keyint=5:bframes=0' \
  -c:a:0 flac -ac:a:0 2 -metadata:s:a:0 language=jpn -metadata:s:a:0 "title=Japanese FLAC" -disposition:a:0 default \
  -c:s ass -metadata:s:s:0 language=eng -metadata:s:s:0 "title=English Styled ASS" \
  -attach "$font" -metadata:s:t:0 mimetype=font/ttf -metadata:s:t:0 filename=DejaVuSans.ttf \
  "$out/frieren_154587_e02_720p_hevc10_1font.mkv"

ffprobe -v error -show_entries stream=codec_name,pix_fmt:chapter=start_time,end_time -of compact \
  "$out/frieren_154587_e01_720p_bd_hevc10_flac_dual_audio.mkv"
ffprobe -v error -show_entries stream=codec_name,pix_fmt:chapter=start_time,end_time -of compact \
  "$out/frieren_154587_e01_360p_hevc10_opus.mkv"
ffprobe -v error -show_entries stream=codec_type,codec_name -of compact \
  "$out/frieren_154587_e02_1080p_bd_hevc10_2fonts.mkv"
ffprobe -v error -show_entries stream=codec_type,codec_name -of compact \
  "$out/frieren_154587_e02_720p_hevc10_1font.mkv"
