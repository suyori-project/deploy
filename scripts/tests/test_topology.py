"""Exercise the routing checks independently of schema validation."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from topology import check_server_topology, validate_plugin_runner_config


class RunnerRoutesTest(unittest.TestCase):
    def setUp(self):
        self.plugin = {
            "id": "mapping_ids",
            "endpoint": "http://plugin-runner:50051/plugins/mapping_ids",
        }
        self.runner = {"plugins": [{"kind": "mapping_ids"}]}
        self.core = {"plugins": [self.plugin]}

    def test_exact_path(self):
        self.assertEqual(check_server_topology("server", self.core), [])
        for suffix in ("_old", "/another", "?wrong", "#wrong"):
            with self.subTest(suffix=suffix):
                plugin = {**self.plugin, "endpoint": self.plugin["endpoint"] + suffix}
                self.assertTrue(check_server_topology("server", {"plugins": [plugin]}))

    def test_runner_must_enable_the_requested_mount(self):
        for mount in (
            {"kind": "mapping_ids", "enabled": False},
            {"kind": "mapping_ids", "id": "custom"},
        ):
            with self.subTest(mount=mount):
                failures = validate_plugin_runner_config(
                    "runner", {"plugins": [mount]}, self.core
                )
                self.assertIn("no enabled runner mount", failures[0])

    def test_worker_has_separate_origin(self):
        self.core["plugins"].append(
            {"id": "worker_ffmpeg", "endpoint": "http://worker-ffmpeg:8081"}
        )
        self.assertEqual(
            validate_plugin_runner_config("runner", self.runner, self.core), []
        )
        self.plugin["endpoint"] = "http://worker-ffmpeg:8081/plugins/mapping_ids"
        self.assertTrue(validate_plugin_runner_config("runner", self.runner, self.core))

    def test_distinct_mounts_with_same_kind(self):
        self.runner["plugins"].append({"kind": "mapping_ids", "id": "second"})
        self.core["plugins"].append(
            {
                "id": "second",
                "endpoint": "http://suyori-plugin-runner.suyori.svc.cluster.local:50051/plugins/second",
            }
        )
        self.assertEqual(check_server_topology("server", self.core), [])
        self.assertEqual(
            validate_plugin_runner_config("runner", self.runner, self.core), []
        )
        self.runner["plugins"][1]["id"] = "mapping_ids"
        self.assertTrue(validate_plugin_runner_config("runner", self.runner, self.core))
