"""Prepare an isolated stack from the validated ecosystem and release BOM."""

import secrets
import shutil
import sys
from pathlib import Path
from uuid import UUID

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


def validate(server, runner):
    errors = validate_doc_against_schema(
        "interop", server, "config.schema.json", *load_schemas()
    )
    errors.extend(check_server_topology("interop", server))
    errors.extend(validate_plugin_runner_config("interop", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))


def bind(config, profile):
    assert str(UUID(profile)) == profile
    path = config / "plugin-runner.yaml"
    runner = read(path)
    (dest,) = [p for p in runner["plugins"] if p["kind"] == "presence_discord"]
    dest["config"]["profile_id"] = profile
    validate(read(config / "server.yaml"), runner)
    save(path, runner)


def configure(runtime):
    config = runtime / "config"
    shutil.copytree(E2E / "ecosystem", config, dirs_exist_ok=True)
    server = read(config / "server.yaml")
    runner = read(config / "plugin-runner.yaml")
    # Exercise only the real Newznab and NNTP code paths for remote releases.
    omit = {"test_source", "indexer_prowlarr", "indexer_torznab"}
    server["plugins"] = [p for p in server["plugins"] if p["id"] not in omit]
    runner["plugins"] = [p for p in runner["plugins"] if p["kind"] not in omit]
    ids = [str(10**17 + secrets.randbelow(8 * 10**17)) for _ in range(2)]
    for kind, category, options, files in [
        (
            "storage_local",
            "storage",
            {
                "root_dir": "/media",
                "url_base": "http://plugin-runner:50051/plugins/storage_local/files",
            },
            {"signing_key": "storage_signing_key"},
        ),
        (
            "source_nntp",
            "source",
            {
                "host": "127.0.0.1",
                "port": 4563,
                "timeout_ms": 2500,
                "stream_base_url": "http://plugin-runner:50051/plugins/source_nntp/streams",
            },
            {"user": "news_user", "password": "news_password", "ca": "ca.crt"},
        ),
        (
            "notify_webhook",
            "notifications",
            {"allowed_host": "receiver.test", "timeout_ms": 4500},
            {
                "signing_secret": "webhook_key",
                "url": "webhook_url",
                "private_ca": "ca.crt",
            },
        ),
        (
            "presence_discord",
            "presence",
            {
                "application_id": ids[0],
                "user_id": ids[1],
                "timeout_ms": 1500,
                "profile_id": str(UUID(int=1)),
                "ipc_path": "/run/discord/ipc/discord-ipc-0",
            },
            {},
        ),
    ]:
        runner["plugins"].append(
            {
                "kind": kind,
                "config": options,
                "secret_files": {
                    k: "file:///run/secrets/" + f for k, f in files.items()
                },
            }
        )
        server["plugins"].append(
            {
                "id": kind,
                "categories": [category],
                "endpoint": "http://plugin-runner:50051/plugins/" + kind,
                "timeout_ms": 8000,
                "circuit_breaker": {"failure_threshold": 2, "cooldown_seconds": 5},
            }
        )
    # Same destination without the dedicated private CA must be denied before TCP.
    runner["plugins"].append(
        {
            "kind": "notify_webhook",
            "id": "denied",
            "config": {"allowed_host": "receiver.test"},
            "secret_files": {
                "url": "file:///run/secrets/webhook_url",
                "signing_secret": "file:///run/secrets/webhook_key",
            },
        }
    )
    server["ranking_profiles"]["chosen"] = {
        "cached_only": False,
        "allowed_protocols": ["storage_path", "usenet_nzb"],
    }
    server["ranking_profiles"]["control"] = {
        "cached_only": True,
        "allowed_protocols": ["storage_path"],
    }
    validate(server, runner)
    save(config / "server.yaml", server)
    save(config / "plugin-runner.yaml", runner)

    stack = read(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    fixture = services["e2e-fixtures"]
    fixture["build"]["context"] = str(E2E / "fixtures")
    fixture["networks"]["e2e"]["aliases"].append("receiver.test")
    fixture["environment"].update(
        E2E_SUITE="ecosystem",
        E2E_INTEROP="1",
        E2E_DISCORD_APP=ids[0],
        E2E_DISCORD_USER=ids[1],
    )
    fixture["volumes"] += ["./peer:/peer:ro", "discord:/run/discord"]
    runner_service = services["plugin-runner"]
    runner_service["volumes"].append("discord:/run/discord:ro")
    for name in ["webhook_url", "webhook_key", "news_user", "news_password", "ca.crt"]:
        runner_service["volumes"].append(f"./secrets/{name}:/run/secrets/{name}:ro")
    for name in ["webhook_key", "news_user", "news_password"]:
        fixture["volumes"].append(f"./secrets/{name}:/run/secrets/{name}:ro")
    stack["volumes"] = {"discord": {}, "grants": {}}
    tests = services["playwright"]
    tests["build"]["context"] = str(E2E / "tests")
    tests["environment"]["E2E_BRIDGE_DIR"] = "/grants"
    tests["volumes"].append("grants:/grants")
    services["interop"] = {
        "build": {"context": str(E2E / "interop/clients")},
        "networks": ["e2e"],
        "profiles": ["test"],
        "read_only": True,
        "tmpfs": ["/tmp:rw,size=64m,mode=1777"],
        "environment": {"REQUESTS_CA_BUNDLE": "/run/ca.crt", "HOME": "/tmp"},
        "volumes": ["grants:/grants:ro", "./secrets/ca.crt:/run/ca.crt:ro"],
    }
    images = {
        entry["name"]: entry.get("image")
        for entry in read(E2E.parent / "bom/v1.yaml")["components"]
    }
    for name in ("bridge-jellyfin", "bridge-webdav"):
        service = {
            "image": images[name],
            "networks": ["e2e"],
            "read_only": True,
            "cap_drop": ["ALL"],
            "security_opt": ["no-new-privileges:true"],
            "volumes": ["./secrets/ca.crt:/etc/suyori/core-ca.crt:ro"],
            "environment": {
                "SUYORI_CORE_API_URL": "https://client-web:8443",
                "SUYORI_CORE_CA_FILE": "file:///etc/suyori/core-ca.crt",
            },
        }
        if name == "bridge-jellyfin":
            service["environment"].update(
                SUYORI_JELLYFIN_KEY_FILE="file:///run/secrets/jellyfin-ticket-key",
                SUYORI_BRIDGE_PUBLIC_URL="https://e2e-fixtures:4445",
            )
            service["volumes"].append(
                "./secrets/jellyfin_key:/run/secrets/jellyfin-ticket-key:ro"
            )
        services[name] = service
    services["jellyfin-peer"] = dict(services["bridge-jellyfin"])
    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    runtime = Path(sys.argv[1])
    if len(sys.argv) == 3:
        bind(runtime / "config", sys.argv[2])
    else:
        configure(runtime)
