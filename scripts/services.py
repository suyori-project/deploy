"""Check Service selectors, named ports and proxy DNS in rendered manifests."""

from typing import Any

PROXIES = {
    "client-web": {
        "SUYORI_CORE_UPSTREAM": "suyori-core-public",
        "SUYORI_MEDIA_RELAY_UPSTREAM": "suyori-media-relay",
        "SUYORI_WORKER_UPSTREAM": "suyori-worker-ffmpeg",
    },
    "ops-ui": {"SUYORI_OPS_UPSTREAM": "suyori-core-ops"},
}

FORBIDDEN_CLIENT_WEB_ENV = {"SUYORI_PLUGIN_RUNNER_UPSTREAM"}
FORBIDDEN_WORKER_ENV = {"SUYORI_WORKER_ALLOWED_ORIGINS"}


def check_services(resources: list[dict[str, Any]]) -> list[str]:
    failures = []
    services = [doc for doc in resources if doc["kind"] == "Service"]
    pods = [
        (doc["metadata"].get("namespace", "default"), doc["spec"]["template"])
        for doc in resources
        if doc["kind"] == "Deployment"
    ]
    targets: dict[tuple[str, str], set[str]] = {}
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
                route_name = route.get("name")
                is_ops = route_name == "ops"
                is_relay_control = route_name == "relay-control"
                if is_ops != (backing == 9090) or is_ops != name.endswith("-ops"):
                    failures.append(
                        f"{name}: Core public, ops, and relay-control ports must remain separate"
                    )
                if is_relay_control != (
                    backing == 9091
                ) or is_relay_control != name.endswith("-relay-control"):
                    failures.append(
                        f"{name}: Core public, ops, and relay-control ports must remain separate"
                    )
                if is_ops and service["spec"].get("type", "ClusterIP") != "ClusterIP":
                    failures.append(f"{name}: ops must stay internal")
                if (
                    is_relay_control
                    and service["spec"].get("type", "ClusterIP") != "ClusterIP"
                ):
                    failures.append(f"{name}: relay-control must stay internal")
            targets[namespace, name].add(
                f"{name}.{namespace}.svc.cluster.local:{route['port']}"
            )

    for namespace, pod in pods:
        for container in pod["spec"]["containers"]:
            cname = container["name"]
            upstreams = PROXIES.get(cname, {})
            env = {item["name"]: item.get("value") for item in container.get("env", [])}
            if cname == "client-web":
                for forbidden in sorted(FORBIDDEN_CLIENT_WEB_ENV & set(env)):
                    failures.append(
                        f"client-web must not configure deprecated {forbidden}"
                    )
            if cname == "worker-ffmpeg":
                for forbidden in sorted(FORBIDDEN_WORKER_ENV & set(env)):
                    failures.append(
                        f"worker-ffmpeg must not configure deprecated {forbidden}"
                    )
                relay_targets = targets.get((namespace, "suyori-media-relay"), set())
                expected_origins = {f"http://{host}" for host in relay_targets}
                if relay_targets and env.get("SUYORI_MEDIA_RELAY_ORIGIN") not in expected_origins:
                    failures.append(
                        "worker-ffmpeg SUYORI_MEDIA_RELAY_ORIGIN must resolve to the suyori-media-relay Service origin"
                    )
            if cname == "media-relay":
                control_endpoints = {
                    f"http://{host}"
                    for (ns, svc), hosts in targets.items()
                    if ns == namespace and svc.endswith("-relay-control")
                    for host in hosts
                } | {
                    f"http://{svc}:{host.rsplit(':', 1)[1]}"
                    for (ns, svc), hosts in targets.items()
                    if ns == namespace and svc.endswith("-relay-control")
                    for host in hosts
                }
                if (
                    control_endpoints
                    and env.get("SUYORI_MEDIA_RELAY_CONTROL_ENDPOINT")
                    not in control_endpoints
                ):
                    failures.append(
                        "media-relay SUYORI_MEDIA_RELAY_CONTROL_ENDPOINT must target Core's relay-control Service"
                    )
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


