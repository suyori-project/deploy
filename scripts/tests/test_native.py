"""Reject untrusted native sources, mismatched pins and unobserved workers."""

import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "e2e/native"))
import clients
import probe_check
import release
import stack


class NativeTest(unittest.TestCase):
    def setUp(self):
        runtime = tempfile.TemporaryDirectory()
        self.addCleanup(runtime.cleanup)
        self.root = Path(runtime.name)
        bom = yaml.safe_load((ROOT / "bom/v1.yaml").read_text())
        self.entries = [c for c in bom["components"] if c["name"] in clients.CLIENTS]

    def test_reject_missing_duplicate_or_mutable_clients(self):
        pins = release.revisions(self.entries, clients.CLIENTS)
        self.assertEqual(set(pins), set(clients.CLIENTS))
        for entries in (self.entries[1:], self.entries + self.entries[:1]):
            with self.assertRaises(ValueError):
                release.revisions(entries, clients.CLIENTS)
        for field, value in (
            ("repository", "https://example.invalid/client-core"),
            ("commit", "main"),
            ("commit", "a" * 39),
            ("commit", "g" * 40),
        ):
            entries = [dict(self.entries[0], **{field: value}), *self.entries[1:]]
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                release.revisions(entries, clients.CLIENTS)

    def test_both_apps_must_pin_the_same_native_library(self):
        expected = release.revisions(self.entries, clients.CLIENTS)["client-core"]
        desktop = self.root / "client-desktop" / "Cargo.toml"
        android = self.root / "client-android" / "gradle" / "client-core.rev"
        desktop.parent.mkdir(parents=True)
        android.parent.mkdir(parents=True)
        stale = "1" * 40
        for linux, mobile in (
            (expected, expected),
            (stale, expected),
            (expected, stale),
        ):
            desktop.write_text(
                "[dependencies.suyori-client-core]\n"
                f'git = "{release.ORG}/client-core"\nrev = "{linux}"\n'
            )
            android.write_text(mobile + "\n")
            with self.subTest(desktop=linux, android=mobile):
                if linux == mobile:
                    clients.check_pins(self.root, expected)
                else:
                    with self.assertRaises(ValueError):
                        clients.check_pins(self.root, expected)

    def test_native_stack_isolated_and_digest_pinned(self):
        stack.configure(self.root)
        services = stack.load(self.root / "compose.yml")["services"]
        browser = stack.load(ROOT / "e2e/docker-compose.e2e.yml")["services"]
        for name in ("core", "media-relay", "plugin-runner", "worker-ffmpeg", "client-web"):
            self.assertEqual(services[name]["image"], browser[name]["image"])
            self.assertRegex(services[name]["image"], r"@sha256:[0-9a-f]{64}$")
        ports = {name: s["ports"] for name, s in services.items() if s.get("ports")}
        self.assertEqual(
            ports, {"e2e-fixtures": ["127.0.0.1::4443", "127.0.0.1::4000"]}
        )
        server = stack.load(self.root / "config/server.yaml")
        self.assertTrue(server["server"]["cookie_secure"])
        self.assertEqual(server["identity"]["session_ttl_seconds"], 300)
        endpoints = {p["id"]: p["endpoint"] for p in server["plugins"]}
        self.assertEqual(endpoints["worker_ffmpeg"], "http://e2e-fixtures:4101")

    def test_gpui_probe_check_rejects_unverified_or_readback_sessions(self):
        valid = {
            "seamless_scene_graph_verified": True,
            "playback": {
                "backend": "wayland",
                "cpu_readbacks_in_render_path": 0,
                "child_windows": 0,
                "video_resizes": 2,
                "moving_pixels": 400,
                "overlay_alpha_blended_moving_pixels": 120,
                "styled_subtitle_pixels": 250,
            },
        }
        self.assertEqual(probe_check.validate_probe(valid), [])
        for mutated in (
            {**valid, "seamless_scene_graph_verified": False},
            {**valid, "playback": {**valid["playback"], "cpu_readbacks_in_render_path": 1}},
            {**valid, "playback": {**valid["playback"], "child_windows": 1}},
            {**valid, "playback": {**valid["playback"], "styled_subtitle_pixels": 0}},
        ):
            self.assertTrue(probe_check.validate_probe(mutated))
