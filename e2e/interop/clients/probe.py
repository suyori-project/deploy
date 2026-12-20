"""Run interop tests with sanitized failure messages."""

import logging
import sys
import traceback

logging.disable(logging.CRITICAL)


def run(mode):
    if mode in ("dav", "dav-play"):
        import dav

        dav.check(mode == "dav-play")
    elif mode in ("jelly", "jelly-play"):
        import jelly

        jelly.check(mode == "jelly-play")
    elif mode in ("denied", "pending", "delivered", "alerts"):
        import notices

        notices.check(mode)
    elif mode.startswith("news"):
        import playback

        playback.check(mode)
    else:
        raise ValueError


if __name__ == "__main__":
    try:
        if not __debug__:
            raise RuntimeError("Test assertions must be enabled")
        run(sys.argv[1])
    except Exception as exc:  # noqa: BLE001 - third-party errors may expose credentials.
        # HTTP exceptions and third-party clients can include session URLs or headers.
        print("Interop failed", type(exc).__name__)
        for frame in traceback.extract_tb(exc.__traceback__):
            print(frame.filename.rsplit("/", 1)[-1], frame.name, frame.lineno)
        sys.exit(1)
