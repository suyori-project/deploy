"""Exercise HTTP Basic, RFC 4918 and an independent rclone WebDAV client."""

import json
import subprocess
import tempfile
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from xml.etree import ElementTree as ET

from shared import CA, DAV, actor, fetch, play


def listing(url, auth):
    response = fetch(url, 207, "PROPFIND", auth=auth, headers={"Depth": "1"})
    root = ET.fromstring(response.content)
    assert root.tag == "{DAV:}multistatus"
    rows = {}
    for resource in root.findall("{DAV:}response"):
        href = urljoin(DAV, resource.findtext("{DAV:}href"))
        assert urlsplit(href).netloc == urlsplit(DAV).netloc
        props = resource.find("{DAV:}propstat")
        assert "200" in props.findtext("{DAV:}status")
        fields = {
            child.tag.split("}")[-1]: child.text for child in props.find("{DAV:}prop")
        }
        if href.rstrip("/") == url.rstrip("/"):
            continue
        name = fields["displayname"]
        assert name not in rows
        rows[name] = (href, fields)
    return rows


def rclone(user, password):
    # rclone accepts the password on stdin. Isolate its transient config in tmpfs.
    hidden = (
        subprocess.run(
            ["rclone", "obscure", "-"],
            input=password.encode(),
            check=True,
            capture_output=True,
            timeout=5,
        )
        .stdout.decode()
        .strip()
    )
    with tempfile.TemporaryDirectory() as root:
        file = Path(root) / "rclone.conf"
        file.write_text(
            f"[dav]\ntype = webdav\nurl = {DAV}/\nvendor = other\nuser = {user}\npass = {hidden}\n"
        )
        result = subprocess.run(
            ["rclone", "--config", str(file), "--ca-cert", CA, "lsjson", "dav:Movies"],
            capture_output=True,
            check=True,
            timeout=35,
        )
        folders = json.loads(result.stdout)
        assert len(folders) == 205 and all(item["IsDir"] for item in folders)
        assert any(item["Name"].startswith("Sample Film") for item in folders)


def check(open_file):
    token, profile = actor("alice")
    other, _ = actor("bob")
    owner = (profile, token)
    challenge = fetch(DAV + "/", 401, "PROPFIND", headers={"Depth": "1"})
    assert challenge.headers["WWW-Authenticate"].startswith("Basic ")
    fetch(DAV + "/", 401, "PROPFIND", auth=(profile, "invalid"), headers={"Depth": "1"})
    fetch(DAV + "/", 403, "PROPFIND", auth=(profile, other), headers={"Depth": "1"})
    assert set(listing(DAV + "/", ("default", token))) == {"Anime", "Movies", "Shows"}
    assert not listing(DAV + "/Movies/", ("default", other))
    folders = listing(DAV + "/Movies/", owner)
    assert len(folders) == 205
    (directory,) = [
        href for name, (href, _) in folders.items() if name.startswith("Sample Film")
    ]
    (file,) = listing(directory, owner).items()
    name, (href, fields) = file
    assert name.endswith(".mp4") and fields["getcontenttype"] == "video/mp4"
    assert (
        int(parsedate_to_datetime(fields["getlastmodified"]).timestamp()) == 1738555506
    )
    size = int(fields["getcontentlength"])
    assert size > 100_000
    print(
        "Verified Basic challenge, owner-only 205-title WebDAV page, observed size, type and mtime",
        flush=True,
    )
    if open_file:
        play(
            fetch(href, 307, "GET", auth=owner, headers={"Range": "bytes=9-1008"}), size
        )
        print(
            "Verified WebDAV redirects, HTTP 206 and advancing decoded frames",
            flush=True,
        )
    else:
        rclone(profile, token)
        print("Verified rclone TLS WebDAV directory traversal", flush=True)
