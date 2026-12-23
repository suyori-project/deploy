"""Render the SDK interoperability stack and verify SDK contracts.lock pins."""

import shutil
import sys
import tomllib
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

SDKS = ("sdk-rust", "sdk-go", "sdk-ts", "sdk-python")


def load(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def check_contracts_locks(sources: Path, expected_contracts_commit: str) -> None:
    """Verify every fetched official SDK pins the frozen contracts commit from the BOM."""
    for name in SDKS:
        lock_path = sources / name / "contracts.lock"
        if not lock_path.is_file():
            raise ValueError(f"{name} is missing contracts.lock")
        lock = tomllib.loads(lock_path.read_text(encoding="utf-8"))
        if lock.get("commit") != expected_contracts_commit:
            raise ValueError(
                f"{name}/contracts.lock pins {lock.get('commit')!r}, expected {expected_contracts_commit!r}"
            )
        if lock.get("contract_version") != "v1":
            raise ValueError(f"{name}/contracts.lock has unexpected contract_version {lock.get('contract_version')!r}")


def configure(runtime: Path) -> None:
    config = runtime / "config"
    shutil.copytree(E2E / "config", config)
    server_file = config / "server.yaml"
    server = load(server_file)
    # Enforce authenticated RBAC on OpsService so SDK ops auth + ops_read checks run live.
    server["server"]["ops_auth_required"] = True
    server["plugins"] = [p for p in server["plugins"] if p["id"] != "worker_ffmpeg"]
    server_file.write_text(yaml.safe_dump(server, sort_keys=False), encoding="utf-8")

    errors = validate_doc_against_schema(
        "sdk-interop", server, "config.schema.json", *load_schemas()
    )
    errors.extend(check_server_topology("sdk-interop", server))
    errors.extend(
        validate_plugin_runner_config(
            "sdk-interop", load(config / "plugin-runner.yaml"), server
        )
    )
    if errors:
        raise SystemExit("\n".join(errors))

    stack = load(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    for name in (
        "core-peer",
        "client-web",
        "client-peer",
        "media-relay",
        "media-relay-peer",
        "ops-ui",
        "worker-ffmpeg",
        "playwright",
    ):
        services.pop(name, None)

    services["e2e-fixtures"]["build"]["context"] = str(E2E / "fixtures")
    services["e2e-fixtures"]["ports"] = ["127.0.0.1::50051"]
    services["plugin-runner"]["volumes"] = [
        v.replace("./${E2E_CONFIG_DIR:-config}:", "./config:")
        for v in services["plugin-runner"]["volumes"]
    ]
    services["core"]["volumes"] = [
        v.replace("./${E2E_CONFIG_DIR:-config}:", "./config:")
        for v in services["core"]["volumes"]
    ]
    services["core"]["ports"] = ["127.0.0.1::8080", "127.0.0.1::9090"]

    (runtime / "compose.yml").write_text(
        yaml.safe_dump(stack, sort_keys=False), encoding="utf-8"
    )


if __name__ == "__main__":
    configure(Path(sys.argv[1]))
