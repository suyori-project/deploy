"""Exercise the pinned Python SDK against live Core over JSON and binary Protobuf."""

from __future__ import annotations

import os
import sys


def verify_mode(use_proto: bool) -> None:
    from suyori_sdk import ConnectError, OpsClient, SuyoriClient

    public_url = os.environ["SUYORI_PUBLIC_URL"]
    ops_url = os.environ["SUYORI_OPS_URL"]
    ops_token = os.environ["SUYORI_OPS_TOKEN"]
    member_token = os.environ["SUYORI_MEMBER_TOKEN"]
    profile_id = os.environ["SUYORI_PROFILE_ID"]
    media_id = os.environ["SUYORI_MEDIA_ID"]
    mode = "proto" if use_proto else "json"

    anon = SuyoriClient(public_url, use_proto=use_proto)
    providers = anon.auth.list_auth_providers()
    provider_ids = {p.get("pluginId") for p in providers.get("providers", [])}
    assert "identity_oidc" in provider_ids, f"missing identity_oidc in {providers}"

    try:
        anon.profile.list_profiles()
    except ConnectError as err:
        assert err.code == "unauthenticated", f"expected unauthenticated, got {err.code}"
    else:
        raise AssertionError("unauthenticated ListProfiles must fail closed")

    authed = SuyoriClient(public_url, access_token=ops_token, use_proto=use_proto)
    profiles = authed.profile.list_profiles().get("profiles", [])
    assert any(p.get("profileId") == profile_id for p in profiles), f"missing profile {profile_id}"

    entries = authed.library.list_library_entries(profile_id, include_media=True).get("entries", [])
    assert any(e.get("media", {}).get("canonicalId") == media_id for e in entries), f"missing media {media_id} in {entries}"

    # Verify ops_auth_required + ops_read RBAC enforcement
    anon_ops = OpsClient(ops_url, use_proto=use_proto)
    try:
        anon_ops.get_system_overview()
    except ConnectError as err:
        assert err.code == "unauthenticated", f"expected ops unauthenticated, got {err.code}"
    else:
        raise AssertionError("unauthenticated OpsService must fail when ops_auth_required=true")

    member_ops = OpsClient(ops_url, access_token=member_token, use_proto=use_proto)
    try:
        member_ops.get_system_overview()
    except ConnectError as err:
        assert err.code == "permission_denied", f"expected ops permission_denied, got {err.code}"
    else:
        raise AssertionError("member without ops_read must be denied OpsService")

    ops = OpsClient(ops_url, access_token=ops_token, use_proto=use_proto)
    overview = ops.get_system_overview()
    assert overview.get("serverVersion"), f"missing Core serverVersion in {overview}"
    plugins = ops.list_plugin_statuses().get("plugins", [])
    plugin_ids = {p.get("manifest", {}).get("id") for p in plugins}
    assert {"identity_oidc", "storage_local"} <= plugin_ids, f"unexpected plugins {plugin_ids}"
    infra = ops.get_infrastructure_status()
    assert len(infra.get("backends", [])) >= 6, f"unexpected backends {infra}"
    cfg = ops.get_effective_config()
    assert cfg.get("redactedYaml"), "missing redactedYaml from GetEffectiveConfig"
    print(f"PASS sdk-python ({mode}): Public API + OpsService RBAC verified", flush=True)


def main() -> int:
    sys.path.insert(0, os.environ["SUYORI_SDK_PYTHON_SRC"])
    verify_mode(use_proto=False)
    verify_mode(use_proto=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
