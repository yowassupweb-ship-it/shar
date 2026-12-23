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


def test_meeting_chat_relays_to_participants_and_keeps_history(users, anna, client):
    created = anna.post("/api/calls/meetings", json={"title": "Планёрка"})
    token = created.json()["token"]
    host = anna.post(f"/api/public/calls/{token}/join", json={"name": ""}).json()
    guest = client.post(f"/api/public/calls/{token}/join", json={"name": "Гость"}).json()
    host_part, guest_part = host["participant"], guest["participant"]
    assert host["messages"] == [] and guest["messages"] == []

    with anna.websocket_connect(host["ws"]) as host_ws, client.websocket_connect(guest["ws"]) as guest_ws:
        assert _until(host_ws, "meeting_hello")["messages"] == []
        assert _until(guest_ws, "meeting_hello")["messages"] == []

        sent = client.post(
            f"/api/public/calls/{token}/messages",
            headers={"x-meeting-participant": guest_part["id"], "x-meeting-key": guest_part["secret"]},
            json={"text": "  Добрый день, все слышно?  "},
        )
        assert sent.status_code == 200, sent.text
        msg = sent.json()["message"]
        assert msg["text"] == "Добрый день, все слышно?" and msg["name"] == "Гость" and msg["participantId"] == guest_part["id"]
        relayed = _until(host_ws, "meeting_message")["message"]
        assert relayed["id"] == msg["id"] and relayed["text"] == "Добрый день, все слышно?"

        reply = anna.post(
            f"/api/public/calls/{token}/messages",
            headers={"x-meeting-participant": host_part["id"], "x-meeting-key": host_part["secret"]},
            json={"text": "Да, слышно"},
        )
        assert reply.status_code == 200, reply.text
        assert _until(guest_ws, "meeting_message")["message"]["text"] == "Да, слышно"

    # История отдаётся тому, кто заходит в ту же встречу позже.
    late = client.post(f"/api/public/calls/{token}/join", json={"name": "Опоздавший"}).json()
    assert [m["text"] for m in late["messages"]] == ["Добрый день, все слышно?", "Да, слышно"]
    bad = client.post(
        f"/api/public/calls/{token}/messages",
        headers={"x-meeting-participant": guest_part["id"], "x-meeting-key": "wrong"},
        json={"text": "нельзя"},
    )
    assert bad.status_code == 403
    empty = anna.post(
        f"/api/public/calls/{token}/messages",
        headers={"x-meeting-participant": host_part["id"], "x-meeting-key": host_part["secret"]},
        json={"text": "   "},
    )
    assert empty.status_code == 400


def test_meeting_cursor_relays_to_participants_and_clamps_position(users, anna, client):
    token = anna.post("/api/calls/meetings", json={"title": "Показ экрана"}).json()["token"]
    host = anna.post(f"/api/public/calls/{token}/join", json={"name": ""}).json()
    guest = client.post(f"/api/public/calls/{token}/join", json={"name": "Гость"}).json()
    host_part, guest_part = host["participant"], guest["participant"]
    guest_headers = {"x-meeting-participant": guest_part["id"], "x-meeting-key": guest_part["secret"]}

    with anna.websocket_connect(host["ws"]) as host_ws, client.websocket_connect(guest["ws"]) as guest_ws:
        assert _until(host_ws, "meeting_hello")["type"] == "meeting_hello"
        assert _until(guest_ws, "meeting_hello")["type"] == "meeting_hello"

        # Зритель водит курсором по экрану ведущего: координаты в кадре 0..1, за краем — зажимаются.
        sent = client.post(
            f"/api/public/calls/{token}/signal",
            headers=guest_headers,
            json={"to": "*", "type": "cursor", "payload": {"x": 0.25, "y": 1.4, "screenId": host_part["id"]}},
        )
        assert sent.status_code == 200, sent.text
        event = _until(host_ws, "meeting_cursor")
        assert event["participantId"] == guest_part["id"] and event["screenId"] == host_part["id"]
        assert event["x"] == 0.25 and event["y"] == 1.0

        bad = client.post(
            f"/api/public/calls/{token}/signal",
            headers=guest_headers,
            json={"to": "*", "type": "cursor", "payload": {"x": "abc", "y": 0.5, "screenId": host_part["id"]}},
        )
        assert bad.status_code == 400
        missing = client.post(
            f"/api/public/calls/{token}/signal",
            headers=guest_headers,
            json={"to": "*", "type": "cursor", "payload": {"x": 0.1, "y": 0.5, "screenId": "p_nobody"}},
        )
        assert missing.status_code == 404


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


