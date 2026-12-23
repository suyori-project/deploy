"""Ensure the web proxy and cluster Service names agree after rendering."""

import sys
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from services import check_compose_proxies, check_services, check_worker


class ServiceBindingsTest(unittest.TestCase):
    def setUp(self):
        self.docs = []
        for path in (ROOT / "kubernetes/base").glob("*.yaml"):
            self.docs.extend(doc for doc in yaml.safe_load_all(path.read_text()) if doc)
        self.service = next(
            obj
            for obj in self.docs
            if obj["kind"] == "Service"
            and obj["metadata"]["name"] == "suyori-core-public"
        )

    def test_unmodified_base(self):
        self.assertEqual(check_services(self.docs), [])

    def test_dns_drift(self):
        self.service["metadata"]["name"] = "suyori-core"
        self.assertIn("SUYORI_CORE_UPSTREAM", " ".join(check_services(self.docs)))

    def test_service_port_drift(self):
        self.service["spec"]["ports"][0]["port"] = 9090
        self.assertIn("SUYORI_CORE_UPSTREAM", " ".join(check_services(self.docs)))

    def test_target_port_drift(self):
        self.service["spec"]["ports"][0]["targetPort"] = "missing"
        self.assertIn("missing container port", " ".join(check_services(self.docs)))

    def test_selector_drift(self):
        self.service["spec"]["selector"]["unmatched"] = "true"
        self.assertIn("found 0", " ".join(check_services(self.docs)))

    def test_ops_port_cannot_be_exposed_through_public_service(self):
        self.service["spec"]["ports"][0]["targetPort"] = "ops"
        self.assertIn("must remain separate", " ".join(check_services(self.docs)))

    def test_compose_rejects_public_ops_and_swapped_upstreams(self):
        services = yaml.safe_load(
            (ROOT / "compose/single-node/docker-compose.yml").read_text()
        )["services"]
        self.assertEqual(check_compose_proxies("stack", services), [])
        services["core"]["ports"].append("9090:9090")
        services["client-web"]["environment"]["SUYORI_CORE_UPSTREAM"] = "core:9090"
        services["client-web"]["environment"]["SUYORI_PLUGIN_RUNNER_UPSTREAM"] = "plugin-runner:50051"
        services["ops-ui"]["environment"]["SUYORI_OPS_UPSTREAM"] = "core:8080"
        failures = check_compose_proxies("stack", services)
        self.assertEqual(len(failures), 4)

    def test_worker_requires_active_matching_transform_plugin(self):
        path = ROOT / "kubernetes/overlays/ha-full/deployment-worker-ffmpeg.yaml"
        overlay = [*self.docs, *yaml.safe_load_all(path.read_text())]
        plugin = {
            "id": "worker_ffmpeg",
            "endpoint": "http://suyori-worker-ffmpeg.suyori.svc.cluster.local:8081",
            "categories": ["playback_transform"],
        }
        self.assertEqual(check_worker({}, "suyori", self.docs), [])
        self.assertEqual(check_worker({"plugins": [plugin]}, "suyori", overlay), [])
        for plugins in (
            [],
            [plugin, plugin],
            [dict(plugin, enabled=False)],
            [dict(plugin, categories=["storage"])],
            [dict(plugin, endpoint="http://suyori-core-ops:9090")],
        ):
            with self.subTest(plugins=plugins):
                self.assertTrue(check_worker({"plugins": plugins}, "suyori", overlay))
