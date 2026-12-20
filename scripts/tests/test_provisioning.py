"""Keep directory provisioning confined to its own browser test stack."""

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
E2E = ROOT / "e2e"
sys.path.insert(0, str(E2E))
from provisioning import stack


class ProvisioningTest(unittest.TestCase):
    def setUp(self):
        runtime = tempfile.TemporaryDirectory()
        self.addCleanup(runtime.cleanup)
        self.root = Path(runtime.name)
        (self.root / "secrets").mkdir()
        stack.configure(self.root)
        self.services = stack.read(self.root / "compose.yml")["services"]

    def test_directory_does_not_change_default_configuration(self):
        baseline = stack.read(E2E / "config/server.yaml")["identity"]
        self.assertEqual(baseline["provisioning_mode"], "jit")
        self.assertNotIn("scim_bearer_token_file", baseline)
        server = stack.read(self.root / "config/server.yaml")
        self.assertTrue(server["server"]["cookie_secure"])
        self.assertEqual(server["identity"]["provisioning_mode"], "scim_only")
        ref = server["identity"]["scim_bearer_token_file"]
        self.assertEqual(ref, "file:///run/secrets/directory")
        runner = stack.read(self.root / "config/plugin-runner.yaml")
        (provider,) = [p for p in runner["plugins"] if p.get("id") == "identity_oidc"]
        self.assertEqual(provider["secret_files"]["scim_bearer_token"], ref)
        self.assertEqual(provider["config"]["scim_state_file"], "/directory/state.json")

    def test_private_mounts_and_pinned_images(self):
        base = stack.read(E2E / "docker-compose.e2e.yml")["services"]
        self.assertEqual(set(self.services), set(base))
        readers = set()
        writers = set()
        for name, service in self.services.items():
            self.assertFalse(service.get("ports"))
            self.assertEqual(service.get("image"), base[name].get("image"))
            for mount in service.get("volumes", []):
                if "/secrets/directory" in mount:
                    self.assertEqual(
                        mount, "./secrets/directory:/run/secrets/directory:ro"
                    )
                    readers.add(name)
                if mount.startswith("./directory:"):
                    self.assertEqual(mount, "./directory:/directory")
                    writers.add(name)
        self.assertEqual(readers, {"core", "core-peer", "plugin-runner", "playwright"})
        self.assertEqual(writers, {"plugin-runner"})
        grant = (self.root / "secrets/directory").read_bytes()
        self.assertGreaterEqual(len(grant), 32)
        for document in self.root.rglob("*.y*ml"):
            self.assertFalse(grant in document.read_bytes(), document.name)
