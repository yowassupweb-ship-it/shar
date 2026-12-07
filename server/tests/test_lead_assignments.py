"""Календарь назначений: чтение старого графика, создание, массовая отмена."""

from __future__ import annotations

from datetime import date, timedelta

import pytest

# Далёкие даты, чтобы не пересекаться с другими тестами в общей базе.
RANGE_START = date(2031, 5, 5)  # понедельник
RANGE_END = RANGE_START + timedelta(days=27)


@pytest.fixture()
def assignment_managers(users):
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


def test_legacy_duty_is_read_as_assignments(admin, anna, clara, assignment_managers):
    owner, _ = assignment_managers
    monday = RANGE_START.isoformat()
    sunday = (RANGE_START + timedelta(days=6)).isoformat()
    response = admin.put("/api/leads/settings", json={"rules": {"corp": {"mode": "duty", "duty": {monday: owner}}}})
    assert response.status_code == 200, response.text

    response = admin.get(f"/api/leads/assignments?from={monday}&to={sunday}")
    assert response.status_code == 200, response.text
    found = [item for item in response.json()["assignments"] if item["userId"] == owner and item["site"] == "corp"]
    assert len(found) == 1
    assert found[0]["legacy"] is True
    assert (found[0]["start"], found[0]["end"]) == (monday, sunday)
    assert found[0]["startTime"] is None and found[0]["userName"]

    # Читать назначения может любой сотрудник с доступом к заявкам; без доступа — нет.
    assert anna.get(f"/api/leads/assignments?from={monday}&to={sunday}").status_code == 200
    assert clara.get(f"/api/leads/assignments?from={monday}&to={sunday}").status_code == 403
    assert admin.get(f"/api/leads/assignments?from={sunday}&to={monday}").status_code == 400


def test_create_assignment_calendar_and_weekly_duty(admin, anna, boris, clara, assignment_managers):
    from app.core.db import db

    owner, other = assignment_managers
    monday = RANGE_START.isoformat()
    sunday = (RANGE_START + timedelta(days=6)).isoformat()
    try:
        response = admin.post("/api/leads/assignments", json={
            "site": "corp", "userIds": [owner], "start": monday, "end": sunday,
        })
        assert response.status_code == 200, response.text
        created = response.json()["assignments"]
        assert len(created) == 1 and created[0]["userId"] == owner
        assert created[0]["startTime"] is None and created[0]["legacy"] is False

        got = admin.get(f"/api/leads/assignments?from={monday}&to={sunday}").json()["assignments"]
        assert [item["id"] for item in got if item["userId"] == owner] == [created[0]["id"]]
        # Неделя целиком одному человеку — это и есть недельный график: автоназначение его увидит.
        rules = admin.get("/api/leads/settings").json()["rules"]
        assert rules["corp"]["duty"][monday] == owner

        # Несколько человек на день с временем — отдельные строки.
        day = (RANGE_START + timedelta(days=1)).isoformat()
        response = admin.post("/api/leads/assignments", json={
            "site": "cruise", "userIds": [owner, other], "start": day, "end": day,
            "startTime": "09:00", "endTime": "18:00",
        })
        assert response.status_code == 200, response.text
        assert len(response.json()["assignments"]) == 2
        assert all(item["startTime"] == "09:00" for item in response.json()["assignments"])

        # Создавать может только руководитель; кривые входные данные — 400.
        assert anna.post("/api/leads/assignments", json={"site": "corp", "userIds": [owner], "start": monday}).status_code == 403
        assert clara.post("/api/leads/assignments", json={"site": "corp", "userIds": [owner], "start": monday}).status_code == 403
        bad = [
            {"site": "corp", "userIds": [], "start": monday},
            {"site": "corp", "userIds": ["nobody"], "start": monday},
            {"site": "unknown", "userIds": [owner], "start": monday},
            {"site": "corp", "userIds": [owner], "start": sunday, "end": monday},
            {"site": "corp", "userIds": [owner], "start": monday, "startTime": "09:00"},
            {"site": "corp", "userIds": [owner], "start": monday, "startTime": "18:00", "endTime": "09:00"},
        ]
        for payload in bad:
            assert admin.post("/api/leads/assignments", json=payload).status_code == 400, payload
    finally:
        db.conn.execute_query(
            "DELETE FROM lead_assignments WHERE start_date >= %s AND start_date <= %s",
            (RANGE_START, RANGE_END + timedelta(days=31)),
        )


