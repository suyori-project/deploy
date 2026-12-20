"""The optional bridges must use the TLS gateway and share only the necessary files."""

import unittest
from pathlib import Path, PurePosixPath

import yaml

OVERLAY = Path(__file__).resolve().parents[2] / "kubernetes" / "overlays" / "ha-full"
BRIDGES = {"bridge-webdav", "bridge-jellyfin"}


class BridgeDeploymentTest(unittest.TestCase):
    def test_gateways_only(self):
        policy = yaml.safe_load((OVERLAY / "networkpolicy-bridges.yaml").read_text())[
            "spec"
        ]
        self.assertIn("Ingress", policy["policyTypes"])
        selector = policy["podSelector"]
        self.assertEqual(
            selector["matchLabels"], {"app.kubernetes.io/part-of": "suyori"}
        )
        (match,) = selector["matchExpressions"]
        self.assertEqual(match["key"], "app.kubernetes.io/component")
        self.assertEqual(match["operator"], "In")
        self.assertEqual(set(match["values"]), BRIDGES)
        (rule,) = policy["ingress"]
        self.assertEqual(rule["ports"], [{"protocol": "TCP", "port": 8081}])
        self.assertEqual(
            rule["from"],
            [
                {
                    "namespaceSelector": {
                        "matchLabels": {"suyori.io/ingress-gateway": "true"}
                    }
                }
            ],
        )

    def test_tls_and_ticket_files(self):
        resources = yaml.safe_load((OVERLAY / "kustomization.yaml").read_text())[
            "resources"
        ]
        self.assertIn("networkpolicy-bridges.yaml", resources)
        for name in BRIDGES:
            with self.subTest(bridge=name):
                path = OVERLAY / f"deployment-{name}.yaml"
                self.assertIn(path.name, resources)
                deployment, service = yaml.safe_load_all(path.read_text())
                pod = deployment["spec"]["template"]
                self.assertEqual(
                    pod["metadata"]["labels"]["app.kubernetes.io/component"], name
                )
                self.assertEqual(service["spec"]["type"], "ClusterIP")
                spec = pod["spec"]
                (container,) = spec["containers"]
                self.assertEqual(container["name"], name)
                self.assertEqual(
                    container["readinessProbe"]["httpGet"]["path"], "/healthz"
                )
                env = {e["name"]: e for e in container["env"]}
                self.assertNotIn("SUYORI_API_TOKEN_FILE", env)
                endpoints = {"SUYORI_CORE_API_URL": "core-https-origin"}
                if name == "bridge-jellyfin":
                    endpoints["SUYORI_BRIDGE_PUBLIC_URL"] = "jellyfin-https-origin"
                for option, key in endpoints.items():
                    ref = env[option]["valueFrom"]["configMapKeyRef"]
                    self.assertEqual(
                        ref, {"name": "suyori-bridge-settings", "key": key}
                    )
                files = {}
                volumes = {v["name"]: v for v in spec["volumes"]}
                for mount in container["volumeMounts"]:
                    self.assertTrue(mount["readOnly"])
                    volume = volumes[mount["name"]]
                    source = volume.get("configMap", volume.get("secret"))
                    for item in source["items"]:
                        path = PurePosixPath(mount["mountPath"]) / item["path"]
                        self.assertTrue(path.is_absolute())
                        uri = f"file://{path}"
                        files[uri] = (
                            source.get("name") or source["secretName"],
                            item["key"],
                        )
                self.assertEqual(
                    files[env["SUYORI_CORE_CA_FILE"]["value"]],
                    ("suyori-bridge-settings", "core-ca.crt"),
                )
                if name == "bridge-jellyfin":
                    self.assertEqual(
                        files[env["SUYORI_JELLYFIN_KEY_FILE"]["value"]],
                        ("suyori-jellyfin", "jellyfin-ticket-key"),
                    )
                    self.assertEqual(len(files), 2)
                else:
                    self.assertEqual(len(files), 1)
