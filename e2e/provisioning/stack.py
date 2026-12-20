"""Exercise opt-in directory provisioning without changing the default JIT stack."""

import secrets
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


def save(path, data):
    path.write_text(yaml.safe_dump(data, sort_keys=False))


def configure(runtime):
    config = runtime / "config"
    shutil.copytree(E2E / "config", config)
    server = read(config / "server.yaml")
    runner = read(config / "plugin-runner.yaml")
    bearer = runtime / "secrets/directory"
    bearer.write_text(secrets.token_urlsafe(48))
    # Only these containers receive the grant, from a private temporary tree.
    bearer.chmod(0o444)
    state = runtime / "directory"
    state.mkdir()
    state.chmod(0o777)  # The rootless runner owns the files it creates here.
    ref = "file:///run/secrets/directory"
    server["server"]["cookie_secure"] = True
    server["identity"].update(provisioning_mode="scim_only", scim_bearer_token_file=ref)
    (oidc,) = [p for p in runner["plugins"] if p.get("id") == "identity_oidc"]
    oidc["config"]["scim_state_file"] = "/directory/state.json"
    oidc["secret_files"]["scim_bearer_token"] = ref
    errors = validate_doc_against_schema(
        "provisioning", server, "config.schema.json", *load_schemas()
    )
    errors.extend(check_server_topology("provisioning", server))
    errors.extend(validate_plugin_runner_config("provisioning", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))
    save(config / "server.yaml", server)
    save(config / "plugin-runner.yaml", runner)

    stack = read(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    for name, context in [("e2e-fixtures", "fixtures"), ("playwright", "tests")]:
        services[name]["build"]["context"] = str(E2E / context)
    for name in ("core", "core-peer", "plugin-runner", "playwright"):
        # The two replicas initially share a YAML anchor.
        service = services[name]
        service["volumes"] = [
            *service["volumes"],
            "./secrets/directory:/run/secrets/directory:ro",
        ]
    services["playwright"]["volumes"].append("./secrets/ca.crt:/run/ca.crt:ro")
    services["plugin-runner"]["volumes"].append("./directory:/directory")
    template = E2E / "provisioning/directory.conf.template"
    for name in ("client-web", "client-peer"):
        service = services[name]
        service["volumes"] = [
            *service["volumes"],
            f"{template}:/etc/nginx/templates/directory.conf.template:ro",
        ]
    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    configure(Path(sys.argv[1]))
