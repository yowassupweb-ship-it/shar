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
