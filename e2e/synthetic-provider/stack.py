"""Render the synthetic custom-provider modularity E2E stack with zero official media/tracker/source plugins."""

import sys
from pathlib import Path

import yaml

E2E = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(E2E.parent / "scripts"))
from validate_deploy import (
    CONFIG_SCHEMA_MAP,
    check_server_topology,
    load_schemas,
    validate_doc_against_schema,
    validate_plugin_runner_config,
)


def load(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def save(path: Path, doc) -> None:
    path.write_text(yaml.safe_dump(doc, sort_keys=False), encoding="utf-8")


def configure(runtime: Path, sdk_python_dir: Path) -> None:
    config = runtime / "config"
    config.mkdir(parents=True, exist_ok=True)

    server = {
        "apiVersion": "suyori.io/v1",
        "kind": "ServerConfig",
        "server": {
            "public_listen": "0.0.0.0:8080",
            "ops_listen": "0.0.0.0:9090",
            "ha_mode": False,
            "hot_reload": False,
            "cookie_secure": False,
            "cors_allowed_origins": ["http://client-web:8080", "http://127.0.0.1:8080"],
        },
        "database": {
            "postgres": {
                "dsn_file": "file:///run/secrets/postgres_dsn",
                "max_connections": 15,
                "tls_mode": "verify-full",
            }
        },
        "security": {
            "token_encryption_key_file": "file:///run/secrets/token_kek",
            "session_signing_key_file": "file:///run/secrets/session_signing_key",
        },
        "media_relay": {
            "public_base_url": "/media",
            "internal_base_url": "http://media-relay:8082/media",
            "control_listen": "0.0.0.0:9091",
            "control_endpoint": "http://core:9091",
            "ticket_signing_key_file": "file:///run/secrets/relay_ticket_signing_key",
            "control_auth_token_file": "file:///run/secrets/relay_control_auth_token",
            "revocation": {
                "heartbeat_seconds": 5,
                "staleness_window_seconds": 30,
                "replay_buffer_size": 4096,
                "fail_closed": True,
            },
        },
        "infrastructure": {
            "event_bus": {"backend": "postgres"},
            "client_transport": {"backend": "websocket_and_sse", "heartbeat_seconds": 15},
            "distributed_cache": {"backend": "postgres"},
            "presence_store": {"backend": "postgres"},
            "outbox_queue": {"backend": "postgres"},
            "lease_coordinator": {"backend": "postgres"},
        },
        "plugins": [
            {
                "id": "identity_oidc",
                "endpoint": "http://plugin-runner:50051/plugins/identity_oidc",
                "categories": ["identity"],
                "timeout_ms": 5000,
            },
            {
                "id": "acme_tracker",
                "endpoint": "http://synthetic-providers:4401",
                "categories": ["library"],
                "timeout_ms": 5000,
            },
            {
                "id": "beta_meta",
                "endpoint": "http://synthetic-providers:4402",
                "categories": ["metadata"],
                "timeout_ms": 5000,
            },
            {
                "id": "gamma_rec",
                "endpoint": "http://synthetic-providers:4403",
                "categories": ["recommendation"],
                "timeout_ms": 5000,
            },
            {
                "id": "delta_sub",
                "endpoint": "http://synthetic-providers:4404",
                "categories": ["subtitles"],
                "timeout_ms": 5000,
            },
            {
                "id": "epsilon_stream",
                "endpoint": "http://synthetic-providers:4405",
                "categories": ["storage"],
                "timeout_ms": 5000,
            },
        ],
        "identity": {
            "default_provider_plugin_id": "identity_oidc",
            "self_service_tracker_oauth": True,
            "provisioning_mode": "jit",
            "session_ttl_seconds": 86400,
            "rbac": {
                "roles": {
                    "operator": {
                        "ops_read": True,
                        "multi_profile": True,
                        "max_profiles": 5,
                        "watch_together_host": True,
                        "ranking_profile": "default_direct",
                        "delivery_policy": "direct_first",
                    }
                },
                "group_mappings": {"suyori_admins": ["operator"]},
            },
        },
        "metadata": {
            "cache_ttl_seconds": 300,
            "stale_while_revalidate_seconds": 3600,
            "domain_precedence": {
                "show": {
                    "titles": ["beta_meta"],
                    "synopses": ["beta_meta"],
                    "episodes": ["beta_meta"],
                    "artwork": ["beta_meta"],
                }
            },
        },
        "library_sync": {
            "poll_interval_seconds": 3600,
            "trackers": [
                {
                    "plugin_id": "acme_tracker",
                    "domains": ["show"],
                    "sync_role": "bidirectional",
                    "conflict_policy": "non_regressive_merge",
                }
            ],
        },
        "ranking_profiles": {
            "default_direct": {
                "cached_only": True,
                "allowed_protocols": ["storage_path", "http_direct"],
            }
        },
        "delivery_policies": {
            "direct_first": {
                "prefer_direct_redirect": True,
                "allow_lossless_remux": False,
                "allow_audio_transcode": False,
                "allow_video_transcode": False,
            }
        },
        "presentation": {
            "catalog_files": ["./catalogs.yaml"],
            "smart_view_files": ["./smart-views.yaml"],
            "shelf_files": ["./shelves.yaml"],
        },
    }

    catalogs = {
        "apiVersion": "suyori.io/v1",
        "kind": "CatalogBundle",
        "catalogs": [
            {
                "id": "gamma_recs",
                "title": "Gamma Recommendations",
                "domain": "show",
                "cache_ttl_seconds": 60,
                "stale_while_revalidate_seconds": 60,
                "source": {
                    "type": "plugin_recommendation",
                    "plugin_id": "gamma_rec",
                    "seed_statuses": ["watching", "completed"],
                    "min_seed_score": 70,
                },
            }
        ],
    }

    smart_views = {
        "apiVersion": "suyori.io/v1",
        "kind": "SmartViewBundle",
        "views": [
            {
                "id": "gamma_picks",
                "title": "Gamma Picks",
                "domain": "show",
                "uses": ["home"],
                "base_catalog_ref": "gamma_recs",
                "limit": 20,
            }
        ],
    }

    shelves = {
        "apiVersion": "suyori.io/v1",
        "kind": "ShelfBundle",
        "policy": {"allow_profile_overrides": True, "locked_shelf_ids": []},
        "layouts": [
            {
                "placement": "home",
                "shelves": [
                    {
                        "id": "home_gamma_picks",
                        "title": "Gamma Picks",
                        "source": {"smart_view_ref": "gamma_picks"},
                        "max_items": 10,
                        "empty_behavior": "hide",
                    }
                ],
            }
        ],
    }

    runner = {
        "listen": "0.0.0.0:50051",
        "plugins": [
            {
                "kind": "identity_oidc",
                "id": "identity_oidc",
                "config": {
                    "issuer_url": "http://e2e-fixtures:4000",
                    "client_id": "suyori-e2e",
                },
                "secret_files": {
                    "client_secret": "file:///run/secrets/oidc_client_secret",
                },
            }
        ],
    }

    docs = {
        "server.yaml": server,
        "catalogs.yaml": catalogs,
        "smart-views.yaml": smart_views,
        "shelves.yaml": shelves,
    }
    schemas, registry = load_schemas()
    errors: list[str] = []
    for filename, doc in docs.items():
        errors.extend(
            validate_doc_against_schema(
                f"synthetic/{filename}", doc, CONFIG_SCHEMA_MAP[filename], schemas, registry
            )
        )
    errors.extend(check_server_topology("synthetic/server.yaml", server))
    errors.extend(validate_plugin_runner_config("synthetic/plugin-runner.yaml", runner, server))
    if errors:
        raise SystemExit("\n".join(errors))

    for filename, doc in docs.items():
        save(config / filename, doc)
    save(config / "plugin-runner.yaml", runner)
    config.chmod(0o755)
    for path in config.glob("*.yaml"):
        path.chmod(0o644)

    stack = load(E2E / "docker-compose.e2e.yml")
    services = stack["services"]
    for unused in ("core-peer", "client-peer", "media-relay-peer", "ops-ui", "worker-ffmpeg", "playwright"):
        services.pop(unused, None)

    services["e2e-fixtures"]["build"]["context"] = str(E2E / "fixtures")
    services["synthetic-providers"] = {
        "image": "python:3.12-alpine",
        "command": ["python3", "/synthetic/plugins_server.py"],
        "environment": {
            "SUYORI_SDK_PYTHON_SRC": "/sdk-python/src",
            "SYNTHETIC_MEDIA_FILE": "/media/starlight.mp4",
            "SYNTHETIC_MEDIA_URL": "http://synthetic-providers:4406/epsilon/starlight.mp4",
        },
        "volumes": [
            f"{E2E / 'synthetic-provider'}:/synthetic:ro",
            f"{sdk_python_dir}:/sdk-python:ro",
            "./media:/media:ro",
        ],
        "ports": ["127.0.0.1::4406"],
        "networks": ["e2e"],
    }

    for name in ("plugin-runner", "core"):
        services[name]["volumes"] = [
            v.replace("./${E2E_CONFIG_DIR:-config}:", "./config:")
            for v in services[name]["volumes"]
        ]

    # Stock published client-web with zero custom nginx mounts!
    services["client-web"].pop("volumes", None)
    services["client-web"]["ports"] = ["127.0.0.1::8080"]
    save(runtime / "compose.yml", stack)


if __name__ == "__main__":
    configure(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
