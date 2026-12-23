"""Verify live TCP policy decisions from an unprivileged pod without credentials."""

import ipaddress
import json
import re

ROLE = "app.kubernetes.io/component"
PROBE = r"""
for dest in "$@"; do
    timeout 2s /bin/bash --noprofile --norc -c 'exec 3<>"/dev/tcp/$1/$2"' _ "${dest%:*}" "${dest##*:}" >/dev/null 2>&1
    printf "%s " "$?"
done
"""


def client(cluster):
    # Reuse the test database image for Bash and timeout. No volumes are mounted.
    postgres = cluster.resource("deployment", "postgres-test")
    image = postgres["spec"]["template"]["spec"]["containers"][0]["image"]
    assert re.fullmatch(r"docker.io/library/postgres:[^@]+@sha256:[a-f0-9]{64}", image)
    pod = {
        "kind": "Pod",
        "apiVersion": "v1",
        "metadata": {"name": "policy-check"},
        "spec": {
            "automountServiceAccountToken": False,
            "enableServiceLinks": False,
            "restartPolicy": "Never",
            "activeDeadlineSeconds": 240,
            "terminationGracePeriodSeconds": 1,
            "securityContext": {
                "runAsNonRoot": True,
                "runAsUser": 999,
                "runAsGroup": 999,
                "seccompProfile": {"type": "RuntimeDefault"},
            },
            "containers": [
                {
                    "name": "check",
                    "image": image,
                    "command": ["/bin/sleep", "240"],
                    "securityContext": {
                        "readOnlyRootFilesystem": True,
                        "allowPrivilegeEscalation": False,
                        "capabilities": {"drop": ["ALL"]},
                    },
                    "resources": {
                        "requests": {"cpu": "5m", "memory": "8Mi"},
                        "limits": {"cpu": "100m", "memory": "32Mi"},
                    },
                }
            ],
        },
    }
    cluster.kubectl("create", "-f", "-", stdin=json.dumps(pod))
    cluster.kubectl(
        "wait", "--for=condition=Ready", "--timeout=25s", "pod/policy-check"
    )


def address(cluster, name, port):
    service = cluster.resource("service", name)["spec"]
    assert service.get("type") == "ClusterIP"
    assert [item["port"] for item in service["ports"]] == [port]
    return f"{ipaddress.IPv4Address(service['clusterIP'])}:{port}"


def verify(cluster, wait):
    # The same pod must gain and lose access on label changes. An error, missing
    # tool or refused connection never counts as a policy-enforced timeout.
    client(cluster)
    destinations = [
        address(cluster, f"{prefix}-{suffix}", port)
        for prefix in ("suyori-core", "smoke-suyori")
        for suffix, port in (("public", 8080), ("ops", 9090), ("relay-control", 9091))
    ]
    destinations.append(address(cluster, "suyori-ops-ui", 8090))

    def test(role, expected):
        cluster.patch("pod", "policy-check", {"metadata": {"labels": {ROLE: role}}})

        def observed():
            result = cluster.kubectl(
                "exec",
                "policy-check",
                "--",
                "/bin/bash",
                "--noprofile",
                "--norc",
                "-c",
                PROBE,
                "_",
                *destinations,
            )
            return [int(code) for code in result.split()] == expected

        wait(f"Helm and overlay isolation for {role}", observed, timeout=42)

    try:
        test("client-web", [0, 124, 124, 0, 124, 124, 124])
        test("ops-ui", [124, 0, 124, 124, 0, 124, 124])
        test("media-relay", [124, 124, 0, 124, 124, 0, 124])
        test("unrelated", [124, 124, 124, 124, 124, 124, 124])
        cluster.patch(
            "namespace",
            "suyori",
            {"metadata": {"labels": {"suyori.io/ops-gateway": "true"}}},
        )
        try:
            test("ops-gateway", [124, 124, 124, 124, 124, 124, 0])
        finally:
            cluster.patch(
                "namespace",
                "suyori",
                {"metadata": {"labels": {"suyori.io/ops-gateway": None}}},
            )
    finally:
        cluster.kubectl("delete", "pod", "policy-check", "--wait=false")
