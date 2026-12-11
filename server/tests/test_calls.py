"""ICE-конфиг для P2P-звонков: короткоживущие TURN-креды и честный STUN-only."""

from __future__ import annotations

import base64
import hashlib
import hmac
from types import SimpleNamespace

import pytest


def settings(**over):
    base = {
        "stun_urls": ("stun:1.2.3.4:3478",),
        "turn_urls": ("turn:1.2.3.4:3478?transport=udp", "turn:1.2.3.4:3478?transport=tcp"),
        "turn_secret": "s3cret",
        "turn_user": "",
        "turn_password": "",
        "turn_ttl": 600,
    }
    base.update(over)
    return SimpleNamespace(**base)


def expected_credential(secret: str, username: str) -> str:
    digest = hmac.new(secret.encode(), username.encode(), hashlib.sha1).digest()
    return base64.b64encode(digest).decode()


def test_ice_requires_session(client):
    assert client.get("/api/calls/ice").status_code == 401


def test_ice_ephemeral_turn_credentials(users, anna, monkeypatch):
    import app.modules.calls.ice as ice

    monkeypatch.setattr(ice, "settings", settings())
    r = anna.get("/api/calls/ice")
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"].startswith("no-store")
    body = r.json()
    assert body["turn"] is True and body["ephemeral"] is True and body["ttl"] == 600
    assert body["iceServers"][0] == {"urls": ["stun:1.2.3.4:3478"]}
    turn = body["iceServers"][1]
    assert turn["urls"] == ["turn:1.2.3.4:3478?transport=udp", "turn:1.2.3.4:3478?transport=tcp"]
    expiry, user_id = turn["username"].split(":", 1)
    assert user_id == users.ids["anna"]
    assert int(expiry) > 10**9  # unix-время в секундах, а не миллисекунды
    assert turn["credential"] == expected_credential("s3cret", turn["username"])


def test_ice_static_fallback_does_not_leak_ephemeral(users, anna, monkeypatch):
    import app.modules.calls.ice as ice

    monkeypatch.setattr(ice, "settings", settings(turn_secret="", turn_user="shar", turn_password="pw"))
    body = anna.get("/api/calls/ice").json()
    assert body["turn"] is True and body["ephemeral"] is False
    assert body["iceServers"][1]["username"] == "shar"
    assert body["iceServers"][1]["credential"] == "pw"


def test_ice_without_turn_is_stun_only(users, anna, monkeypatch):
    import app.modules.calls.ice as ice

    monkeypatch.setattr(ice, "settings", settings(turn_urls=(), turn_secret="", turn_user="", turn_password=""))
    body = anna.get("/api/calls/ice").json()
    assert body["turn"] is False and body["ephemeral"] is False and body["ttl"] == 0
    assert body["iceServers"] == [{"urls": ["stun:1.2.3.4:3478"]}]


def test_turn_credential_expiry_and_user():
    import app.modules.calls.ice as ice

    creds = ice.turn_credential("s3cret", "user_42", 120, now=1_000_000)
    assert creds["username"] == "1000120:user_42"
    assert creds["credential"] == expected_credential("s3cret", "1000120:user_42")
    assert creds["credential"] != expected_credential("other", creds["username"])


def test_personal_ring_does_not_spam_room_event():
    """1:1-звонок оставляет в чате только итог, без «присоединился/покинул»."""
    from app.modules.calls.rooms import should_log_room_event

    assert should_log_room_event("ring", False) is False
    assert should_log_room_event("ring", True) is True
    assert should_log_room_event("room", False) is True
    assert should_log_room_event("room", True) is True
