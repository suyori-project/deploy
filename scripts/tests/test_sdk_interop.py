"""Regression tests for SDK interoperability stack isolation and contracts.lock checks."""

import importlib.util
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
_SPEC = importlib.util.spec_from_file_location(
    "sdk_interop_stack", ROOT / "e2e/sdk-interop/stack.py"
)
assert _SPEC and _SPEC.loader
stack = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(stack)


class SdkInteropTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def test_stack_uses_pinned_bom_images_and_enforces_ops_auth(self):
        stack.configure(self.root)
        server = yaml.safe_load((self.root / "config/server.yaml").read_text(encoding="utf-8"))
        self.assertTrue(server["server"]["ops_auth_required"])

        compose = yaml.safe_load((self.root / "compose.yml").read_text(encoding="utf-8"))
        browser = yaml.safe_load((ROOT / "e2e/docker-compose.e2e.yml").read_text(encoding="utf-8"))
        for name in ("core", "plugin-runner"):
            self.assertEqual(compose["services"][name]["image"], browser["services"][name]["image"])
            self.assertRegex(compose["services"][name]["image"], r"@sha256:[0-9a-f]{64}$")
        self.assertEqual(
            compose["services"]["core"]["ports"],
            ["127.0.0.1::8080", "127.0.0.1::9090"],
        )
        self.assertEqual(
            compose["services"]["e2e-fixtures"]["ports"],
            ["127.0.0.1::50051"],
        )

    def test_contracts_lock_mismatch_is_rejected(self):
        expected = "a" * 40
        for name in stack.SDKS:
            sdk_dir = self.root / name
            sdk_dir.mkdir()
            (sdk_dir / "contracts.lock").write_text(
                f'repository = "https://github.com/suyori-project/contracts"\n'
                f'commit = "{expected}"\n'
                'contract_version = "v1"\n',
                encoding="utf-8",
            )
        stack.check_contracts_locks(self.root, expected)

        (self.root / "sdk-go" / "contracts.lock").write_text(
            f'repository = "https://github.com/suyori-project/contracts"\n'
            f'commit = "{"b" * 40}"\n'
            'contract_version = "v1"\n',
            encoding="utf-8",
        )
        with self.assertRaises(ValueError):
            stack.check_contracts_locks(self.root, expected)
