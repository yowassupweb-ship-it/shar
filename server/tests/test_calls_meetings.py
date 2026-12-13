"""Публичная встреча по ссылке: гость без аккаунта, сигнализация и выход."""

from __future__ import annotations


def _until(ws, wanted: str, limit: int = 4):
    """Пропускает служебные hello/join, пока не придёт нужное событие."""
    seen = []
    for _ in range(limit):
        event = ws.receive_json()
        seen.append(event.get("type"))
        if event.get("type") == wanted:
            return event
    raise AssertionError(f"не дождались {wanted}, пришли {seen}")


def test_meeting_link_allows_guest_and_relays_signal(users, anna, client):
    created = anna.post("/api/calls/meetings", json={"title": "Встреча по ссылке"})
    assert created.status_code == 200, created.text
    token = created.json()["token"]
    assert created.json()["url"] == f"/call/{token}"

    # Сотрудник и гость входят в одну комнату; гостю аккаунт не нужен.
    host = anna.post(f"/api/public/calls/{token}/join", json={"name": ""})
    assert host.status_code == 200, host.text
    guest = client.post(f"/api/public/calls/{token}/join", json={"name": "Гость"})
    assert guest.status_code == 200, guest.text
    host_participant = host.json()["participant"]
    guest_participant = guest.json()["participant"]
    assert host_participant["guest"] is False
    assert guest_participant["guest"] is True
    assert guest_participant["name"] == "Гость"

    info = client.get(f"/api/public/calls/{token}")
    assert info.status_code == 200
    assert info.json()["participantCount"] == 2

    guest_path = guest.json()["ws"]
    host_path = host.json()["ws"]
    with anna.websocket_connect(host_path) as host_ws, client.websocket_connect(guest_path) as guest_ws:
        assert _until(host_ws, "meeting_hello")["type"] == "meeting_hello"
        assert _until(guest_ws, "meeting_hello")["type"] == "meeting_hello"

        sent = client.post(
            f"/api/public/calls/{token}/signal",
            headers={
                "x-meeting-participant": guest_participant["id"],
                "x-meeting-key": guest_participant["secret"],
            },
            json={"to": host_participant["id"], "type": "offer", "payload": {"sdp": {"type": "offer", "sdp": "v=0"}}},
        )
        assert sent.status_code == 200, sent.text
        relayed = _until(host_ws, "meeting_signal")
        assert relayed["from"] == guest_participant["id"]
        assert relayed["signalType"] == "offer"

        left = client.post(
            f"/api/public/calls/{token}/leave",
            headers={
                "x-meeting-participant": guest_participant["id"],
                "x-meeting-key": guest_participant["secret"],
            },
        )
        assert left.status_code == 200
        assert _until(host_ws, "meeting_leave")["participantId"] == guest_participant["id"]


def test_meeting_rejects_empty_guest_name_and_bad_secret(users, anna, client):
    token = anna.post("/api/calls/meetings", json={}).json()["token"]
    empty = client.post(f"/api/public/calls/{token}/join", json={"name": "  "})
    assert empty.status_code == 400
    joined = client.post(f"/api/public/calls/{token}/join", json={"name": "Гость"}).json()
    bad = client.post(
        f"/api/public/calls/{token}/signal",
        headers={"x-meeting-participant": joined["participant"]["id"], "x-meeting-key": "wrong"},
        json={"to": "p_nobody", "type": "offer", "payload": {}},
    )
    assert bad.status_code == 403
