"""Check published images, service wiring and durable state through the live API."""

import ipaddress
import json
import re
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
HA = ROOT / "kubernetes/overlays/ha-full"
STATIC = {
    "suyori-operator": ("operator", 2),
    "suyori-core": ("core", 2),
    "smoke-suyori-core": ("core", 2),
    "suyori-client-web": ("client-web", 2),
    "suyori-plugin-runner": ("plugin-runner", 1),
    "suyori-worker-ffmpeg": ("worker-ffmpeg", 1),
    "suyori-bridge-jellyfin": ("bridge-jellyfin", 2),
    "suyori-bridge-webdav": ("bridge-webdav", 2),
    "suyori-ops-ui": ("ops-ui", 1),
    "test-edge": ("client-web", 1),
}
HEALTH = {
    "suyori-client-web": 8080,
    "suyori-plugin-runner": 50051,
    "suyori-worker-ffmpeg": 8081,
    "suyori-bridge-webdav": 8081,
    "suyori-bridge-jellyfin": 8081,
    "suyori-ops-ui": 8090,
}


def install(cluster):
    if not cluster.isolated or not cluster.config.is_file():
        raise RuntimeError("Helm requires the isolated kind cluster")
    cluster.kubectl("apply", "--server-side", "-k", str(HA))
    subprocess.run(
        [
            "helm",
            "install",
            "smoke",
            str(ROOT / "charts/suyori"),
            "--kubeconfig",
            str(cluster.config),
            "--kube-context",
            "kind-" + cluster.name,
            "--namespace",
            "suyori",
            "--no-hooks",
        ],
        env=cluster.env,
        check=True,
        capture_output=True,
        timeout=90,
    )


def ready(cluster, images):
    deployments = {
        d["metadata"]["name"]: d
        for d in json.loads(cluster.kubectl("get", "deployments", "-o", "json"))[
            "items"
        ]
    }
    if set(deployments) != set(STATIC) | {"postgres-test"}:
        return False
    for name, (package, count) in STATIC.items():
        spec = deployments[name]["spec"]
        status = deployments[name].get("status", {})
        assert spec["replicas"] == count
        (container,) = spec["template"]["spec"]["containers"]
        assert container["image"] == images[package], f"{name} image drift"
        if name != "suyori-operator":
            assert container.get("readinessProbe"), f"{name} lacks readiness"
        if not all(
            status.get(k) == count
            for k in (
                "availableReplicas",
                "updatedReplicas",
                "readyReplicas",
                "replicas",
            )
        ):
            return False
    return deployments["postgres-test"].get("status", {}).get("availableReplicas") == 1


def request(cluster, service, port, path):
    return cluster.kubectl(
        "get", f"--raw=/api/v1/namespaces/suyori/services/{service}:{port}/proxy/{path}"
    )


def sql(cluster, query):
    return cluster.kubectl(
        "exec",
        "-i",
        "deployment/postgres-test",
        "--",
        "psql",
        "-U",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-XqAt",
        stdin=query,
    )


def seed(cluster):
    assert sql(cluster, "SELECT count(*) FROM infra_outbox") == "0"
    sql(cluster, Path(__file__).with_name("queue.sql").read_text())
    assert sql(cluster, "SELECT count(*) FROM infra_outbox") == "1"


def services(cluster):
    for service, port in HEALTH.items():
        # Both bridges return HTTP 200 with no body after a real Core RPC.
        # kubectl --raw exits nonzero on upstream errors.
        request(cluster, service, port, "healthz")
    for prefix in ("suyori-core", "smoke-suyori"):
        check_core(cluster, prefix)
    # Both Core Deployments have two independent client addresses over TLS.
    assert (
        sql(
            cluster,
            """
        SELECT count(DISTINCT client_addr) >= 4 AND bool_and(ssl)
          FROM pg_stat_ssl JOIN pg_stat_activity USING(pid)
          WHERE datname=current_database() AND client_addr IS NOT NULL
    """,
        )
        == "t"
    )
    print(
        "Verified both bridges, worker, runner, web, Ops and four TLS Core replicas",
        flush=True,
    )


def check_core(cluster, prefix):
    status = json.loads(request(cluster, prefix + "-public", 8080, "readyz"))
    assert status["status"] == "ready"
    metrics = request(cluster, prefix + "-ops", 9090, "metrics")
    assert re.search(r"^suyori_pending_outbox_items 1(?:\.0+)?$", metrics, re.MULTILINE)
    # Verify non-exposure after a positive request to the same service.
    public = cluster.proxy("services", prefix + "-public", 8080, "metrics")
    assert "suyori_pending_outbox_items" not in public


