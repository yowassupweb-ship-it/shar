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


def test_ring_join_pushes_to_all_callee_devices_and_polls(users, anna, boris, monkeypatch):
    """Создание звонковой комнаты шлёт web-push на все устройства абонента один раз,
    а /api/calls/incoming отдаёт звонок как fallback и снимается после ответа/отклонения."""
    import uuid

    import app.modules.calls.signaling as signaling

    chat_id = anna.post("/api/chats", json={"participantIds": [users.ids["boris"]], "isGroup": False}).json()["id"]
    call_id = f"call-{uuid.uuid4().hex[:10]}"

    pushes = []

    def fake_notify(recipients, **kwargs):
        pushes.append((list(recipients), kwargs))
        return {"sent": 1, "failed": 0}

    class SyncPool:
        def submit(self, fn, *args, **kwargs):
            fn(*args, **kwargs)

    monkeypatch.setattr(signaling.push_service, "notify", fake_notify)
    monkeypatch.setattr(signaling, "_push_pool", SyncPool())

    r = anna.post("/api/calls/signal", json={
        "type": "join", "callId": call_id, "chatId": chat_id,
        "toUserIds": [users.ids["boris"]], "callType": "voice", "mode": "ring",
    })
    assert r.status_code == 200, r.text
    assert len(pushes) == 1
    targets, kw = pushes[0]
    assert targets == [users.ids["boris"]]
    assert kw.get("kind") == "call" and kw.get("callId") == call_id and kw.get("chatId") == chat_id
    assert kw.get("tag") == f"call-{call_id}"

    ring = boris.get("/api/calls/incoming").json()
    assert ring["ringing"] is True
    assert ring["callId"] == call_id
    assert ring["fromUserId"] == users.ids["anna"]
    assert ring["chatId"] == chat_id

    # Принятие звонка добавляет абонента в комнату — повторного push-звона нет,
    # а опрос перестаёт считать его входящим.
    rb = boris.post("/api/calls/signal", json={
        "type": "join", "callId": call_id, "chatId": chat_id,
        "toUserIds": [users.ids["anna"]], "callType": "voice", "mode": "ring",
    })
    assert rb.status_code == 200, rb.text
    assert len(pushes) == 1
    assert boris.get("/api/calls/incoming").json()["ringing"] is False

    # Закрываем первую комнату, чтобы следующий звонок создал новую сессию.
    for client in (boris, anna):
        client.post("/api/calls/signal", json={
            "type": "leave", "callId": call_id, "chatId": chat_id, "toUserIds": [], "callType": "voice",
        })

    # Отклонение (leave от абонента, ещё не вошедшего в комнату) снимает его с ringTargets.
    call2 = f"call-{uuid.uuid4().hex[:10]}"
    assert anna.post("/api/calls/signal", json={
        "type": "join", "callId": call2, "chatId": chat_id,
        "toUserIds": [users.ids["boris"]], "callType": "voice", "mode": "ring",
    }).status_code == 200
    assert boris.get("/api/calls/incoming").json()["ringing"] is True
    assert boris.post("/api/calls/signal", json={
        "type": "leave", "callId": call2, "chatId": chat_id, "toUserIds": [], "callType": "voice",
    }).status_code == 200
    assert boris.get("/api/calls/incoming").json()["ringing"] is False

    # Убираем сессию за собой.
    anna.post("/api/calls/signal", json={
        "type": "leave", "callId": call2, "chatId": chat_id, "toUserIds": [], "callType": "voice",
    })
