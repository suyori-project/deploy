"""Reject source substitutions before fetching or starting integration services."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "e2e"))
import release


class ReleaseTest(unittest.TestCase):
    def test_images_and_sources_share_official_identity(self):
        records = release.components()
        for name in ("operator", "core", "plugin-runner", "client-web"):
            item = release.entry(records, name)
            self.assertEqual(release.images(records, [name])[name], item["image"])
            for bad in (
                [],
                [item, item],
                [dict(item, repository="https://example.invalid/other")],
                [dict(item, image=item["image"].split("@")[0] + ":latest")],
                [dict(item, image=item["image"].replace(name, "other"))],
                [dict(item, image=item["image"][:-1])],
                [dict(item, image=None)],
            ):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    release.images(bad, [name])

    def test_untrusted_sources_rejected_before_git(self):
        for name in ("operator", "cli"):
            item = release.entry(release.components(), name)
            for bad in (
                [dict(item, commit="main")],
                [dict(item, repository="https://example.invalid/other")],
                [item, item],
            ):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    release.revisions(bad, [name])
        with self.assertRaises(ValueError):
            release.entry([], "../outside")