def discovered(cluster, pod=None, *, offline=False):
    server = "127.0.0.1:8090"
    if pod:
        ip = cluster.resource("pod", pod)["status"]["podIP"]
        server = f"{ipaddress.IPv4Address(ip)}:9090"
    output = cluster.kubectl(
        "exec",
        "deployment/suyori-ops-ui",
        "--",
        "wget",
        "-qO-",
        "-T",
        "12",
        "--header=Content-Type: application/json",
        "--header=Connect-Protocol-Version: 1",
        "--post-data={}",
        f"http://{server}/suyori.ops.v1.OpsService/ListPluginStatuses",
        check=False,
    )
    if not output:
        return False
    plugins = {p["manifest"]["id"]: p for p in json.loads(output)["plugins"]}

    def healthy(name):
        return (
            name in plugins
            and plugins[name]["manifest"].get("version") not in (None, "", "unknown")
            and plugins[name].get("health") == "HEALTH_STATE_HEALTHY"
        )

    if offline:
        return (
            healthy("intel_rules")
            and plugins.get("worker_ffmpeg", {}).get("health")
            == "HEALTH_STATE_UNHEALTHY"
        )
    return healthy("worker_ffmpeg") and healthy("intel_rules")


def core_pods(cluster):
    pods = json.loads(
        cluster.kubectl(
            "get", "pods", "-l", "app.kubernetes.io/name=suyori-core", "-o", "json"
        )
    )["items"]
    return {
        p["metadata"]["name"]
        for p in pods
        if not p["metadata"].get("deletionTimestamp")
        and p.get("status", {}).get("containerStatuses", [{}])[0].get("ready")
    }


def replace(cluster, wait, images):
    previous = core_pods(cluster)
    assert len(previous) == 2
    victim = min(previous)
    # Health is replica-local. Boot a replacement with the optional worker
    # unavailable, and query that same pod directly before and after recovery.
    worker = "suyori-worker-ffmpeg"
    cluster.patch("deployment", worker, {"spec": {"replicas": 0}})
    try:
        wait(
            "worker shutdown",
            lambda: (
                not json.loads(
                    cluster.kubectl(
                        "get",
                        "pods",
                        "-l",
                        f"app.kubernetes.io/name={worker}",
                        "-o",
                        "json",
                    )
                )["items"]
            ),
        )
        cluster.kubectl("delete", "pod", victim, "--wait=false")

        def replaced():
            current = core_pods(cluster)
            if (
                victim not in current
                and len(current) == 2
                and len(previous & current) == 1
            ):
                return next(iter(current - previous))
            return None

        fresh = wait("HA Core pod replacement", replaced, timeout=180)
        wait(
            "worker unhealthy with runner available",
            lambda: discovered(cluster, fresh, offline=True),
        )
        check_core(cluster, "suyori-core")
    finally:
        cluster.patch("deployment", worker, {"spec": {"replicas": 1}})
    wait("worker rollout", lambda: ready(cluster, images))
    wait(
        "restored plugin health after pod replacement",
        lambda: discovered(cluster, fresh),
    )
    services(cluster)
    print("Verified deferred delivery persisted across a new Core pod", flush=True)


def alternative(cluster, wait, images):
    # The static and controller-managed Core pods share selectors. Exercise
    # the alternative only after removing the isolated static Deployment.
    cluster.kubectl("delete", "deployment", "suyori-core", "--wait=false")
    wait("static Core termination", lambda: not core_pods(cluster))
    cluster.apply(HA / "operator-example.yaml")

    def reconciled():
        instance = cluster.resource("suyoriinstance", "suyori-ha")
        status = instance.get("status", {})
        if (
            status.get("phase") != "Ready"
            or status.get("ready_replicas") != 2
            or status.get("observed_generation") != instance["metadata"]["generation"]
        ):
            return False
        deployment = cluster.resource("deployment", "suyori-suyori-ha-core")
        assert (
            deployment["spec"]["template"]["spec"]["containers"][0]["image"]
            == images["core"]
        )
        config = cluster.resource("configmap", "suyori-suyori-ha-config")
        plugins = yaml.safe_load(config["data"]["config.yaml"])["plugins"]
        return {p["id"] for p in plugins} == {"worker_ffmpeg", "identity_oidc"}

    wait("operator example and both plugin registrations", reconciled, timeout=180)
    check_core(cluster, "suyori-suyori-ha")
    cluster.kubectl("delete", "suyoriinstance", "suyori-ha", "--wait=false")
    wait(
        "managed Core finalization",
        lambda: all(
            cluster.resource(kind, name) is None
            for kind, name in (
                ("suyoriinstance", "suyori-ha"),
                ("deployment", "suyori-suyori-ha-core"),
                ("configmap", "suyori-suyori-ha-config"),
            )
        ),
    )
    check_core(cluster, "smoke-suyori")
