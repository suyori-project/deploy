"""Check Service selectors, named ports and proxy DNS in rendered manifests."""

from typing import Any

PROXIES = {
    "client-web": {
        "SUYORI_CORE_UPSTREAM": "suyori-core-public",
        "SUYORI_PLUGIN_RUNNER_UPSTREAM": "suyori-plugin-runner",
        "SUYORI_WORKER_UPSTREAM": "suyori-worker-ffmpeg",
    },
    "ops-ui": {"SUYORI_OPS_UPSTREAM": "suyori-core-ops"},
}


def check_services(resources: list[dict[str, Any]]) -> list[str]:
    failures = []
    services = [doc for doc in resources if doc["kind"] == "Service"]
    pods = [
        (doc["metadata"].get("namespace", "default"), doc["spec"]["template"])
        for doc in resources
        if doc["kind"] == "Deployment"
    ]
    targets = {}
    for service in services:
        name = service["metadata"]["name"]
        namespace = service["metadata"].get("namespace", "default")
        selector = service["spec"]["selector"]
        selected = [
            pod
            for ns, pod in pods
            if ns == namespace and selector.items() <= pod["metadata"]["labels"].items()
        ]
        if len(selected) != 1:
            failures.append(
                f"{name} should select one Deployment, found {len(selected)}"
            )
            continue
        ports = [
            port
            for container in selected[0]["spec"]["containers"]
            for port in container.get("ports", [])
        ]
        targets[namespace, name] = set()
        for route in service["spec"]["ports"]:
            target = route.get("targetPort", route["port"])
            backing = next(
                (
                    p["containerPort"]
                    for p in ports
                    if target in (p.get("name"), p["containerPort"])
                ),
                None,
            )
            if backing is None:
                failures.append(f"{name}: missing container port {target}")
            if selector.get("app.kubernetes.io/component") == "core":
                is_ops = route.get("name") == "ops"
                if is_ops != (backing == 9090) or is_ops != name.endswith("-ops"):
                    failures.append(
                        f"{name}: Core public and ops ports must remain separate"
                    )
                if is_ops and service["spec"].get("type", "ClusterIP") != "ClusterIP":
                    failures.append(f"{name}: ops must stay internal")
            targets[namespace, name].add(
                f"{name}.{namespace}.svc.cluster.local:{route['port']}"
            )

    for namespace, pod in pods:
        for container in pod["spec"]["containers"]:
            upstreams = PROXIES.get(container["name"], {})
            env = {item["name"]: item.get("value") for item in container.get("env", [])}
            for setting, service_name in upstreams.items():
                allowed = targets.get((namespace, service_name), set())
                if setting == "SUYORI_WORKER_UPSTREAM" and not allowed:
                    # The base has no transform worker. Only the optional overlay adds one.
                    continue
                if env.get(setting) not in allowed:
                    failures.append(
                        f"{setting} must resolve to the {service_name} Service port"
                    )
    return failures


def check_compose_proxies(label: str, services: dict[str, Any]) -> list[str]:
    failures = []
    cores = {name for name in services if name == "core" or name.startswith("core-")}
    for name in cores:
        for binding in services[name].get("ports", []):
            if isinstance(binding, dict):
                target, host = str(binding.get("target")), binding.get("host_ip")
            else:
                raw = str(binding).split("/")[0]
                target, host = raw.split(":")[-1], raw.split(":")[0]
            if target == "9090" and host != "127.0.0.1":
                failures.append(f"{label}: Core ops port must stay on loopback")
    for name in ("client-web", "client-peer", "ops-ui"):
        if name == "client-peer" and name not in services:
            continue
        env = services.get(name, {}).get("environment", {})
        if name == "ops-ui":
            expected = {"SUYORI_OPS_UPSTREAM": {f"{c}:9090" for c in cores}}
        else:
            expected = {
                "SUYORI_PLUGIN_RUNNER_UPSTREAM": {"plugin-runner:50051"},
                "SUYORI_CORE_UPSTREAM": {f"{c}:8080" for c in cores},
            }
            if "worker-ffmpeg" in services:
                expected["SUYORI_WORKER_UPSTREAM"] = {"worker-ffmpeg:8081"}
        for setting, allowed in expected.items():
            if env.get(setting) not in allowed:
                failures.append(f"{label}: {name} has invalid {setting}")
    return failures
