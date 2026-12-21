"""Create an ephemeral stack using the same providers, schema and pins as the main suites."""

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


def read(path):
    return yaml.safe_load(path.read_text())


def save(path, document):
    path.write_text(yaml.safe_dump(document, sort_keys=False))


def validate(server, runner, views):
    schemas = load_schemas()
    errors = validate_doc_against_schema(
        "parity", server, "config.schema.json", *schemas
    )
    errors.extend(
        validate_doc_against_schema(
            "parity", views, "smart-view-bundle.schema.json", *schemas
        )
    )
    errors.extend(check_server_topology("parity", server))
    errors.extend(validate_plugin_runner_config("parity", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))


def plugin(config, plugin_id):
    (match,) = [
        item
        for item in config["plugins"]
        if item.get("id", item.get("kind")) == plugin_id
    ]
    return match


def configure(runtime):
    config = runtime / "config"
    shutil.copytree(E2E / "ecosystem", config)
    server = read(config / "server.yaml")
    runner = read(config / "plugin-runner.yaml")
    views = read(config / "smart-views.yaml")

    # Only the source and upstream provider responses are controlled by this suite.
    baseline = read(E2E / "config/server.yaml")
    runner["plugins"].append(
        plugin(read(E2E / "config/plugin-runner.yaml"), "subtitles_opensubtitles")
    )
    server["plugins"].append(plugin(baseline, "subtitles_opensubtitles"))
    server["plugins"].append(
        {
            "id": "notify_webhook",
            "categories": ["notifications"],
            "endpoint": "http://plugin-runner:50051/plugins/notify_webhook",
            "timeout_ms": 8000,
        }
    )
    runner["plugins"].append(
        {
            "kind": "notify_webhook",
            "config": {"allowed_host": "receiver.test", "timeout_ms": 4500},
            "secret_files": {
                "signing_secret": "file:///run/secrets/webhook_key",
                "url": "file:///run/secrets/webhook_url",
                "private_ca": "file:///run/secrets/ca.crt",
            },
        }
    )
    worker = plugin(baseline, "worker_ffmpeg")
    worker["endpoint"] = "http://e2e-fixtures:4101"
    # Exercise the breaker through two failed probes and a recovery probe.
    worker["circuit_breaker"] = {"failure_threshold": 2, "cooldown_seconds": 5}
    server["plugins"].append(worker)
    packs = plugin(runner, "intel_rules")["config"]["bundled_packs"]
    packs.extend(["quality_balanced", "anime_preservation", "tv_safe_hdr"])

    profiles = server["ranking_profiles"]
    profiles["chosen"].update(
        cached_only=False,
        discovery_cache_ttl_seconds=180,
        indexer_budgets={
            name: {"timeout_ms": 3000}
            for name in ("indexer_prowlarr", "indexer_torznab")
        },
    )
    profiles["tv"] = {
        "cached_only": True,
        "allowed_protocols": ["bittorrent"],
        "exclude_tags": ["cam", "dv_only"],
        "preferred_groups": ["High"],
        "max_episode_size_bytes": 2_200_000_000,
    }
    server["client_variants"] = [
        {"id": "tv", "match": {"platform": "tv"}, "ranking_profile": "tv"}
    ]
    server["prewarm_threshold_percent"] = 90
    views["views"].extend(
        [
            {
                "id": "aired_shows",
                "title": "Next Up",
                "domain": "show",
                "uses": ["home", "discovery"],
                "filter": {
                    "field": "library.has_unwatched_aired_episodes",
                    "op": "eq",
                    "value": True,
                },
                "limit": 25,
            },
            {
                "id": "aired_sequels",
                "title": "Sequels You Missed",
                "domain": "anime",
                "uses": ["home", "discovery"],
                "builtin": "sequels_you_missed",
                "limit": 25,
            },
        ]
    )
    server["delivery_policies"]["direct_first"].update(
        allow_lossless_remux=True,
        allow_audio_transcode=True,
        allow_video_transcode=False,
        preserve_ass_subtitles=True,
        preserve_embedded_fonts=True,
        preserve_chapters=True,
        preserve_hdr_metadata=True,
    )
    validate(server, runner, views)
    save(config / "server.yaml", server)
    save(config / "plugin-runner.yaml", runner)
    save(config / "smart-views.yaml", views)
    # A private checkout can have owner-only permissions. The non-root
    # containers mount just these public templates inside the private runtime.
    config.chmod(0o755)
    for path in config.glob("*.yaml"):
        path.chmod(0o644)

    stack = read(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    fixture = services["e2e-fixtures"]
    fixture["environment"].update(E2E_SUITE="ecosystem", E2E_PARITY="1")
    fixture["networks"]["e2e"]["aliases"].append("receiver.test")
    fixture["volumes"].extend(
        ["./peer:/peer:ro", "./secrets/webhook_key:/run/secrets/webhook_key:ro"]
    )
    for name in ("webhook_key", "webhook_url", "ca.crt"):
        services["plugin-runner"]["volumes"].append(
            f"./secrets/{name}:/run/secrets/{name}:ro"
        )
    fixture["build"]["context"] = str(E2E / "fixtures")
    services["playwright"]["build"]["context"] = str(E2E / "tests")
    services["worker-ffmpeg"]["environment"]["SUYORI_WORKER_ALLOWED_ORIGINS"] += (
        ",http://e2e-fixtures:4000"
    )
    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    configure(Path(sys.argv[1]).resolve())
