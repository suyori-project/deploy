"""Validate GPUI zero-copy Wayland compositor probe output."""

import json
import sys
from pathlib import Path


def validate_probe(data: dict) -> list[str]:
    failures: list[str] = []
    if data.get("seamless_scene_graph_verified") is not True:
        failures.append("seamless_scene_graph_verified must be true")
    playback = data.get("playback") or {}
    if playback.get("backend") != "wayland":
        failures.append(f"expected wayland backend, got {playback.get('backend')!r}")
    if playback.get("cpu_readbacks_in_render_path") != 0:
        failures.append(
            f"expected 0 CPU readbacks, got {playback.get('cpu_readbacks_in_render_path')!r}"
        )
    if playback.get("child_windows") != 0:
        failures.append(f"expected 0 child windows, got {playback.get('child_windows')!r}")
    if int(playback.get("video_resizes", 0)) < 1:
        failures.append("expected at least 1 video resize")
    if int(playback.get("moving_pixels", 0)) <= 120:
        failures.append("expected > 120 moving video pixels")
    if int(playback.get("overlay_alpha_blended_moving_pixels", 0)) <= 40:
        failures.append("expected > 40 alpha-blended moving overlay pixels")
    if int(playback.get("styled_subtitle_pixels", 0)) <= 80:
        failures.append("expected > 80 styled ASS subtitle pixels")
    return failures


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: probe_check.py PROBE_OUTPUT.json", file=sys.stderr)
        return 2
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    failures = validate_probe(payload)
    if failures:
        print("GPUI COMPOSITOR PROBE FAILED:", file=sys.stderr)
        for failure in failures:
            print(f"  - {failure}", file=sys.stderr)
        return 1
    print("Verified GPUI zero-copy Wayland composition, alpha overlay, resize, and ASS subtitles")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
