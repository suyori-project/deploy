"""Unit tests for transitive BOM pin verification and media-relay rules."""

from __future__ import annotations

import base64
import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import bom_fetch
import bom_pins
import verify_bom


def _sha(char: str) -> str:
    return char * 40


def _make_sample_commits() -> dict[str, str]:
    commits = {
        "contracts": _sha("a"),
        "docs": _sha("b"),
        "sdk-rust": _sha("1"),
        "sdk-go": _sha("2"),
        "sdk-ts": _sha("3"),
        "sdk-python": _sha("4"),
        "core": _sha("5"),
        "media-relay": _sha("6"),
        "plugin-runner": _sha("7"),
        "worker-ffmpeg": _sha("8"),
        "bridge-jellyfin": _sha("9"),
        "bridge-webdav": _sha("c"),
    }
    for idx, plugin in enumerate(verify_bom.PUBLIC_PLUGINS):
        commits[plugin] = f"{idx:02x}" * 20
    return commits


def _aligned_plugin_runner_cargo(commits: dict[str, str]) -> str:
    lines = [
        "[package]",
        'name = "suyori-plugin-runner"',
        'version = "0.1.0"',
        "",
        "[dependencies]",
        f'suyori-contracts = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{commits["sdk-rust"]}" }}',
        f'suyori-plugin-sdk = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{commits["sdk-rust"]}" }}',
    ]
    for plugin in verify_bom.PUBLIC_PLUGINS:
        crate = f"suyori-{plugin}"
        lines.append(
            f'{crate} = {{ git = "https://github.com/suyori-project/{plugin}", rev = "{commits[plugin]}" }}'
        )
    return "\n".join(lines) + "\n"


def _aligned_contracts_lock(commits: dict[str, str], version: str = "v1") -> str:
    return (
        'repository = "https://github.com/suyori-project/contracts"\n'
        f'commit = "{commits["contracts"]}"\n'
        f'contract_version = "{version}"\n'
    )


def _aligned_files(commits: dict[str, str]) -> dict[tuple[str, str], str]:
    files: dict[tuple[str, str], str] = {}
    for sdk in bom_pins.SDK_CONTRACTS_LOCK_COMPONENTS:
        files[(sdk, "contracts.lock")] = _aligned_contracts_lock(commits)
    files[("plugin-runner", "Cargo.toml")] = _aligned_plugin_runner_cargo(commits)
    files[("core", "Cargo.toml")] = (
        "[workspace.dependencies]\n"
        f'suyori-contracts = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{commits["sdk-rust"]}" }}\n'
    )
    files[("worker-ffmpeg", "Cargo.toml")] = (
        "[dependencies]\n"
        f'suyori-plugin-sdk = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{commits["sdk-rust"]}" }}\n'
    )
    files[("bridge-jellyfin", "go.mod")] = (
        "module github.com/suyori-project/bridge-jellyfin\n\n"
        "go 1.26.0\n\n"
        "require (\n"
        f"\tgithub.com/suyori-project/sdk-go v0.0.0-20261223000000-{commits['sdk-go'][:12]}\n"
        ")\n"
    )
    files[("bridge-webdav", "package.json")] = json.dumps(
        {
            "name": "@suyori/bridge-webdav",
            "dependencies": {
                "@suyori/sdk": f"git+https://github.com/suyori-project/sdk-ts.git#{commits['sdk-ts']}",
            },
            "devDependencies": {
                "docs": f"github:suyori-project/docs#{commits['docs']}",
            },
        }
    )
    files[("docs", "pyproject.toml")] = (
        "[project]\n"
        'name = "suyori-docs-tools"\n'
        "dependencies = [\n"
        f'  "suyori-sdk @ git+https://github.com/suyori-project/sdk-python.git@{commits["sdk-python"]}",\n'
        "]\n"
    )
    return files


def _make_v1_1_bom_data() -> dict:
    data = yaml.safe_load((ROOT / "bom/v1.0.0.yaml").read_text(encoding="utf-8"))
    data["release_train"] = "1.1.0"
    data["components"].append(
        {
            "name": "media-relay",
            "repository": "https://github.com/suyori-project/media-relay",
            "commit": _sha("d"),
            "image": f"ghcr.io/suyori-project/media-relay@sha256:{'d' * 64}",
            "version": "1.1.0",
            "contract_version": "v1",
            "license_spdx": "AGPL-3.0-or-later",
            "category": "server",
        }
    )
    return data


