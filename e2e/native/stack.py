"""Render the native test stack from the browser suite's digest-pinned services."""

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


def load(path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def configure(runtime):
    config = runtime / "config"
    shutil.copytree(E2E / "config", config)
    server_file = config / "server.yaml"
    server = load(server_file)
    server["identity"]["session_ttl_seconds"] = 300
    server["server"]["cookie_secure"] = True
    # Use one metadata provider so native search always tests the same series.
    server["plugins"] = [p for p in server["plugins"] if p["id"] != "metadata_anidb"]
    for providers in server["metadata"]["domain_precedence"]["anime"].values():
        if "metadata_anidb" in providers:
            providers.remove("metadata_anidb")
    worker = next(p for p in server["plugins"] if p["id"] == "worker_ffmpeg")
    worker["endpoint"] = "http://e2e-fixtures:4101"
    server_file.write_text(yaml.safe_dump(server, sort_keys=False), encoding="utf-8")
    errors = validate_doc_against_schema(
        "native", server, "config.schema.json", *load_schemas()
    )
    errors.extend(check_server_topology("native", server))
    errors.extend(
        validate_plugin_runner_config(
            "native", load(config / "plugin-runner.yaml"), server
        )
    )
    if errors:
        raise SystemExit("\n".join(errors))

    stack = load(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    for name in ("core-peer", "client-peer", "media-relay-peer", "ops-ui", "playwright"):
        del services[name]
    fixture = services["e2e-fixtures"]
    fixture["build"]["context"] = str(E2E / "fixtures")
    fixture["command"] = ["node", "native.mjs"]
    fixture["volumes"].append("./native:/native:ro")
    fixture["ports"] = ["127.0.0.1::4443", "127.0.0.1::4000"]
    (runtime / "compose.yml").write_text(
        yaml.safe_dump(stack, sort_keys=False), encoding="utf-8"
    )


if __name__ == "__main__":
    configure(Path(sys.argv[1]))
