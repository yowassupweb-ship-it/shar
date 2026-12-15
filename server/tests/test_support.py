"""Техподдержка: доступ, создание, клейм создателем, исполнитель по категории, статусы."""

from __future__ import annotations

import pytest


@pytest.fixture()
def clean_support(users):
    from app.core.db import db

    db.conn.execute_query("DELETE FROM support_tickets")
    db.conn.execute_query("DELETE FROM support_category_assignees")
    yield
    db.conn.execute_query("DELETE FROM support_tickets")
    db.conn.execute_query("DELETE FROM support_category_assignees")
    for name in ("anna", "boris", "clara"):
        db.update_user(users.ids[name], {"enabledTools": []})


@pytest.fixture()
def staff(users, clean_support):
    from app.core.db import db

    db.update_user(users.ids["anna"], {"enabledTools": ["support"]})
    db.update_user(users.ids["boris"], {"enabledTools": ["support"]})
    return users.ids


def test_access_and_meta(client, admin, clara, staff):
    assert client.get("/api/support/tickets").status_code == 401
    assert clara.get("/api/support/meta").status_code == 403
    assert clara.get("/api/support/tickets").status_code == 403
    assert clara.get("/api/support/waiting").status_code == 403
    assert clara.post("/api/support/tickets", json={"category": "auth", "problem": "Не могу войти"}).status_code == 403

    r = admin.get("/api/support/meta")
    assert r.status_code == 200, r.text
    meta = r.json()
    assert meta["ready"] is True
    assert [c["id"] for c in meta["categories"]] == ["auth", "interface", "availability"]
    assert [c["label"] for c in meta["categories"]] == ["Авторизация", "Интерфейс", "Доступность сайта"]
    assert meta["problems"] == ["Не могу купить", "Не могу войти", "Не могу оформить", "Рейт-лимит"]
    assert [p["id"] for p in meta["priorities"]] == ["low", "normal", "high", "urgent"]
    assert [s["id"] for s in meta["statuses"]] == ["new", "in_progress", "resolved", "closed"]
    allowed = {u["id"] for u in meta["users"]}
    assert staff["anna"] in allowed and staff["boris"] in allowed and staff["clara"] not in allowed


def test_ticket_claim_assignee_and_statuses(users, anna, boris, clara, staff):
    # Обращение создаёт менеджер; создатель сразу становится менеджером (клейм — создатель).
    r = anna.post("/api/support/tickets", json={
        "category": "auth", "problem": "Не могу войти", "priority": "high",
        "touristName": "Ольга", "touristContact": "+7 900 000-00-00", "description": "Не приходит код",
    })
    assert r.status_code == 200, r.text
    ticket = r.json()["ticket"]
    tid = ticket["id"]
    assert ticket["status"] == "new" and ticket["statusLabel"] == "Новое"
    assert ticket["priority"] == "high" and ticket["priorityLabel"] == "Высокий"
    assert ticket["managerId"] == users.ids["anna"] and ticket["managerName"] == "Anna"
    assert ticket["assigneeId"] is None and ticket["assigneeName"] == ""
    assert ticket["categoryLabel"] == "Авторизация"

    # Менеджер сам назначает исполнителя категории; открытые обращения категории переназначаются.
    r = anna.put("/api/support/assignees", json={"assignees": {"auth": users.ids["boris"]}})
    assert r.status_code == 200, r.text
    auth = next(c for c in r.json()["categories"] if c["id"] == "auth")
    assert auth["assigneeId"] == users.ids["boris"] and auth["assigneeName"] == "Boris"

    listed = anna.get("/api/support/tickets").json()
    found = next(item for item in listed["tickets"] if item["id"] == tid)
    assert found["assigneeId"] == users.ids["boris"] and found["assigneeName"] == "Boris"
    assert listed["counts"]["new"] == 1 and listed["counts"]["all"] == 1

    # Исполнителем может быть только сотрудник с доступом к техподдержке.
    r = anna.put("/api/support/assignees", json={"assignees": {"auth": users.ids["clara"]}})
    assert r.status_code == 400
    r = anna.put("/api/support/assignees", json={"assignees": {"unknown": users.ids["boris"]}})
    assert r.status_code == 400

    # Новое обращение категории сразу получает исполнителя по категории.
    r = boris.post("/api/support/tickets", json={"category": "auth", "problem": "Рейт-лимит", "priority": "urgent"})
    assert r.status_code == 200, r.text
    second = r.json()["ticket"]
    assert second["assigneeId"] == users.ids["boris"]

    # Смена категории пересчитывает исполнителя (для «Интерфейса» пока никто не назначен).
    r = anna.patch(f"/api/support/tickets/{tid}", json={"category": "interface"})
    assert r.status_code == 200, r.text
    assert r.json()["ticket"]["category"] == "interface" and r.json()["ticket"]["assigneeId"] is None

    # Статусы: в работу → решено → закрыто → снова в работу; менеджер остаётся создателем.
    r = boris.patch(f"/api/support/tickets/{tid}", json={"take": True})
    assert r.status_code == 200 and r.json()["ticket"]["status"] == "in_progress"
    r = boris.patch(f"/api/support/tickets/{tid}", json={"status": "resolved", "priority": "low"})
    body = r.json()["ticket"]
    assert body["status"] == "resolved" and body["resolvedAt"] and body["priorityLabel"] == "Низкий"
    r = boris.patch(f"/api/support/tickets/{tid}", json={"status": "closed"})
    assert r.json()["ticket"]["status"] == "closed"
    r = boris.patch(f"/api/support/tickets/{tid}", json={"status": "in_progress"})
    body = r.json()["ticket"]
    assert body["status"] == "in_progress" and body["resolvedAt"] is None
    assert body["managerId"] == users.ids["anna"]

    # Счётчик ожидающих — только новые обращения.
    assert anna.get("/api/support/waiting").json()["total"] == 1

    # Поиск и фильтры.
    search = anna.get("/api/support/tickets", params={"q": "ольга"}).json()["tickets"]
    assert [item["id"] for item in search] == [tid]
    urgent = anna.get("/api/support/tickets", params={"priority": "urgent"}).json()["tickets"]
    assert [item["id"] for item in urgent] == [second["id"]]
    mine_anna = anna.get("/api/support/tickets", params={"scope": "mine"}).json()["tickets"]
    assert [item["id"] for item in mine_anna] == [tid]
    mine_boris = boris.get("/api/support/tickets", params={"scope": "mine"}).json()["tickets"]
    assert [item["id"] for item in mine_boris] == [second["id"]]

    # Ошибки валидации.
    assert anna.post("/api/support/tickets", json={"category": "auth", "problem": ""}).status_code == 400
    assert anna.post("/api/support/tickets", json={"category": "nope", "problem": "Сбой"}).status_code == 400
    assert anna.post("/api/support/tickets", json={"category": "auth", "problem": "Сбой", "priority": "bad"}).status_code == 400
    assert anna.patch(f"/api/support/tickets/{tid}", json={"status": "bad"}).status_code == 400
    assert anna.patch("/api/support/tickets/99999999", json={"status": "closed"}).status_code == 404