def check_worker(server: dict, namespace: str, resources: list[dict]) -> list[str]:
    """Check that a rendered transform service really participates in playback."""
    name = "suyori-worker-ffmpeg"
    services = [
        d
        for d in resources
        if d["kind"] == "Service"
        and d["metadata"]["name"] == name
        and d["metadata"].get("namespace", "default") == namespace
    ]
    if not services:
        return []
    ports = [port["port"] for service in services for port in service["spec"]["ports"]]
    plugins = [p for p in server.get("plugins", []) if p.get("id") == "worker_ffmpeg"]
    if len(ports) != 1 or len(plugins) != 1:
        return ["Expected one worker_ffmpeg registration and one Service port"]
    worker = plugins[0]
    expected = f"http://{name}.{namespace}.svc.cluster.local:{ports[0]}"
    if (
        worker.get("endpoint") != expected
        or "playback_transform" not in worker.get("categories", [])
        or not worker.get("enabled", True)
    ):
        return [
            "Core must register the active worker_ffmpeg Service for playback transforms"
        ]
    return []


def check_compose_proxies(label: str, services: dict[str, Any]) -> list[str]:
    failures = []
    cores = {name for name in services if name == "core" or name.startswith("core-")}
    relays = {
        name
        for name in services
        if name == "media-relay" or name.startswith("media-relay-")
    }
    if not relays:
        failures.append(f"{label}: compose stack must declare media-relay")
    for name in cores:
        for binding in services[name].get("ports", []):
            if isinstance(binding, dict):
                target, host = str(binding.get("target")), binding.get("host_ip")
            else:
                raw = str(binding).split("/")[0]
                target, host = raw.split(":")[-1], raw.split(":")[0]
            if target == "9090" and host != "127.0.0.1":
                failures.append(f"{label}: Core ops port must stay on loopback")
            if target == "9091" and host != "127.0.0.1":
                failures.append(
                    f"{label}: Core relay-control port must not be publicly exposed"
                )
    relay_upstreams = {f"{r}:8082" for r in relays} | {"media-relay:8082"}
    core_control = {f"http://{c}:9091" for c in cores} | {"http://core:9091"}
    for name in sorted(relays):
        env = services[name].get("environment", {})
        if env.get("SUYORI_MEDIA_RELAY_CONTROL_ENDPOINT") not in core_control:
            failures.append(
                f"{label}: {name} has invalid SUYORI_MEDIA_RELAY_CONTROL_ENDPOINT"
            )
        if not str(env.get("SUYORI_MEDIA_RELAY_TICKET_SIGNING_KEY_FILE", "")).startswith(
            "file:///"
        ):
            failures.append(
                f"{label}: {name} must set SUYORI_MEDIA_RELAY_TICKET_SIGNING_KEY_FILE to a file:// URI"
            )
    if "worker-ffmpeg" in services:
        wenv = services["worker-ffmpeg"].get("environment", {})
        if "SUYORI_WORKER_ALLOWED_ORIGINS" in wenv:
            failures.append(
                f"{label}: worker-ffmpeg must not set deprecated SUYORI_WORKER_ALLOWED_ORIGINS"
            )
        if wenv.get("SUYORI_MEDIA_RELAY_ORIGIN") not in {
            f"http://{u}" for u in relay_upstreams
        }:
            failures.append(
                f"{label}: worker-ffmpeg must set SUYORI_MEDIA_RELAY_ORIGIN to the internal media-relay origin"
            )
    for name in ("client-web", "client-peer", "ops-ui"):
        if name == "client-peer" and name not in services:
            continue
        env = services.get(name, {}).get("environment", {})
        if name == "ops-ui":
            expected = {"SUYORI_OPS_UPSTREAM": {f"{c}:9090" for c in cores}}
        else:
            if "SUYORI_PLUGIN_RUNNER_UPSTREAM" in env:
                failures.append(
                    f"{label}: {name} must not configure deprecated SUYORI_PLUGIN_RUNNER_UPSTREAM"
                )
            expected = {
                "SUYORI_MEDIA_RELAY_UPSTREAM": relay_upstreams,
                "SUYORI_CORE_UPSTREAM": {f"{c}:8080" for c in cores},
            }
            if "worker-ffmpeg" in services:
                expected["SUYORI_WORKER_UPSTREAM"] = {"worker-ffmpeg:8081"}
        for setting, allowed in expected.items():
            if env.get(setting) not in allowed:
                failures.append(f"{label}: {name} has invalid {setting}")
    return failures
