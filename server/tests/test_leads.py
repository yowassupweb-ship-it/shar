"""Заявки: приём по ключу, карточка в выбранный чат, повтор без дубля, права, «Беру»."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest

KEY = {"X-Shar-Api-Key": "int-key"}


def lead_payload(**over):
    body = {
        "id": f"20261023101500000-{uuid.uuid4().hex[:6]}", "kind": "callback", "site": "corp",
        "fields": {"name": "Ольга", "phone": "+7 (916) 000-00-00", "count": "25", "comment": "Школьная группа"},
        "tour": {"id": "3102", "title": "Волгоград — город-герой"}, "page": "/tour/3102-volgograd", "pageName": "Страница тура",
        "createdAt": "2026-10-23T10:15:00.000Z",
    }
    body.update(over)
    return body


@pytest.fixture()
def lead_chat(users, admin):
    from app.core import kv
    from app.modules.leads.routing import SETTINGS_KEY

    previous = kv.get(SETTINGS_KEY, {})
    r = admin.post("/api/chats", json={"participantIds": [users.ids["anna"], users.ids["boris"]], "isGroup": True, "title": "Заявки"})
    assert r.status_code == 200, r.text
    chat_id = r.json()["id"]
    r = admin.put("/api/leads/settings", json={"routes": {"corp": chat_id, "school": None}, "rules": {"corp": {"mode": "manual"}}})
    assert r.status_code == 200, r.text
    yield chat_id
    kv.set(SETTINGS_KEY, previous)


def chat_cards(client_, chat_id):
    msgs = client_.get(f"/api/chats/{chat_id}/messages").json()
    msgs = msgs.get("messages", msgs) if isinstance(msgs, dict) else msgs
    return [m for m in msgs if (m.get("metadata") or {}).get("card")]


def test_lead_reaches_chat_once(client, users, anna, lead_chat):
    body = lead_payload()
    assert client.post("/api/integrations/leads", json=body).status_code == 401
    assert client.post("/api/integrations/leads", json=body, headers={"X-Shar-Api-Key": "wrong"}).status_code == 401
    assert client.post("/api/integrations/leads", json={**body, "kind": "spam"}, headers=KEY).status_code == 400

    r = client.post("/api/integrations/leads", json=body, headers=KEY)
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "id": body["id"], "duplicate": False, "chat": True}
    # Сайт повторил отправку (не дождался ответа) — вторая карточка не появляется.
    r = client.post("/api/integrations/leads", json=body, headers=KEY)
    assert r.status_code == 200 and r.json()["duplicate"] is True

    cards = [m for m in chat_cards(anna, lead_chat) if m["metadata"]["card"]["leadId"] == body["id"]]
    assert len(cards) == 1
    card = cards[0]["metadata"]["card"]
    assert card["kind"] == "lead" and card["status"] == "new" and card["phone"] == "+7 (916) 000-00-00"
    assert {"label": "Волгоград — город-герой (№ 3102)", "url": "https://corp.vs-travel.ru/tour/3102"} in card["links"]
    assert cards[0]["authorName"] == "Заявки"
    assert "Ольга" in cards[0]["content"]


def test_access_and_take(client, users, anna, boris, clara, admin, lead_chat):
    body = lead_payload()
    assert client.post("/api/integrations/leads", json=body, headers=KEY).status_code == 200

    # Приложение — только админу и тем, кому выдан инструмент.
    assert clara.get("/api/leads").status_code == 403
    assert anna.get("/api/leads").status_code == 403
    assert any(lead["id"] == body["id"] for lead in admin.get("/api/leads").json()["leads"])
    assert anna.put("/api/leads/settings", json={"routes": {}}).status_code == 403

    # Не участник чата и без инструмента — не может менять заявку; участник чата — может.
    assert clara.patch(f"/api/leads/{body['id']}", json={"take": True}).status_code == 403
    r = boris.patch(f"/api/leads/{body['id']}", json={"take": True})
    assert r.status_code == 200, r.text
    assert r.json()["lead"]["status"] == "work" and r.json()["lead"]["assigneeId"] == users.ids["boris"]
    card = next(m for m in chat_cards(anna, lead_chat) if m["metadata"]["card"]["leadId"] == body["id"])["metadata"]["card"]
    assert card["status"] == "work" and card["assigneeId"] == users.ids["boris"]

    from app.core.db import db

    db.update_user(users.ids["clara"], {"enabledTools": ["site-leads"]})
    r = clara.get("/api/leads?status=work")
    assert r.status_code == 200
    assert [lead["id"] for lead in r.json()["leads"] if lead["id"] == body["id"]] == [body["id"]]
    r = clara.patch(f"/api/leads/{body['id']}", json={"status": "done"})
    assert r.status_code == 200 and r.json()["lead"]["status"] == "done"
    db.update_user(users.ids["clara"], {"enabledTools": []})


def test_site_without_chat_still_stored(client, admin, lead_chat):
    body = lead_payload(site="school", kind="question", fields={"question": "Есть места на 3 ноября?", "contact": "olga@mail.ru"}, tour=None)
    r = client.post("/api/integrations/leads", json=body, headers=KEY)
    assert r.status_code == 200 and r.json()["chat"] is False
    found = [lead for lead in admin.get("/api/leads?site=school").json()["leads"] if lead["id"] == body["id"]]
    assert found and found[0]["kindLabel"] == "Вопрос" and found[0]["chatId"] is None


def test_waiting_counts_for_involved(client, users, admin, anna, clara, lead_chat):
    before_admin = admin.get("/api/leads/waiting").json()["total"]
    before_anna = anna.get("/api/leads/waiting").json()["total"]
    body = lead_payload()
    assert client.post("/api/integrations/leads", json=body, headers=KEY).status_code == 200
    # Админ (приложение) и Анна (участник чата заявок) видят единичку; Клара к заявкам не причастна.
    assert admin.get("/api/leads/waiting").json()["total"] == before_admin + 1
    assert anna.get("/api/leads/waiting").json()["total"] == before_anna + 1
    assert clara.get("/api/leads/waiting").json()["total"] == 0
    assert anna.patch(f"/api/leads/{body['id']}", json={"take": True}).status_code == 200
    assert anna.get("/api/leads/waiting").json()["total"] == before_anna


def test_nav_tools_saved_by_user(users, anna):
    r = anna.put(f"/api/users/{users.ids['anna']}", json={"navTools": ["site-leads", "social"]})
    assert r.status_code == 200, r.text
    got = anna.get(f"/api/users/{users.ids['anna']}").json()
    assert got.get("navTools") == ["site-leads", "social"]


@pytest.fixture()
def lead_managers(users):
    from app.core import kv
    from app.core.db import db
    from app.modules.leads.routing import SETTINGS_KEY

    previous = kv.get(SETTINGS_KEY, {})
    for name in ("anna", "boris"):
        db.update_user(users.ids[name], {"enabledTools": ["site-leads"]})
    yield users.ids["anna"], users.ids["boris"]
    kv.set(SETTINGS_KEY, previous)
    for name in ("anna", "boris"):
        db.update_user(users.ids[name], {"enabledTools": []})


def lead_notices(client_, uid, lead_id):
    chat = client_.get(f"/api/chats/notifications/{uid}").json()
    messages = client_.get(f"/api/chats/{chat['id']}/messages").json()
    if isinstance(messages, dict):
        messages = messages["messages"]
    return [message for message in messages if (message.get("metadata") or {}).get("linkedLeadId") == lead_id]


def test_queue_retries_and_sources(client, admin, anna, boris, lead_managers):
    first, second = lead_managers
    response = admin.put("/api/leads/settings", json={
        "rules": {"partner": {"mode": "queue", "queue": [first, second]}, "cruise": {"mode": "queue", "queue": [second, first]}},
        "sources": {"partner": {"label": "Партнёр", "url": "https://partner.example"}},
    })
    assert response.status_code == 200, response.text
    assert response.json()["rules"]["partner"]["nextId"] == first
    assert response.json()["sources"]["cruise"]["url"] == "https://cruise.vs-travel.ru"
    assert anna.put("/api/leads/settings", json={"rules": {"partner": {"mode": "manual"}}}).status_code == 403

    payload = lead_payload(site="partner")
    for duplicate in (False, True):
        response = client.post("/api/integrations/leads", headers=KEY, json=payload)
        assert response.status_code == 200, response.text
        assert response.json()["duplicate"] is duplicate
    partner_lead = anna.get("/api/leads?site=partner&scope=mine").json()["leads"][0]
    assert partner_lead["assigneeId"] == first
    assert partner_lead["siteLabel"] == "Партнёр"
    assert len(lead_notices(anna, first, partner_lead["id"])) == 1
    assert boris.patch(f"/api/leads/{partner_lead['id']}", json={"take": True}).status_code == 403

    other = lead_payload(id=payload["id"], site="cruise")
    response = client.post("/api/integrations/leads", headers=KEY, json=other)
    assert response.status_code == 200, response.text
    assert admin.get(f"/api/leads/{other['id']}").json()["lead"]["assigneeId"] == second
    rules = admin.get("/api/leads/settings").json()["rules"]
    assert rules["cruise"]["nextId"] == first
    assert rules["partner"]["nextId"] == second


def test_previous_week_repeat_is_available_to_both_managers(client, admin, anna, boris, lead_managers):
    from app.modules.leads.routing import week_start

    owner, duty = lead_managers
    monday = week_start(datetime.now(timezone.utc))
    assert admin.put("/api/leads/settings", json={"rules": {"corp": {"mode": "duty", "duty": {monday.isoformat(): duty}}}}).status_code == 200
    phone = f"9{uuid.uuid4().int % 10**9:09d}"
    previous = lead_payload(fields={"phone": f"8 ({phone[:3]}) {phone[3:]}"},
                            createdAt=f"{monday - timedelta(days=3)}T12:00:00+03:00")
    r = client.post("/api/integrations/leads", headers=KEY, json=previous)
    assert r.status_code == 200, r.text
    assert admin.patch(f"/api/leads/{previous['id']}", json={"assigneeId": owner, "status": "done"}).status_code == 200
    repeat = lead_payload(fields={"phone": f"+7 {phone}"}, createdAt=datetime.now(timezone.utc).isoformat())
    r = client.post("/api/integrations/leads", headers=KEY, json=repeat)
    assert r.status_code == 200, r.text
    for person in (anna, boris):
        found = next(lead for lead in person.get("/api/leads?scope=mine&status=new").json()["leads"] if lead["id"] == repeat["id"])
        assert (found["assigneeId"], found["dutyId"], found["previousLeadId"]) == (owner, duty, previous["id"])
    assert len(lead_notices(anna, owner, repeat["id"])) == 1
    assert len(lead_notices(boris, duty, repeat["id"])) == 1


def test_lead_management_can_be_delegated(admin, clara, users, lead_managers):
    from app.core.db import db

    owner, _ = lead_managers
    db.update_user(users.ids["clara"], {"enabledTools": ["manage-leads"]})
    try:
        assert clara.get("/api/leads").status_code == 200
        current = clara.get("/api/leads/settings").json()
        assert current["canManage"]
        changes = {"revision": current["revision"], "rules": {"cruise": {"mode": "queue", "queue": [owner]}}}
        assert clara.put("/api/leads/settings", json=changes).status_code == 200
        assert admin.put("/api/leads/settings", json=changes).status_code == 409
    finally:
        db.update_user(users.ids["clara"], {"enabledTools": []})


def test_absences_replace_duty_and_skip_queue_across_sources(client, admin, boris, lead_managers):
    from app.modules.leads.routing import MOSCOW, week_start

    owner, substitute = lead_managers
    now = datetime.now(timezone.utc)
    today = now.astimezone(MOSCOW).date().isoformat()
    tomorrow = (now.astimezone(MOSCOW).date() + timedelta(days=1)).isoformat()
    monday = week_start(now).isoformat()
    response = admin.put("/api/leads/settings", json={
        "rules": {"corp": {"mode": "duty", "duty": {monday: owner}},
                  "cruise": {"mode": "queue", "queue": [owner, substitute]}},
        "absences": [{"id": "vacation", "userId": owner, "substituteId": substitute, "kind": "vacation",
                      "start": today, "end": tomorrow}],
    })
    assert response.status_code == 200, response.text
    settings = response.json()
    assert settings["rules"]["corp"]["currentDutyId"] == substitute
    assert settings["rules"]["cruise"]["nextId"] == substitute
    assert "absences" not in boris.get("/api/leads/settings").json()
    for site in ("corp", "cruise"):
        payload = lead_payload(site=site, createdAt=now.isoformat(), fields={})
        assert client.post("/api/integrations/leads", headers=KEY, json=payload).status_code == 200
        assert admin.get(f"/api/leads/{payload['id']}").json()["lead"]["assigneeId"] == substitute

    with_sick_leave = settings["absences"] + [
        {"id": "sick", "userId": substitute, "kind": "sick", "start": today, "end": today},
    ]
    response = admin.put("/api/leads/settings", json={"absences": with_sick_leave})
    assert response.status_code == 200, response.text
    assert response.json()["rules"]["corp"]["currentDutyId"] is None
    payload = lead_payload(createdAt=now.isoformat(), fields={})
    assert client.post("/api/integrations/leads", headers=KEY, json=payload).status_code == 200
    assert admin.get(f"/api/leads/{payload['id']}").json()["lead"]["assigneeId"] is None
    assert admin.put("/api/leads/settings", json={"absences": with_sick_leave + [{**with_sick_leave[0], "id": "overlap"}]}).status_code == 400
