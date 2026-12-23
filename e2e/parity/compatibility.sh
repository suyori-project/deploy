#!/usr/bin/env bash
# Compare every decoded frame of the video track before and after audio conversion.
set -euo pipefail
media="$2/media"
state="$2/state"
original="$media/main10.mkv"

video_hash() {
  ffmpeg -nostdin -loglevel error -i "$1" -map 0:v:0 -f hash -hash sha256 -
}

case "$1" in
  generate)
    ffmpeg -nostdin -loglevel error -i "$media/frieren_154587_e03_360p_av1_opus_1.0_dual_audio_sdr.mkv" \
      -map 0 -map_chapters 0 -c copy -c:v libx265 -preset veryfast -pix_fmt yuv420p10le \
      -x265-params pools=2:frame-threads=2:log-level=error:keyint=24 -c:a:0 eac3 -b:a:0 192k "$original"
    ;;
  verify)
    test "$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 "$original")" = eac3
    cd "$state"
    test "$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 clip.mp4)" = aac
    test "$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,pix_fmt -of csv=p=0 clip.mp4)" = hevc,yuv420p10le
    # Progressive fragmented MP4 places ftyp+moov in the initial HTTP 206 range
    # so clients can initialize Main 10 HEVC + AAC decoding immediately.
    test "$(ffprobe -v fatal -select_streams v:0 -show_entries stream=codec_name,pix_fmt -of csv=p=0 prefix.mp4)" = hevc,yuv420p10le
    test "$(ffprobe -v fatal -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 prefix.mp4)" = aac
    frames=$(ffprobe -v error -select_streams v:0 -count_frames -show_entries stream=nb_read_frames -of csv=p=0 clip.mp4)
    [[ "$frames" =~ ^[1-9][0-9]*$ ]] || {
      echo "Converted MP4 contains no decodable video frames" >&2
      exit 1
    }
    echo "Verified progressive fMP4 header in initial 32 KiB range and $frames decoded frames"
    before=$(video_hash "$original")
    after=$(video_hash clip.mp4)
    [[ "$before" = SHA256=* && "$before" = "$after" ]]
    # The styled cue switches at seven seconds. Render a frame in the second cue.
    for variant in plain styled; do
      filters=()
      if [[ "$variant" = styled ]]; then
        mkdir fonts
        mv DejaVuSans.ttf fonts/
        filters=(-vf ass=clip.ass:fontsdir=fonts)
      fi
      ffmpeg -nostdin -loglevel error -i clip.mp4 -ss 8 -frames:v 1 "${filters[@]}" \
        -c:v rawvideo -pix_fmt rgb24 -f rawvideo "$variant.rgb"
      test -s "$variant.rgb"
    done
    if cmp -s plain.rgb styled.rgb; then
      echo "Missing rendered subtitle" >&2
      exit 1
    fi
    echo "Verified unchanged Main 10 video, AAC and rendered ASS after seeking"
    ;;
  *) exit 2 ;;
esac
