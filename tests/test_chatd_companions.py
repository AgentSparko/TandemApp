"""Authenticated Omni GLBs, including checkouts where the models have yet to be generated."""

from contextlib import closing
from importlib import resources
from unittest.mock import patch

from chatd_util import Chat
from proxy import authz


def _check_download(chat, filename, data):
    path = "/omni/companions/" + filename
    status, body, headers = chat.call("GET", path)
    assert status == 200 and body == data
    assert headers["Content-Type"] == "model/gltf-binary"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["Cache-Control"] == "no-cache"
    assert headers["Accept-Ranges"] == "bytes"
    assert int(headers["Content-Length"]) == len(data)
    tag = headers["ETag"]
    assert tag and headers["Last-Modified"]

    status, body, headers = chat.call("GET", path, headers={"If-None-Match": tag})
    assert status == 304 and body is None and headers["ETag"] == tag
    assert headers["Cache-Control"] == "no-cache"
    status, body, headers = chat.call("GET", path, headers={"Range": "bytes=0-3", "If-Range": tag})
    assert status == 206 and body == b"glTF"
    assert headers["Content-Range"] == f"bytes 0-3/{len(data)}"
    assert headers["Content-Type"] == "model/gltf-binary"
    assert headers["X-Content-Type-Options"] == "nosniff"
    status, _, headers = chat.call("GET", path, headers={"Range": f"bytes={len(data)}-"})
    assert status == 416 and headers["Content-Range"] == f"bytes */{len(data)}"


def test_companion_downloads(tmp_path):
    assets = resources.files("chatd").joinpath("companions")
    (tmp_path / "companions").mkdir()
    with closing(Chat()) as chat:
        for filename in ("shiba.glb", "fox.glb", "kitten.glb", "owl.glb"):
            asset = assets.joinpath(filename)
            if asset.is_file():
                data = asset.read_bytes()
                assert data[:4] == b"glTF" and len(data) < 600_000, filename
                _check_download(chat, filename, data)
            else:
                data = b"glTF" + filename.encode()
                (tmp_path / "companions" / filename).write_bytes(data)
                with patch.object(resources, "files", return_value=tmp_path) as files:
                    _check_download(chat, filename, data)
                    files.assert_called_with("chatd")


def test_companion_authorization_and_missing_assets(tmp_path):
    path = "/omni/companions/shiba.glb"
    assert authz.permission_for("GET", "/v1/chat-app" + path) == "read"
    assert authz.section_for("/v1/chat-app" + path) == "omni"
    with closing(Chat()) as chat, patch.object(resources, "files", return_value=tmp_path) as files:
        for key in (None, "wrong"):
            status, body, _ = chat.call("GET", path, key=key)
            assert status == 403 and body["error"]["type"] == "forbidden"
        for name in ("wolf.glb", "off.glb", "manifest.json", "../owl.glb", "%2e%2e%2fowl.glb"):
            status, body, _ = chat.call("GET", "/omni/companions/" + name)
            assert status == 404 and body["error"]["type"] == "not_found"
        files.assert_not_called()
        status, body, headers = chat.call("GET", path)
        assert status == 404 and body["error"]["type"] == "not_found"
        assert headers["Content-Type"] == "application/json"
        files.assert_called_once_with("chatd")


if __name__ == "__main__":
    from scriptmode import run
    run(globals())
