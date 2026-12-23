"""Check published images, service wiring and durable state through the live API."""

import ipaddress
import json
import re
import subprocess
from contextlib import contextmanager
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
HA = ROOT / "kubernetes/overlays/ha-full"
STATIC = {
    "suyori-operator": ("operator", 2),
    "suyori-core": ("core", 2),
    "suyori-media-relay": ("media-relay", 2),
    "smoke-suyori-core": ("core", 2),
    "smoke-suyori-media-relay": ("media-relay", 2),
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
    "suyori-media-relay": 8082,
    "smoke-suyori-media-relay": 8082,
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
        path = "readyz" if "media-relay" in service else "healthz"
        request(cluster, service, port, path)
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


def discovered(cluster, ip=None, *, offline=False, helm=False):
    server = "127.0.0.1:8090"
    if ip is not None:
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
    rows = json.loads(output)["plugins"]
    plugins = {p["manifest"]["id"]: p for p in rows}
    assert len(plugins) == len(rows), "Duplicate plugin status"

    def healthy(name):
        return (
            name in plugins
            and plugins[name]["manifest"].get("version") not in (None, "", "unknown")
            and plugins[name].get("health") == "HEALTH_STATE_HEALTHY"
        )

    # The Helm release uses the same runner but has no worker registration.
    if helm:
        return healthy("storage_local") and "worker_ffmpeg" not in plugins
    if offline:
        return (
            healthy("intel_rules")
            and plugins.get("worker_ffmpeg", {}).get("health")
            == "HEALTH_STATE_UNHEALTHY"
        )
    return healthy("worker_ffmpeg") and healthy("intel_rules")


def core_pods(cluster, *, helm=False):
    selector = (
        "app.kubernetes.io/instance=smoke,app.kubernetes.io/component=core"
        if helm
        else "app.kubernetes.io/name=suyori-core"
    )
    pods = json.loads(cluster.kubectl("get", "pods", "-l", selector, "-o", "json"))[
        "items"
    ]
    ready_pods = {}
    for pod in pods:
        meta = pod["metadata"]
        status = pod.get("status", {})
        for container in status.get("containerStatuses", []):
            if container["ready"] and not meta.get("deletionTimestamp"):
                # A container restart can mask stale health without changing the pod.
                ready_pods[meta["name"]] = (
                    meta["uid"],
                    container["containerID"],
                    status["podIP"],
                )
    return ready_pods


def replica_health(cluster, overlay, helm, *, offline):
    assert len(overlay) == len(helm) == 2
    assert len({ip for _, _, ip in (*overlay.values(), *helm.values())}) == 4
    # Query every process directly. Repeated calls through a Service could all
    # land on a single healthy replica.
    outcomes = [
        discovered(cluster, ip, offline=offline, helm=is_helm)
        for pods, is_helm in ((overlay, False), (helm, True))
        for _, _, ip in pods.values()
    ]
    assert core_pods(cluster) == overlay, "Unexpected HA process change"
    assert core_pods(cluster, helm=True) == helm, "Unexpected Helm process change"
    if not all(outcomes):
        return False
    request(cluster, "suyori-plugin-runner", 50051, "healthz")
    for prefix in ("suyori-core", "smoke-suyori"):
        check_core(cluster, prefix)
    return True


@contextmanager
def worker_outage(cluster, wait, images, *, initial=False):
    worker = "suyori-worker-ffmpeg"
    service = cluster.resource("service", worker)["metadata"]["uid"]
    request(cluster, worker, 8081, "healthz")
    cluster.patch("deployment", worker, {"spec": {"replicas": 0}})
    try:
        wait(
            "initial worker shutdown" if initial else "worker shutdown",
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
        assert cluster.resource("service", worker)["metadata"]["uid"] == service
        yield
    finally:
        cluster.patch("deployment", worker, {"spec": {"replicas": 1}})
    wait(
        "initial worker rollout" if initial else "worker rollout",
        lambda: ready(cluster, images),
    )
    request(cluster, worker, 8081, "healthz")


def replace(cluster, wait, images):
    previous = core_pods(cluster)
    helm = core_pods(cluster, helm=True)
    wait(
        "initial plugin health on four Core replicas",
        lambda: replica_health(cluster, previous, helm, offline=False),
    )
    # First prove that idle, already-running replicas refresh their own status.
    # A new Core process would also probe at startup and could hide a regression.
    with worker_outage(cluster, wait, images, initial=True):
        wait(
            "worker outage on both unchanged HA replicas with Helm unaffected",
            lambda: replica_health(cluster, previous, helm, offline=True),
            timeout=120,
        )
    wait(
        "worker recovery on both unchanged HA replicas with Helm unaffected",
        lambda: replica_health(cluster, previous, helm, offline=False),
        timeout=120,
    )

    victim = min(previous)
    survivor = max(previous)
    with worker_outage(cluster, wait, images):
        cluster.kubectl("delete", "pod", victim, "--wait=false")

        def replaced():
            current = core_pods(cluster)
            if victim not in current and len(current) == 2:
                assert current[survivor] == previous[survivor]
                return current
            return None

        pair = wait("HA Core pod replacement", replaced, timeout=180)
        wait(
            "worker unhealthy with runner available",
            lambda: replica_health(cluster, pair, helm, offline=True),
            timeout=120,
        )
    wait(
        "restored plugin health after pod replacement",
        lambda: replica_health(cluster, pair, helm, offline=False),
        timeout=120,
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
        relay_deploy = cluster.resource("deployment", "suyori-suyori-ha-media-relay")
        if not relay_deploy:
            return False
        assert (
            relay_deploy["spec"]["template"]["spec"]["containers"][0]["image"]
            == images["media-relay"]
        )
        if (relay_deploy.get("status", {}).get("readyReplicas") or 0) < 1:
            return False
        hpa = cluster.resource("horizontalpodautoscaler", "suyori-suyori-ha-media-relay")
        if not hpa or hpa["spec"].get("minReplicas") != 2:
            return False
        config = cluster.resource("configmap", "suyori-suyori-ha-config")
        plugins = yaml.safe_load(config["data"]["config.yaml"])["plugins"]
        catalogs = yaml.safe_load(config["data"].get("catalogs.yaml", "{}")).get(
            "catalogs", []
        )
        return {p["id"] for p in plugins} == {"worker_ffmpeg", "identity_oidc"} and {
            c["id"] for c in catalogs
        } == {"local_anime_canonical"}

    wait("operator example, media-relay, plugins and SuyoriCatalog reconciliation", reconciled, timeout=180)
    check_core(cluster, "suyori-suyori-ha")
    request(cluster, "suyori-suyori-ha-media-relay", 8082, "readyz")
    cluster.kubectl("delete", "suyoriinstance", "suyori-ha", "--wait=false")
    wait(
        "managed Core and media-relay finalization",
        lambda: all(
            cluster.resource(kind, name) is None
            for kind, name in (
                ("suyoriinstance", "suyori-ha"),
                ("deployment", "suyori-suyori-ha-core"),
                ("deployment", "suyori-suyori-ha-media-relay"),
                ("configmap", "suyori-suyori-ha-config"),
            )
        ),
    )
    check_core(cluster, "smoke-suyori")