def test_single_day_assignment_does_not_hide_weekly_duty(admin, assignment_managers):
    from app.core.db import db

    owner, _ = assignment_managers
    monday = RANGE_START
    sunday = monday + timedelta(days=6)
    tuesday = monday + timedelta(days=1)
    try:
        assert admin.put("/api/leads/settings", json={
            "rules": {"corp": {"mode": "duty", "duty": {monday.isoformat(): owner}}},
        }).status_code == 200
        assert admin.post("/api/leads/assignments", json={
            "site": "corp", "userIds": [owner], "start": tuesday.isoformat(), "end": tuesday.isoformat(),
        }).status_code == 200
        got = admin.get(f"/api/leads/assignments?from={monday.isoformat()}&to={sunday.isoformat()}").json()["assignments"]
        own = [item for item in got if item["userId"] == owner]
        assert any(item["legacy"] for item in own)
        assert any(not item["legacy"] and item["start"] == tuesday.isoformat() for item in own)
    finally:
        db.conn.execute_query(
            "DELETE FROM lead_assignments WHERE start_date >= %s AND start_date <= %s",
            (RANGE_START, RANGE_END + timedelta(days=31)),
        )


def test_cancel_assignment_clips_period_and_weekly_duty(admin, anna, assignment_managers):
    from app.core.db import db

    owner, _ = assignment_managers
    start = RANGE_START
    end = RANGE_END
    try:
        response = admin.post("/api/leads/assignments", json={
            "site": "corp", "userIds": [owner], "start": start.isoformat(), "end": end.isoformat(),
        })
        assert response.status_code == 200, response.text
        first_week = (start + timedelta(days=6)).isoformat()
        assert admin.get("/api/leads/settings").json()["rules"]["corp"]["duty"][start.isoformat()] == owner

        # Отменяем первую неделю: назначение «на месяц» остаётся на остальные дни.
        response = admin.delete(f"/api/leads/assignments?userId={owner}&from={start.isoformat()}&to={first_week}")
        assert response.status_code == 200, response.text
        assert response.json()["trimmed"] == 1 and response.json()["legacyRemoved"] == 1
        got = admin.get(f"/api/leads/assignments?from={start.isoformat()}&to={end.isoformat()}").json()["assignments"]
        own = [item for item in got if item["userId"] == owner and not item["legacy"]]
        assert len(own) == 1 and own[0]["start"] == (start + timedelta(days=7)).isoformat()
        duty = admin.get("/api/leads/settings").json()["rules"]["corp"]["duty"]
        assert start.isoformat() not in duty and (start + timedelta(days=7)).isoformat() in duty

        # Отменяем весь период: строка удаляется целиком, график очищается.
        response = admin.delete(f"/api/leads/assignments?userId={owner}&from={start.isoformat()}&to={end.isoformat()}")
        assert response.status_code == 200, response.text
        assert response.json()["removed"] == 1 and response.json()["total"] == 4
        got = admin.get(f"/api/leads/assignments?from={start.isoformat()}&to={end.isoformat()}").json()["assignments"]
        assert not [item for item in got if item["userId"] == owner]

        assert anna.delete(f"/api/leads/assignments?userId={owner}&from={start.isoformat()}&to={end.isoformat()}").status_code == 403
        assert admin.delete(f"/api/leads/assignments?userId=&from={start.isoformat()}&to={end.isoformat()}").status_code == 400
    finally:
        db.conn.execute_query(
            "DELETE FROM lead_assignments WHERE start_date >= %s AND start_date <= %s",
            (RANGE_START, RANGE_END + timedelta(days=31)),
        )
