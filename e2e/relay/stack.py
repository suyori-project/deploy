"""Render the multi-replica media-relay guarantees E2E Compose stack."""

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

    # Point storage_local through our transparent upstream gate to exercise 403 -> RenewRelayGrant.
    storage = next(p for p in runner["plugins"] if p.get("id") == "storage_local")
    storage["config"]["url_base"] = "http://relay-upstream:4300/files"

    # Drop unused worker_ffmpeg for this focused relay scaling/memory/revocation/renewal suite.
    server["plugins"] = [p for p in server["plugins"] if p["id"] != "worker_ffmpeg"]

    schemas = load_schemas()
    errors = validate_doc_against_schema("relay", server, "config.schema.json", *schemas)
    errors.extend(check_server_topology("relay", server))
    errors.extend(validate_plugin_runner_config("relay", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))

    save(config / "server.yaml", server)
    save(config / "plugin-runner.yaml", runner)
    config.chmod(0o755)
    for path in config.glob("*.yaml"):
        path.chmod(0o644)

    stack = load(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    for unused in ("ops-ui", "worker-ffmpeg", "playwright"):
        services.pop(unused, None)

    services["e2e-fixtures"]["build"]["context"] = str(E2E / "fixtures")
    services["relay-upstream"] = {
        "build": {"context": str(E2E / "fixtures")},
        "command": ["node", "/relay/upstream.mjs"],
        "depends_on": ["plugin-runner"],
        "environment": {
            "PORT": "4300",
            "RUNNER_HOST": "plugin-runner",
            "RUNNER_PORT": "50051",
        },
        "volumes": [f"{E2E / 'relay'}:/relay:ro"],
        "ports": ["127.0.0.1::4300"],
        "networks": ["e2e"],
    }

    for name in ("plugin-runner", "core", "core-peer"):
        services[name]["volumes"] = [
            v.replace("./${E2E_CONFIG_DIR:-config}:", "./config:")
            for v in services[name]["volumes"]
        ]

    services["client-web"]["ports"] = ["127.0.0.1::8080"]
    services["client-peer"]["ports"] = ["127.0.0.1::8080"]
    services["media-relay"]["ports"] = ["127.0.0.1::8082"]
    services["media-relay-peer"]["ports"] = ["127.0.0.1::8082"]

    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    configure(Path(sys.argv[1]).resolve())
