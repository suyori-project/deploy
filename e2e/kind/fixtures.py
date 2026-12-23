"""Fixture secrets and an in-cluster HTTPS endpoint for the bridge health probes."""

import base64
import json
import secrets
import subprocess

import yaml


def prepare(cluster, root):
    folder = cluster.folder
    host = "test-edge.suyori.svc.cluster.local"
    dsn = (folder / "dsn").read_text().replace("/postgres/ca.crt", "/suyori/ca.crt")
    (folder / "postgres-dsn").write_text(dsn)
    for item in [
        "storage-signing-key",
        "anilist-client-secret",
        "oidc-client-secret",
        "ticket-signing-key",
        "control-auth-token",
    ]:
        (folder / item).write_text(secrets.token_hex(32))

    def mount(name, *files):
        cluster.kubectl(
            "create",
            "secret",
            "generic",
            name,
            *(f"--from-file={folder / key}" for key in files),
        )

    mount(
        "suyori-core-secrets",
        "postgres-dsn",
        "ca.crt",
        "token-kek",
        "session-signing-key",
        "storage-signing-key",
        "anilist-client-secret",
        "oidc-client-secret",
    )
    # The alternative controller example projects keys into different mount points.
    mount("suyori-postgres-secret", "dsn", "ca.crt")
    mount("suyori-security-secret", "token-kek", "session-signing-key")
    mount("suyori-media-relay-secrets", "ticket-signing-key", "control-auth-token")
    (folder / "jellyfin-ticket-key").write_bytes(
        base64.b64encode(secrets.token_bytes(32))
    )
    mount("suyori-jellyfin", "jellyfin-ticket-key")

    def cert(*args):
        subprocess.run(["openssl", *args], cwd=folder, capture_output=True, check=True)

    cert(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        f"/CN={host}",
        "-keyout",
        "web.key",
        "-out",
        "web.csr",
    )
    (folder / "edge.ext").write_text(
        f"subjectAltName=DNS:{host}\nextendedKeyUsage=serverAuth\n"
    )
    cert(
        "x509",
        "-req",
        "-in",
        "web.csr",
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "1",
        "-out",
        "web.crt",
        "-extfile",
        "edge.ext",
    )
    mount("test-https", "web.crt", "web.key")
    cluster.kubectl(
        "create",
        "configmap",
        "suyori-bridge-settings",
        "--from-literal=core-https-origin=https://" + host + ":8443",
        "--from-literal=jellyfin-https-origin=https://jellyfin.test",
        f"--from-file=core-ca.crt={folder / 'ca.crt'}",
    )
    cluster.kubectl(
        "create",
        "configmap",
        "test-tls",
        f"--from-file=auth.conf.template={root / 'e2e/auth.conf'}",
    )
    edge = yaml.safe_load(
        (root / "kubernetes/base/deployment-client-web.yaml").read_text()
    )
    labels = {
        "app.kubernetes.io/name": "test-edge",
        "app.kubernetes.io/component": "client-web",
    }
    edge["metadata"] = {"name": "test-edge", "labels": labels}
    spec = edge["spec"]
    spec["replicas"] = 1
    spec["selector"]["matchLabels"] = labels
    spec["template"]["metadata"]["labels"] = labels
    pod = spec["template"]["spec"]
    pod["volumes"].extend(
        [
            {"name": "tls", "secret": {"secretName": "test-https", "defaultMode": 288}},
            {"name": "edge", "configMap": {"name": "test-tls"}},
        ]
    )
    pod["containers"][0]["volumeMounts"].extend(
        [
            {"name": "tls", "mountPath": "/etc/suyori-test", "readOnly": True},
            {
                "name": "edge",
                "mountPath": "/etc/nginx/templates/auth.conf.template",
                "subPath": "auth.conf.template",
                "readOnly": True,
            },
        ]
    )
    cluster.kubectl("apply", "--server-side", "-f", "-", stdin=json.dumps(edge))
    cluster.kubectl(
        "expose", "deployment", "test-edge", "--port=8443", "--target-port=8443"
    )
