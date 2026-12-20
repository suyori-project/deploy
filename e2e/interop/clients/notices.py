"""Verify denied DNS answers and durable, signed delivery across a full Core outage."""

from playback import playback
from shared import actor, fetch, plugin, status, wait_for


def events(state, topic, plugin_id=None):
    return [
        e
        for e in state["webhook"]["events"]
        if e["type"] == topic and (plugin_id is None or e["plugin"] == plugin_id)
    ]


def check(phase):
    if phase == "denied":
        before = status()["webhook"]
        error = plugin(
            "denied",
            "NotificationsPluginService/SendNotification",
            {
                "eventId": "policy-check",
                "eventType": "sync.conflict",
                "title": "Address policy",
                "body": "Blocked before connecting.",
            },
            code=403,
        )
        assert error["code"] == "permission_denied"
        assert status()["webhook"]["connections"] == before["connections"]
        print("Denied the untrusted private answer before a receiver connection")
    elif phase == "pending":
        result = wait_for(
            lambda s: any(e["attempts"] >= 3 for e in events(s, "sync.conflict")),
            "signed 429 then 503 responses",
        )
        assert not result["webhook"]["invalid"]
        assert all(not e["accepted"] for e in events(result, "sync.conflict"))
        print(
            "Verified signed conflict, Retry-After and failed delivery before restart"
        )
    elif phase == "delivered":
        status("recover-receiver")
        result = wait_for(
            lambda s: any(
                e["attempts"] >= 4 and e["accepted"] == 1
                for e in events(s, "sync.conflict")
            ),
            "same conflict ID after restart",
            70,
        )
        assert len(events(result, "sync.conflict")) == 1
        assert not result["webhook"]["invalid"]
        print(
            "Verified one signed notification for three disputed fields after two-replica restart"
        )
    elif phase == "alerts":
        result = wait_for(
            lambda s: any(e["accepted"] for e in events(s, "playback.failed")),
            "failed playback notification",
        )
        assert not events(result, "plugin.health_degraded", "source_nntp")
        with playback(*actor("alice")) as (_, url):
            headers = {"Range": "bytes=-1024"}
            status("stop-news")
            try:
                fetch(url, 502, headers=headers)
                wait_for(
                    lambda s: any(
                        e["accepted"]
                        for e in events(s, "plugin.health_degraded", "source_nntp")
                    ),
                    "NNTP degradation",
                )
                assert plugin("source_nntp")["state"] != "HEALTH_STATE_HEALTHY"
            finally:
                status("start-news")
            assert plugin("source_nntp")["state"] == "HEALTH_STATE_HEALTHY"
            assert len(fetch(url, 206, headers=headers).content) == 1024
        result = status()
        assert len(events(result, "plugin.health_degraded", "source_nntp")) == 1
        assert not result["webhook"]["invalid"]
        assert all(e["accepted"] == 1 for e in result["webhook"]["events"])
        print("Verified playback failure, one alert per outage and provider recovery")
    else:
        raise ValueError