def test_meeting_from_chat_sends_invite_and_guest_can_join(users, anna, boris, client):
    chat = anna.post("/api/chats", json={"participantIds": [users.ids["boris"]], "isGroup": False})
    assert chat.status_code == 200, chat.text
    chat_id = chat.json()["id"]

    created = anna.post("/api/calls/meetings", json={
        "title": "Планёрка", "chatId": chat_id, "origin": "https://shar.example",
    })
    assert created.status_code == 200, created.text
    body = created.json()
    token = body["token"]
    link = f"https://shar.example/call/{token}"
    assert body["invite"]["chatId"] == chat_id
    assert body["invite"]["messageId"]

    messages = boris.get(f"/api/chats/{chat_id}/messages").json()["messages"]
    invite = next(m for m in messages if (m.get("metadata") or {}).get("meeting"))
    assert invite["content"].startswith("Групповой звонок «Планёрка»")
    assert link in invite["content"]
    meta = invite["metadata"]["meeting"]
    assert meta["token"] == token
    assert meta["url"] == f"/call/{token}"
    assert meta["link"] == link
    assert meta["title"] == "Планёрка"

    # Ссылка из чата открывается снаружи: гость без аккаунта входит в ту же комнату.
    guest = client.post(f"/api/public/calls/{token}/join", json={"name": "Гость"})
    assert guest.status_code == 200, guest.text
    assert guest.json()["participant"]["guest"] is True


def test_meeting_invite_not_sent_to_notifications_chat(users, anna):
    notif = anna.get(f"/api/chats/notifications/{users.ids['anna']}")
    assert notif.status_code == 200, notif.text
    notif_id = notif.json()["id"]
    assert notif_id.startswith("notifications-")

    # Создание встречи с «Уведомлениями» не падает и не кладёт туда приглашение.
    created = anna.post("/api/calls/meetings", json={"title": "Планёрка", "chatId": notif_id})
    assert created.status_code == 200, created.text
    body = created.json()
    assert not body.get("invite")
    messages = anna.get(f"/api/chats/{notif_id}/messages").json()["messages"]
    assert not any((m.get("metadata") or {}).get("meeting") for m in messages)

    # Явное приглашение в служебный чат отклоняется с понятной ошибкой.
    token = body["token"]
    anna.post(f"/api/public/calls/{token}/join", json={"name": ""})
    bad = anna.post(f"/api/calls/meetings/{token}/invite", json={"chatId": notif_id, "origin": "https://shar.example"})
    assert bad.status_code == 400 and "приглашение" in bad.json()["detail"]


def test_meeting_invite_requires_meeting_participant_and_chat_membership(users, anna, boris, clara, client):
    token = anna.post("/api/calls/meetings", json={"title": "Звонок"}).json()["token"]
    assert client.post(f"/api/calls/meetings/{token}/invite", json={"chatId": "any"}).status_code == 401

    chat_id = anna.post("/api/chats", json={
        "participantIds": [users.ids["boris"]], "isGroup": True, "title": "Отдел",
    }).json()["id"]
    foreign = boris.post("/api/chats", json={"participantIds": [users.ids["clara"]], "isGroup": False}).json()["id"]

    # Не участник встречи (даже если состоит в чате) приглашать не может.
    assert boris.post(f"/api/calls/meetings/{token}/invite", json={"chatId": chat_id}).status_code == 403
    # Создатель может приглашать только в свои чаты.
    assert anna.post(f"/api/calls/meetings/{token}/invite", json={"chatId": foreign}).status_code == 403

    sent = anna.post(f"/api/calls/meetings/{token}/invite", json={"chatId": chat_id, "origin": "https://shar.example"})
    assert sent.status_code == 200, sent.text
    assert sent.json()["ok"] is True
    messages = boris.get(f"/api/chats/{chat_id}/messages").json()["messages"]
    invites = [m for m in messages if (m.get("metadata") or {}).get("meeting")]
    assert invites and f"https://shar.example/call/{token}" in invites[-1]["content"]

    # Вошедший сотрудник тоже может звать других в этот чат.
    joined = boris.post(f"/api/public/calls/{token}/join", json={"name": ""})
    assert joined.status_code == 200, joined.text
    again = boris.post(f"/api/calls/meetings/{token}/invite", json={"chatId": chat_id, "origin": "https://shar.example"})
    assert again.status_code == 200, again.text
    # Создание встречи с чужим чатом отклоняется.
    bad = anna.post("/api/calls/meetings", json={"title": "x", "chatId": foreign})
    assert bad.status_code == 403
