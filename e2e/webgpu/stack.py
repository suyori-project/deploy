"""Configure the multi-container WebGPU + forced-fallback E2E stack."""

import shutil
import sys
from pathlib import Path

import yaml

E2E = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(E2E.parent / "scripts"))
from validate_deploy import (
    check_server_topology,
    load_schemas,
    validate_doc_against_schema,
    validate_plugin_runner_config,
)


def load(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def save(path: Path, doc) -> None:
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")


def configure(runtime: Path) -> None:
    config = runtime / "config"
    shutil.copytree(E2E / "config", config)
    server = load(config / "server.yaml")
    runner = load(config / "plugin-runner.yaml")

    # Route worker_ffmpeg through e2e-fixtures:4101 so we count exact worker RPCs.
    worker = next(p for p in server["plugins"] if p["id"] == "worker_ffmpeg")
    worker["endpoint"] = "http://e2e-fixtures:4101"

    # Allow progressive audio+video fallback when WebGPU is explicitly disabled.
    server["delivery_policies"]["direct_first"].update(
        allow_lossless_remux=True,
        allow_audio_transcode=True,
        allow_video_transcode=True,
    )
    # Give the non-operator member role a graceful font-budget policy (preserve_ass_subtitles=false)
    # while operator retains strict preserve_ass_subtitles=true for E2E font-budget testing.
    graceful_policy = dict(server["delivery_policies"]["direct_first"])
    graceful_policy["preserve_ass_subtitles"] = False
    server["delivery_policies"]["graceful_fonts"] = graceful_policy
    server["identity"]["rbac"]["roles"]["member"]["delivery_policy"] = "graceful_fonts"

    schemas = load_schemas()
    errors = validate_doc_against_schema("webgpu", server, "config.schema.json", *schemas)
    errors.extend(check_server_topology("webgpu", server))
    errors.extend(validate_plugin_runner_config("webgpu", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))

    save(config / "server.yaml", server)
    save(config / "plugin-runner.yaml", runner)
    config.chmod(0o755)
    for path in config.glob("*.yaml"):
        path.chmod(0o644)

    stack = load(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    services["e2e-fixtures"]["build"]["context"] = str(E2E / "fixtures")
    services["e2e-fixtures"]["environment"]["E2E_WORKER_STATS"] = "1"
    # Cap embedded fonts to 1 so 1-font Episode 1 / fallback clips succeed while 2-font Episode 2
    # exercises strict rejection vs graceful degradation in worker-ffmpeg.
    services["worker-ffmpeg"]["environment"]["SUYORI_WORKER_MAX_FONTS"] = "1"
    services["playwright"]["build"]["context"] = str(E2E / "tests")
    for name in ("plugin-runner", "core", "core-peer"):
        services[name]["volumes"] = [
            v.replace("./${E2E_CONFIG_DIR:-config}:", "./config:")
            for v in services[name]["volumes"]
        ]
    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    configure(Path(sys.argv[1]).resolve())