class BomPinParsersTest(unittest.TestCase):
    def setUp(self) -> None:
        self.commits = _make_sample_commits()

    def test_aligned_manifests_pass(self) -> None:
        files = _aligned_files(self.commits)
        failures = bom_pins.verify_bom_pins(
            bom_commits=self.commits,
            public_plugins=verify_bom.PUBLIC_PLUGINS,
            contract_version="v1",
            fetch_file=lambda name, _commit, fname: files.get((name, fname)),
        )
        self.assertEqual(failures, [])

    def test_cargo_toml_rejects_drift_unpinned_and_unknown_repo(self) -> None:
        text = (
            "[dependencies]\n"
            f'suyori-contracts = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{_sha("f")}" }}\n'
            'suyori-plugin-sdk = { git = "https://github.com/suyori-project/sdk-rust", branch = "main" }\n'
            'mystery = { git = "https://github.com/suyori-project/unlisted-repo", rev = "' + _sha("e") + '" }\n'
            "[dev-dependencies]\n"
            'suyori-dev = { git = "https://github.com/suyori-project/sdk-rust", tag = "v1.0.0" }\n'
            "[target.'cfg(unix)'.dependencies]\n"
            f'suyori-unix = {{ git = "https://github.com/suyori-project/core", rev = "{_sha("0")}" }}\n'
            '[patch."https://github.com/suyori-project/sdk-rust"]\n'
            f'suyori-patch = {{ git = "https://github.com/suyori-project/sdk-rust", rev = "{_sha("9")}" }}\n'
        )
        failures, _, _ = bom_pins.check_cargo_toml("core", text, self.commits)
        joined = "\n".join(failures)
        self.assertIn("dependencies.suyori-contracts", joined)
        self.assertIn("pin mismatch", joined)
        self.assertIn("branch=main", joined)
        self.assertIn("unlisted-repo", joined)
        self.assertIn("not pinned in the BOM", joined)
        self.assertIn("tag=v1.0.0", joined)
        self.assertIn("target.cfg(unix).dependencies.suyori-unix", joined)
        self.assertIn("patch.https://github.com/suyori-project/sdk-rust.suyori-patch", joined)

    def test_contracts_lock_rejects_mismatch_and_missing(self) -> None:
        bad = _aligned_contracts_lock({**self.commits, "contracts": _sha("f")}, version="v2")
        failures = bom_pins.check_contracts_lock("sdk-rust", bad, self.commits, "v1")
        joined = "\n".join(failures)
        self.assertIn("pin mismatch", joined)
        self.assertIn("contract_version `v2`", joined)

        wrong_repo = (
            'repository = "https://github.com/example/other"\n'
            f'commit = "{self.commits["contracts"]}"\n'
            'contract_version = "v1"\n'
        )
        self.assertIn(
            "repository must be",
            "\n".join(bom_pins.check_contracts_lock("sdk-go", wrong_repo, self.commits, "v1")),
        )

        files = _aligned_files(self.commits)
        del files[("sdk-python", "contracts.lock")]
        res = bom_pins.verify_bom_pins(
            bom_commits=self.commits,
            public_plugins=verify_bom.PUBLIC_PLUGINS,
            contract_version="v1",
            fetch_file=lambda name, _commit, fname: files.get((name, fname)),
        )
        self.assertIn("sdk-python/contracts.lock: missing required contracts lockfile", res)

    def test_go_mod_rejects_drift_floating_and_local_replace(self) -> None:
        text = (
            "module github.com/suyori-project/bridge-jellyfin\n\n"
            "require github.com/suyori-project/sdk-go v0.0.0-20261223000000-deadbeefcafe\n"
            "require (\n"
            "\tgithub.com/suyori-project/contracts v1.0.0\n"
            ")\n"
            "replace github.com/suyori-project/sdk-go => ../sdk-go\n"
        )
        failures = bom_pins.check_go_mod("bridge-jellyfin", text, self.commits)
        joined = "\n".join(failures)
        self.assertIn("deadbeefcafe", joined)
        self.assertIn("does not pin BOM commit", joined)
        self.assertIn("unpinned target `../sdk-go`", joined)

    def test_package_json_rejects_drift_and_unpinned_refs(self) -> None:
        text = json.dumps(
            {
                "dependencies": {
                    "@suyori/sdk": f"git+https://github.com/suyori-project/sdk-ts.git#{_sha('f')}",
                    "docs": "github:suyori-project/docs#main",
                },
                "optionalDependencies": {
                    "core": "https://github.com/suyori-project/core.git",
                },
                "overrides": {
                    "@suyori/sdk-nested": {
                        "ignored": "1.0.0",
                    }
                },
            }
        )
        failures = bom_pins.check_package_json("client-web", text, self.commits)
        joined = "\n".join(failures)
        self.assertIn("dependencies.@suyori/sdk", joined)
        self.assertIn("pin mismatch", joined)
        self.assertIn("got `main`", joined)
        self.assertIn("got `<unpinned>`", joined)

    def test_pyproject_toml_rejects_drift_and_unpinned(self) -> None:
        text = (
            "[project]\n"
            "dependencies = [\n"
            f'  "suyori-sdk @ git+https://github.com/suyori-project/sdk-python.git@{_sha("f")}",\n'
            '  "suyori-docs @ git+https://github.com/suyori-project/docs.git@main",\n'
            "]\n"
            "[tool.uv.sources]\n"
            f'suyori-core = {{ git = "https://github.com/suyori-project/core", rev = "{_sha("0")}" }}\n'
            "[tool.poetry.dependencies]\n"
            'suyori-sdk = { git = "https://github.com/suyori-project/sdk-python", rev = "' + _sha("e") + '" }\n'
        )
        failures = bom_pins.check_pyproject_toml("docs", text, self.commits)
        joined = "\n".join(failures)
        self.assertIn("project.dependencies", joined)
        self.assertIn("got `main`", joined)
        self.assertIn("tool.uv.sources.suyori-core", joined)
        self.assertIn("tool.poetry.dependencies.suyori-sdk", joined)

    def test_plugin_runner_requires_sdk_rust_and_every_public_plugin(self) -> None:
        files = _aligned_files(self.commits)
        # Drop one plugin and sdk-rust from plugin-runner/Cargo.toml
        dropped_plugin = "plugin-subtitles-opensubtitles"
        filtered = [
            line
            for line in files[("plugin-runner", "Cargo.toml")].splitlines()
            if dropped_plugin not in line and "sdk-rust" not in line
        ]
        files[("plugin-runner", "Cargo.toml")] = "\n".join(filtered) + "\n"
        failures = bom_pins.verify_bom_pins(
            bom_commits=self.commits,
            public_plugins=verify_bom.PUBLIC_PLUGINS,
            contract_version="v1",
            fetch_file=lambda name, _commit, fname: files.get((name, fname)),
        )
        joined = "\n".join(failures)
        self.assertIn("missing required dependency on `sdk-rust`", joined)
        self.assertIn(f"missing required dependency on `{dropped_plugin}`", joined)

        # Missing plugin-runner/Cargo.toml entirely
        del files[("plugin-runner", "Cargo.toml")]
        failures = bom_pins.verify_bom_pins(
            bom_commits=self.commits,
            public_plugins=verify_bom.PUBLIC_PLUGINS,
            contract_version="v1",
            fetch_file=lambda name, _commit, fname: files.get((name, fname)),
        )
        self.assertIn("plugin-runner/Cargo.toml: missing required manifest", failures)

    def test_github_fetcher_handles_200_404_and_500(self) -> None:
        fetcher = bom_fetch.make_github_fetcher(token="dummy")

        class _FakeResp:
            status = 200

            def __init__(self, payload: dict) -> None:
                self._raw = json.dumps(payload).encode("utf-8")

            def read(self) -> bytes:
                return self._raw

            def __enter__(self) -> _FakeResp:
                return self

            def __exit__(self, *_args: object) -> None:
                return None

        encoded = base64.b64encode(b"hello = true\n").decode("ascii")
        with patch(
            "urllib.request.urlopen",
            return_value=_FakeResp({"encoding": "base64", "content": encoded}),
        ):
            self.assertEqual(fetcher("core", _sha("1"), "Cargo.toml"), "hello = true\n")

        err_404 = urllib.error.HTTPError("https://example", 404, "Not Found", {}, io.BytesIO())
        with patch("urllib.request.urlopen", side_effect=err_404):
            self.assertIsNone(fetcher("core", _sha("1"), "go.mod"))

        err_500 = urllib.error.HTTPError("https://example", 500, "Server Error", {}, io.BytesIO())
        with patch("urllib.request.urlopen", side_effect=err_500):
            with self.assertRaises(bom_fetch.RemoteFetchError):
                fetcher("core", _sha("1"), "Cargo.toml")


class VerifyBomIntegrationTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def _write_bom(self, filename: str, data: dict) -> Path:
        path = self.dir / filename
        path.write_text(yaml.safe_dump(data), encoding="utf-8")
        return path

    def _build_workspace(self, data: dict, drift_plugin: bool = False) -> Path:
        ws = self.dir / ("ws-drift" if drift_plugin else "ws-aligned")
        ws.mkdir()
        commits = {c["name"]: c["commit"] for c in data["components"] if "commit" in c}
        for name in commits:
            (ws / name).mkdir()
        for sdk in bom_pins.SDK_CONTRACTS_LOCK_COMPONENTS:
            (ws / sdk / "contracts.lock").write_text(
                _aligned_contracts_lock(commits), encoding="utf-8"
            )
        runner_commits = dict(commits)
        if drift_plugin:
            runner_commits["plugin-enrichment-aniskip"] = _sha("0")
        (ws / "plugin-runner" / "Cargo.toml").write_text(
            _aligned_plugin_runner_cargo(runner_commits), encoding="utf-8"
        )
        return ws

    def test_media_relay_registered_and_required_after_v1_0_0(self) -> None:
        self.assertEqual(verify_bom.EXPECTED_LICENSES["media-relay"], "AGPL-3.0-or-later")
        self.assertEqual(verify_bom.COMPONENT_REQUIRED_CATEGORIES["media-relay"], "server")

        # Historical v1.0.0 remains valid without media-relay
        self.assertEqual(verify_bom.verify_bom(bom_path=ROOT / "bom/v1.0.0.yaml"), [])

        # v1.1.0 without media-relay must fail
        missing = _make_v1_1_bom_data()
        missing["components"] = [c for c in missing["components"] if c["name"] != "media-relay"]
        failures = "\n".join(verify_bom.verify_bom(bom_path=self._write_bom("no-relay.yaml", missing)))
        self.assertIn("missing required public components: media-relay", failures)

        # v1.1.0 with wrong license or wrong category must fail
        bad = _make_v1_1_bom_data()
        relay = next(c for c in bad["components"] if c["name"] == "media-relay")
        relay["license_spdx"] = "Apache-2.0"
        relay["category"] = "tooling"
        failures = "\n".join(verify_bom.verify_bom(bom_path=self._write_bom("bad-relay.yaml", bad)))
        self.assertIn("category `tooling` must be `server`", failures)
        self.assertIn("license `Apache-2.0` violates policy", failures)

        # v1.1.0 with valid media-relay passes structural verification
        good = _make_v1_1_bom_data()
        self.assertEqual(verify_bom.verify_bom(bom_path=self._write_bom("good.yaml", good)), [])

    def test_workspace_pin_verification_aligned_and_drifted(self) -> None:
        data = _make_v1_1_bom_data()
        bom_path = self._write_bom("v1.1.0.yaml", data)

        aligned_ws = self._build_workspace(data, drift_plugin=False)
        self.assertEqual(verify_bom.verify_bom(bom_path=bom_path, workspace=aligned_ws), [])

        drifted_ws = self._build_workspace(data, drift_plugin=True)
        failures = "\n".join(verify_bom.verify_bom(bom_path=bom_path, workspace=drifted_ws))
        self.assertIn("plugin-runner/Cargo.toml", failures)
        self.assertIn("plugin-enrichment-aniskip", failures)
        self.assertIn("pin mismatch", failures)

    def test_check_pins_requires_source_and_enforces_on_v1_1_0_remote(self) -> None:
        bom_path = self._write_bom("v1.1.0.yaml", _make_v1_1_bom_data())
        failures = "\n".join(verify_bom.verify_bom(bom_path=bom_path, check_pins=True))
        self.assertIn("--check-pins requires --check-remote or --workspace", failures)

        # Remote check on v1.1.0 automatically runs transitive pin verification
        with (
            patch.object(verify_bom, "verify_remote_commit", return_value=None),
            patch.object(
                verify_bom,
                "make_github_lister",
                return_value=lambda name, _commit: {"Cargo.toml"} if name == "plugin-runner" else set(),
            ),
            patch.object(
                verify_bom,
                "make_github_fetcher",
                return_value=lambda name, _commit, fname: (
                    "[dependencies]\n" if (name, fname) == ("plugin-runner", "Cargo.toml") else None
                ),
            ),
        ):
            failures = "\n".join(verify_bom.verify_bom(bom_path=bom_path, check_remote=True))
        self.assertIn("plugin-runner/Cargo.toml: missing required dependency on `sdk-rust`", failures)
        self.assertIn("sdk-rust/contracts.lock: missing required contracts lockfile", failures)

        # Historical v1.0.0 skips transitive pin checks unless --check-pins is passed
        v100 = ROOT / "bom/v1.0.0.yaml"
        with (
            patch.object(verify_bom, "verify_remote_commit", return_value=None),
            patch.object(verify_bom, "verify_bom_pins") as mock_pins,
        ):
            self.assertEqual(verify_bom.verify_bom(bom_path=v100, check_remote=True), [])
            mock_pins.assert_not_called()

        with (
            patch.object(verify_bom, "verify_remote_commit", return_value=None),
            patch.object(verify_bom, "verify_bom_pins", return_value=["forced drift"]) as mock_pins,
        ):
            failures = verify_bom.verify_bom(bom_path=v100, check_remote=True, check_pins=True)
            mock_pins.assert_called_once()
            self.assertIn("forced drift", failures)


if __name__ == "__main__":
    unittest.main()
