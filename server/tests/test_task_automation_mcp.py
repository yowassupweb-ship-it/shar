"""Автоматизация задач через MCP: повтор задачи, поручение агенту «Ядра», отчёты и серия в календаре."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app.core.db import db

MSK = timezone(timedelta(hours=3))
SCOPE = {"access": "create", "kinds": [], "folders": None, "shared": True, "apps": ["tasks"]}


def _connect_agent(admin, client, uid):
    node = admin.post("/api/core/nodes", json={"name": "task-automation-test"}).json()
    client.post("/api/core/node/poll", json={"version": "1.2.4", "clis": {"gemini": "1"}, "wait": False},
                headers={"Authorization": f"Bearer {node['token']}"})
    db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')", (uid,))
    return node


def _cleanup(uid):
    db.conn.execute_query("DELETE FROM task_agent; DELETE FROM task_agent_reports; DELETE FROM core_jobs; DELETE FROM core_accounts; DELETE FROM core_nodes;")
    db.conn.execute_query("DELETE FROM core_threads WHERE user_id = %s", (uid,))


def test_mcp_task_create_repeat_and_agent_calendar(client, admin, users):
    from tests.test_mcp import _call, _key, _ok

    uid = users.ids["admin"]
    token, key = _key(admin, SCOPE)
    try:
        _connect_agent(admin, client, uid)
        tomorrow = (datetime.now(MSK) + timedelta(days=1)).strftime("%Y-%m-%dT10:00")
        made = _ok(client, token, "task_create", title="Сводка по турам", text="Собрать сводку и записать в задачу",
                   due_date=tomorrow, repeat="days", repeat_days=["TH", "TU"], repeat_time="18:30",
                   agent={"provider": "gemini", "effort": "low", "time": "08:00"})
        task = made["created"]
        task_id = task["id"]
        assert task["repeat"] == "days:TU,TH" and task["repeatTime"] == "18:30"
        agent_view = task["agent"]
        assert agent_view["enabled"] and agent_view["provider"] == "gemini" and agent_view["effort"] == "low"
        assert agent_view["time"] == "08:00" and agent_view["nextRun"] and "по вторникам" in agent_view["summary"]

        read = _ok(client, token, "task_read", id=task_id)
        assert read["repeat"] == "days:TU,TH" and read["repeatTime"] == "18:30" and read["agent"]["enabled"]
        got = _ok(client, token, "task_agent_read", id=task_id)
        assert got["taskId"] == task_id and got["enabled"] and got["reports"] == []
        assert {"task_agent_set", "task_agent_read", "task_agent_run"} <= {
            t["name"] for t in _ok(client, token, "tool_search", query="автоматизация задач повтор агент")["tools"]}

        # Серия повторов задачи появилась в календаре (как из интерфейса).
        event = db.get_event(f"taskrep-{task_id}")
        assert event and event.get("taskRepeat") and event.get("taskId") == task_id
        assert "FREQ=WEEKLY;BYDAY=TU,TH" in event["recurrenceRule"] and "UNTIL=" in event["recurrenceRule"]
        assert event["startDateTime"].endswith("T18:30:00")

        # Сменили повтор и время — серия и следующий запуск агента пересчитаны.
        changed = _ok(client, token, "task_update", id=task_id, repeat="weekly", repeat_time="09:15")
        assert changed["repeat"] == "weekly" and changed["repeatTime"] == "09:15"
        event = db.get_event(f"taskrep-{task_id}")
        assert "FREQ=WEEKLY;UNTIL=" in event["recurrenceRule"] and event["startDateTime"].endswith("T09:15:00")
        assert "09:15" in _ok(client, token, "task_agent_read", id=task_id)["summary"]

        # Меняем только глубину — провайдер и время сохраняются.
        updated = _ok(client, token, "task_agent_set", id=task_id, effort="high")
        assert updated["effort"] == "high" and updated["provider"] == "gemini" and updated["time"] == "08:00"

        # Запуск сейчас: создаётся задание агенту, расписание не ломается.
        ran = _ok(client, token, "task_agent_run", id=task_id)
        assert ran["enabled"]
        jobs = db.conn.fetch_all("SELECT * FROM core_jobs WHERE kind = 'run'") or []
        assert any((j.get("payload") or {}).get("userMessageId") for j in jobs)

        # Снять с агента (пауза) и снять повтор — серия исчезает, задача остаётся.
        off = _ok(client, token, "task_agent_set", id=task_id, enabled=False)
        assert off["enabled"] is False
        no_rep = _ok(client, token, "task_update", id=task_id, repeat="none")
        assert no_rep["repeat"] is None and no_rep["repeatTime"] is None
        assert db.get_event(f"taskrep-{task_id}") is None

        bad = _call(client, token, "task_create", title="Кривой повтор", repeat="по средам")
        assert bad["isError"] and "repeat" in bad["content"][0]["text"]
        bad_days = _call(client, token, "task_update", id=task_id, repeat_days=["XX"])
        assert bad_days["isError"] and "repeat_days" in bad_days["content"][0]["text"]

        matrix = {f["id"] for f in _ok(client, token, "capabilities")["features"]}
        assert "task_automation" in matrix
        deleted = _ok(client, token, "task_delete", id=task_id, confirm=True)
        assert deleted["deleted"]
    finally:
        _cleanup(uid)
        admin.delete(f"/api/mcp/keys/{key['id']}")
