"""Regression tests for workload and BOM consistency."""

import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import verify_bom
from images import validate_images


class ImageAlignmentTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for folder in ("charts", "compose", "kubernetes"):
            shutil.copytree(
                ROOT / folder,
                self.root / folder,
                ignore=shutil.ignore_patterns("media", "secrets"),
            )
        self.stack = self.root / "e2e/docker-compose.e2e.yml"
        self.stack.parent.mkdir()
        shutil.copyfile(ROOT / "e2e" / self.stack.name, self.stack)
        components = yaml.safe_load((ROOT / "bom/v1.yaml").read_text())["components"]
        self.images = {c["name"]: c["image"] for c in components if "image" in c}

    def errors(self):
        return "\n".join(validate_images(self.root, self.images))

    def test_repository_matches(self):
        self.assertEqual(self.errors(), "")

    def test_immutable_references_required(self):
        image = self.images["core"]
        for invalid in (
            image.split("@")[0] + ":latest",
            image[:-1],
            self.images["ops-ui"],
        ):
            with self.subTest(image=invalid):
                self.images["core"] = invalid
                self.assertIn(
                    "Invalid immutable image reference for core", self.errors()
                )

    def test_e2e_cannot_swap_or_override_images(self):
        stack = yaml.safe_load(self.stack.read_text())
        services = stack["services"]
        services["core-peer"]["image"] = self.images["ops-ui"]
        services["client-peer"]["build"] = "."
        del services["worker-ffmpeg"]
        self.stack.write_text(yaml.safe_dump(stack))
        failures = self.errors()
        for name in ("core-peer", "client-peer", "worker-ffmpeg"):
            self.assertIn(f"E2E service {name} must run", failures)

    def test_swapped_references_in_compose_and_kubernetes(self):
        path = self.root / "compose/ha-postgres/docker-compose.yml"
        stack = yaml.safe_load(path.read_text())
        stack["services"]["core-1"]["image"] = self.images["ops-ui"]
        path.write_text(yaml.safe_dump(stack))
        path = self.root / "kubernetes/base/deployment-core.yaml"
        path.write_text(
            path.read_text().replace(self.images["core"], self.images["ops-ui"])
        )
        failures = self.errors()
        self.assertIn("service core-1 must run", failures)
        self.assertIn(
            "deployment-core.yaml references an image outside the BOM", failures
        )

    def test_bridges_need_published_images(self):
        for name in ("bridge-jellyfin", "bridge-webdav"):
            with self.subTest(name=name):
                image = self.images.pop(name)
                self.assertIn(f"Missing published image for {name}", self.errors())
                self.images[name] = image
                path = self.root / f"kubernetes/overlays/ha-full/deployment-{name}.yaml"
                source = path.read_text()
                path.write_text(source.replace(image, "localhost/bridge:latest"))
                self.assertIn(f"outside the BOM for {name}", self.errors())
                path.write_text(source.replace("IfNotPresent", "Never"))
                self.assertIn(
                    f"must permit pulling the published {name}", self.errors()
                )
                path.write_text(source)

    def test_helm_digest_drift(self):
        path = self.root / "charts/suyori/values.yaml"
        values = yaml.safe_load(path.read_text())
        values["image"]["digest"] = "sha256:" + "0" * 64
        values["mediaRelay"]["image"]["digest"] = "sha256:" + "1" * 64
        path.write_text(yaml.safe_dump(values))
        failures = self.errors()
        self.assertIn(
            "charts/suyori/values.yaml must run the published core digest",
            failures,
        )
        self.assertIn(
            "charts/suyori/values.yaml must run the published media-relay digest",
            failures,
        )

    def test_plugin_inventory_rejects_substitution(self):
        data = yaml.safe_load(verify_bom.BOM_PATH.read_text())
        target = next(
            item for item in data["components"] if item["name"] == "plugin-mapping-ids"
        )
        target.update(
            name="plugin-mapping-test",
            repository="https://github.com/suyori-project/plugin-mapping-test",
        )
        bom = self.root / "changed.yaml"
        bom.write_text(yaml.safe_dump(data))
        with patch.object(verify_bom, "BOM_PATH", bom):
            failures = "\n".join(verify_bom.verify_bom())
        self.assertIn("unrecognized component", failures)
        self.assertIn("plugin-mapping-ids", failures)

    def test_versioned_release_bom_matches_v1_bom(self):
        v1 = (ROOT / "bom/v1.yaml").read_text(encoding="utf-8")
        train = yaml.safe_load(v1)["release_train"]
        if "-" in train:
            self.assertEqual(verify_bom.verify_bom(), [])
            self.assertEqual(verify_bom.verify_bom(bom_path=ROOT / "bom/v1.0.0.yaml"), [])
            return
        versioned = ROOT / "bom" / f"v{train}.yaml"
        self.assertTrue(versioned.is_file(), f"missing {versioned}")
        self.assertEqual(versioned.read_text(encoding="utf-8"), v1)
        self.assertEqual(verify_bom.verify_bom(bom_path=versioned), [])
