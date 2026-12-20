"""Exercise the maintained Jellyfin Python client against the bridge."""

from urllib.parse import urljoin, urlsplit
from uuid import UUID

from jellyfin_apiclient_python import JellyfinClient
from shared import CA, JELLY, actor, fetch, play


def check(open_file):
    token, profile = actor("alice")
    other, _ = actor("bob")
    fetch(JELLY + "/Items", 401)
    fetch(
        JELLY + "/Users/AuthenticateByName",
        401,
        "POST",
        json={"Username": profile, "Pw": other},
    )
    client = JellyfinClient()
    client.config.app("Bridge probe", "1.0", "test", "device")
    client.config.data["auth.ssl"] = True
    client.config.data["auth.tls_server_ca"] = CA
    client.auth.connect_to_address(JELLY)
    auth = client.auth.login(JELLY, profile if open_file else "default", token)
    assert auth and auth["AccessToken"] != token and token not in str(auth)
    assert UUID(auth["User"]["Id"]) == UUID(profile) and UUID(auth["ServerId"]).int
    headers = {"X-Emby-Token": auth["AccessToken"]}
    peer = fetch("https://e2e-fixtures:4447/Users/Me", headers=headers).json()
    assert UUID(peer["Id"]) == UUID(profile)
    api = client.jellyfin
    views = {view["Name"]: view["Id"] for view in api.get_views()["Items"]}
    assert set(views) == {"Anime", "Movies", "Shows"}
    movies = api.get_user_items(parent_id=views["Movies"], start_index=200, limit=5)
    assert movies["TotalRecordCount"] == 205 and len(movies["Items"]) == 5
    shows = api.get_user_items(parent_id=views["Shows"])["Items"]
    (series,) = [s for s in shows if s["Name"] == "Season Story"]
    assert series["Type"] == "Series"
    seasons = api.get_seasons(series["Id"])["Items"]
    assert [s["IndexNumber"] for s in seasons] == [1, 2]
    ids = []
    for season in seasons:
        (episode,) = api.get_episodes(series["Id"], season_id=season["Id"])["Items"]
        assert episode["SeriesId"] == series["Id"] and episode["IndexNumber"] == 1
        assert episode["ParentIndexNumber"] == season["IndexNumber"]
        ids.append(episode["Id"])
    assert len(set(ids)) == 2
    item = ids[1]
    detail = api.get_item(item)
    assert detail["Type"] == "Episode"
    inventory = api.get_play_info(item, is_playback=False)
    edition = inventory["MediaSources"][0]
    option = edition["Id"]
    assert UUID(option).int and option == detail["MediaSources"][0]["Id"]
    print(
        "Verified Jellyfin UUID login across replicas, isolation, 205 movies, distinct seasons and inventory",
        flush=True,
    )
    if not open_file:
        return
    info = api.get_play_info(item, media_source_id=option)
    (source,) = info["MediaSources"]
    assert source["SupportsDirectPlay"] and not source["SupportsTranscoding"]
    assert not source["RequiredHttpHeaders"] and token not in str(info)
    assert int(source["Size"]) == int(edition["Size"])
    event = {
        "ItemId": item,
        "MediaSourceId": source["Id"],
        "PlaySessionId": info["PlaySessionId"],
        "PositionTicks": 0,
        "RunTimeTicks": 160_000_000,
    }
    api.session_playing(event)
    target = urljoin(JELLY, source["DirectStreamUrl"])
    assert (
        urlsplit(target).netloc == urlsplit(JELLY).netloc
        and urlsplit(target).scheme == "https"
    )
    stream = fetch(target, 307, headers=headers)
    play(stream, int(source["Size"]))
    event.update(PositionTicks=40_000_000, IsPaused=True)
    api.session_progress(event)
    event.update(PositionTicks=50_000_000, IsPaused=False)
    api.session_stop(event)
    print(
        "Verified Jellyfin stream, signed range, decoded frames, progress and stop",
        flush=True,
    )
