"""Агенты «Ядра»: нода (токен, опрос, события), ответ агента в чате, ключ MCP на запуск, инструменты календаря,
задач, файлов, памяти и навыков, расход."""

from __future__ import annotations

import json
import uuid

from app.core.db import db


def _node(admin):
    r = admin.post("/api/core/nodes", json={"name": "тест"})
    assert r.status_code == 201, r.text
    data = r.json()
    assert data["token"].startswith("shar_node_") and "install.sh" in data["command"]
    return data["node"], data["token"]


def _poll(client, token, **body):
    return client.post("/api/core/node/poll", json={"version": "1.1.0", "clis": {"claude": "2", "codex": "1", "gemini": "1"}, "wait": False, **body},
                       headers={"Authorization": f"Bearer {token}"})


def _events(client, token, job_id, *events):
    return client.post(f"/api/core/node/jobs/{job_id}/events", json={"events": list(events)}, headers={"Authorization": f"Bearer {token}"})


def _rpc(client, token, tool_name, /, **args):
    r = client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool_name, "arguments": args}},
                    headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200, r.text
    return r.json()["result"]


def _cleanup():
    db.conn.execute_query("DELETE FROM core_jobs; DELETE FROM core_accounts; DELETE FROM core_nodes;")


def test_nodes_are_admin_only_and_token_guarded(client, admin, anna):
    try:
        assert anna.get("/api/core/nodes").status_code == 403
        node, token = _node(admin)
        assert _poll(client, "shar_node_wrong").status_code == 401
        r = _poll(client, token)
        assert r.status_code == 200 and {k: v for k, v in r.json().items() if k != "agent"} == {"jobs": [], "cancel": []}
        listed = admin.get("/api/core/nodes").json()["nodes"]
        assert listed[0]["online"] and listed[0]["info"]["clis"]["claude"] == "2"
        assert "shar_node_" not in json.dumps(listed).replace(listed[0]["start"], "")
        # Новый токен — старый перестаёт работать сразу.
        fresh = admin.post(f"/api/core/nodes/{node['id']}/token").json()["token"]
        assert _poll(client, token).status_code == 401 and _poll(client, fresh).status_code == 200
        assert client.get("/api/core/node/install.sh").status_code == 200
        assert "SHAR_NODE_TOKEN" in client.get("/api/core/node/agent.mjs").text
    finally:
        _cleanup()


def test_full_node_does_not_claim_another_job(client, admin):
    from app.modules.core_agents import store

    try:
        _, token = _node(admin)
        user_id = admin.get("/api/auth/session").json()["user"]["id"]
        queued = store.enqueue("check", user_id, "claude")
        full = _poll(client, token, slots=0)
        assert full.status_code == 200 and full.json()["jobs"] == []
        assert db.conn.fetch_one("SELECT status FROM core_jobs WHERE id = %s", (queued["id"],))["status"] == "queued"
        available = _poll(client, token, slots=1).json()["jobs"]
        assert len(available) == 1 and available[0]["id"] == str(queued["id"])
    finally:
        _cleanup()


def test_login_run_and_reply_through_node(client, admin):
    try:
        _, token = _node(admin)
        _poll(client, token)
        # Вход в подписку: задача ноде, ссылка и код — живым состоянием карточки, потом готово.
        admin.post("/api/core/accounts/claude/login")
        job = _poll(client, token).json()["jobs"][0]
        assert job["kind"] == "login" and job["provider"] == "claude"
        _events(client, token, job["id"], {"type": "login", "state": "waiting", "url": "https://claude.ai/x", "needsCode": True})
        card = next(a for a in admin.get("/api/core/accounts").json()["accounts"] if a["provider"] == "claude")
        assert card["login"]["url"] == "https://claude.ai/x"
        admin.post("/api/core/accounts/claude/login/code", json={"code": "abcd-1234"})
        code_job = _poll(client, token).json()["jobs"][0]
        assert code_job["kind"] == "login_code" and code_job["code"] == "abcd-1234"
        _events(client, token, job["id"], {"type": "login", "state": "done", "account": "me@example.com", "models": [
            {"id": "claude-opus-5-5", "label": "Opus 5.5"}, {"id": "claude-sonnet-5-5", "label": "Sonnet 5.5"}]})
        card = next(a for a in admin.get("/api/core/accounts").json()["accounts"] if a["provider"] == "claude")
        assert card["state"] == "ready" and card["account"] == "me@example.com"
        assert card["model"] == "claude-sonnet-5-5" and [m["id"] for m in card["models"]] == ["claude-opus-5-5", "claude-sonnet-5-5"]
        assert [a["id"] for a in admin.get("/api/core/catalog").json()["agents"]] == ["claude"]

        # Сообщение → ответ в очереди → нода берёт с ключом MCP и правилами → шаги, текст, итог.
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={
            "id": uuid.uuid4().hex, "body": "Что у меня завтра?", "model": "claude:claude-opus-5-5",
            "context": [{"kind": "document", "title": "План", "id": "94", "url": "/office?kind=document&id=94"}]}).json()
        assert sent["reply"]["status"] == "queued"
        run = _poll(client, token).json()["jobs"][0]
        # «Где я» — в самом сообщении хода (GPT и Gemini при продолжении сессии системную часть не получают),
        # системная часть от хода к ходу не меняется.
        assert run["kind"] == "run" and run["model"] == "claude-opus-5-5" and run["prompt"].endswith("\n\nЧто у меня завтра?")
        assert "«План» (id 94)" in run["prompt"] and "«План»" not in run["system"] and run["mcp"]["token"].startswith("shar_mcp_")
        # Ключ запуска не виден человеку в его списке ключей, но работает — с календарём и задачами.
        assert all(not k["name"].startswith("Ядро") for k in admin.get("/api/mcp/keys").json()["keys"])
        listed = client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                             headers={"Authorization": f"Bearer {run['mcp']['token']}"}).json()["result"]["tools"]
        names = {t["name"] for t in listed}
        assert {"calendar_create", "task_create", "files_list", "memory_add", "skill_write", "ask_user"} <= names

        _events(client, token, run["id"], {"type": "progress", "phase": "думает", "reasoning": "Повторный вызов",
                                           "steps": [{"kind": "tool", "name": "calendar_list"}]})
        _events(client, token, run["id"], {"type": "session", "id": "sess-1"},
                {"type": "done", "body": "Завтра свободно.", "work": {"input_tokens": 1000, "output_tokens": 50}, "model": "claude-opus"})
        messages = admin.get(f"/api/core/threads/{thread['id']}/messages").json()["messages"]
        reply = messages[-1]
        assert reply["status"] == "done" and reply["body"] == "Завтра свободно." and reply["props"]["steps"][0]["name"] == "calendar_list"
        assert reply["props"]["reasoning"] == ["Повторный вызов"]
        assert db.conn.fetch_one("SELECT props FROM core_messages WHERE id = %s", (reply["id"],))["props"]["reasoning"] == ["Повторный вызов"]
        assert db.conn.fetch_one("SELECT sessions FROM core_threads WHERE id = %s", (thread["id"],))["sessions"] == {"claude": "sess-1"}
        # Запуск закончен — ключ отозван.
        assert client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
                           headers={"Authorization": f"Bearer {run['mcp']['token']}"}).status_code == 401
        usage = admin.get("/api/core/usage").json()["usage"]
        assert usage[0]["provider"] == "claude" and usage[0]["runs"] == 1 and usage[0]["costUsd"] == 0
    finally:
        _cleanup()


def test_kimi_login_is_available_when_node_reports_cli(client, admin):
    try:
        _, token = _node(admin)
        _poll(client, token, clis={"kimi": "2.4.1"})
        r = admin.post("/api/core/accounts/kimi/login")
        assert r.status_code == 200 and "kimi" in r.json()["node"]["clis"]
        job = _poll(client, token, clis={"kimi": "2.4.1"}).json()["jobs"][0]
        assert job["kind"] == "login" and job["provider"] == "kimi"
        _events(client, token, job["id"], {"type": "login", "state": "waiting", "url": "https://kimi.ai/code", "code": "ABCD-1234"})
        card = next(a for a in admin.get("/api/core/accounts").json()["accounts"] if a["provider"] == "kimi")
        assert card["login"]["code"] == "ABCD-1234" and not card["login"].get("needsCode")
    finally:
        _cleanup()


def test_stop_cancels_job_and_node_learns(client, admin):
    try:
        _, token = _node(admin)
        _poll(client, token)
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')",
                              (admin.get("/api/auth/session").json()["user"]["id"],))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "долгая задача"}).json()
        run = _poll(client, token).json()["jobs"][0]
        assert run["provider"] == "gemini" and "apiKey" in run
        admin.post(f"/api/core/messages/{sent['reply']['id']}/cancel")
        assert _poll(client, token, running=[run["id"]]).json()["cancel"] == [run["id"]]
        assert _events(client, token, run["id"], {"type": "progress", "body": "…"}).json() == {"stop": True}
    finally:
        _cleanup()


def test_empty_done_from_node_is_failed_not_silent(client, admin):
    try:
        _, token = _node(admin)
        _poll(client, token)
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')", (uid,))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "привет"}).json()
        run = _poll(client, token).json()["jobs"][0]
        _events(client, token, run["id"], {"type": "done", "body": "", "work": {"input_tokens": 10, "output_tokens": 0}})
        reply = admin.get(f"/api/core/threads/{thread['id']}/messages").json()["messages"][-1]
        assert reply["id"] == sent["reply"]["id"]
        assert reply["status"] == "failed" and reply["props"]["failed"] is True
        assert "не вернул ответ" in reply["body"]
        job = db.conn.fetch_one("SELECT status, error FROM core_jobs WHERE id = %s", (int(run["id"]),))
        assert job["status"] == "failed" and "не вернул ответ" in job["error"]
    finally:
        _cleanup()


def test_no_agent_no_reply_and_offline_node_explains(admin):
    thread = admin.post("/api/core/threads", json={}).json()["thread"]
    sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "привет"}).json()
    assert sent["reply"] is None
    uid = admin.get("/api/auth/session").json()["user"]["id"]
    try:
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')", (uid,))
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "привет"}).json()
        assert sent["reply"]["status"] == "failed" and "не на связи" in sent["reply"]["body"]
    finally:
        _cleanup()


def test_calendar_tasks_memory_tools(client, admin, anna, users):
    from app.modules.core_agents import dispatch

    uid = users.ids["anna"]
    token, key_id = dispatch._mcp_key(uid, "claude", "")
    try:
        made = _rpc(client, token, "calendar_create", title="Планёрка", start="2026-11-03T10:00", duration_minutes=30)["structuredContent"]["created"]
        assert made["start"].startswith("2026-11-03T10:00") and made["end"].startswith("2026-11-03T10:30") and made["mine"]
        found = _rpc(client, token, "calendar_list", **{"from": "2026-11-01", "to": "2026-11-07"})["structuredContent"]["events"]
        assert [e["title"] for e in found] == ["Планёрка"]
        _rpc(client, token, "calendar_update", id=made["id"], title="Планёрка отдела")
        assert _rpc(client, token, "calendar_delete", id=made["id"], confirm=False)["isError"]
        assert _rpc(client, token, "calendar_delete", id=made["id"], confirm=True)["structuredContent"]["deleted"]

        task = _rpc(client, token, "task_create", title="Сверить цены", text="- [ ] Карелия\n- [ ] Алтай", due_date="2026-11-04T18:00")["structuredContent"]["created"]
        assert task["assignees"] == [uid] and "Карелия" in task["text"]
        edited = _rpc(client, token, "task_edit", id=task["id"], old_text="Карелия", new_text="Архангельск")["structuredContent"]
        assert edited["text"] == "- [ ] Архангельск\n- [ ] Алтай"
        assert edited["dueDate"] == task["dueDate"]
        assert _rpc(client, token, "task_edit", id=task["id"], old_text="нет", new_text="x")["isError"]
        done = _rpc(client, token, "task_update", id=task["id"], done=True, status="review")["structuredContent"]
        assert done["done"] and done["status"] == "review"
        assert task["id"] in [t["id"] for t in _rpc(client, token, "tasks_list", include_done=True)["structuredContent"]["tasks"]]
        assert _rpc(client, token, "task_delete", id=task["id"], confirm=True)["structuredContent"]["deleted"]

        _rpc(client, token, "profile_note", section="Стиль", text="Любит короткие ответы")
        assert "Любит короткие ответы" in _rpc(client, token, "profile_read")["structuredContent"]["profile"]
        _rpc(client, token, "memory_add", text="Прайс Карелии лежит в папке «Цены 2027»", tags=["цены"], shared=True)
        hits = _rpc(client, token, "memory_search", query="прайс карелии")["structuredContent"]["notes"]
        assert hits and hits[0]["shared"]
        _rpc(client, token, "skill_write", name="tour-summary", description="Сводка по туру", body="1. Найти программу\n2. Цены")
        assert _rpc(client, token, "skill_read", name="tour-summary")["structuredContent"]["uses"] == 1
        assert anna.get("/api/core/memory").status_code == 403  # «Ядро» Анне не выдано — настройки закрыты
        written = _rpc(client, token, "file_write", name="итог.csv", text="тур;цена\nКарелия;100")["structuredContent"]["created"]
        read = _rpc(client, token, "file_read", id=written["id"])["structuredContent"]
        assert "Карелия" in read["text"] and read["updatedAt"]
        preview = _rpc(client, token, "file_edit", id=written["id"], base_updated_at=read["updatedAt"],
                       old_text="Карелия;100", new_text="Карелия;120", dry_run=True)["structuredContent"]
        assert preview["preview"] and "Карелия;120" in preview["diff"]
        edited = _rpc(client, token, "file_edit", id=written["id"], base_updated_at=read["updatedAt"],
                      replacements=[{"old_text": "Карелия", "new_text": "Алтай"},
                                    {"old_text": "100", "new_text": "120"}])["structuredContent"]["updated"]
        assert edited["id"] == written["id"] and edited["updatedAt"] != read["updatedAt"]
        assert "Алтай;120" in _rpc(client, token, "file_read", id=written["id"])["structuredContent"]["text"]
        grouped = _rpc(client, token, "file_edit", id=written["id"], base_updated_at=edited["updatedAt"],
                       old_text="тур;цена\nАлтай;120", new_text="город;цена\nСочи;150")["structuredContent"]["updated"]
        assert "Сочи;150" in _rpc(client, token, "file_read", id=written["id"])["structuredContent"]["text"]
        stale = _rpc(client, token, "file_write", id=written["id"], base_updated_at=read["updatedAt"], text="старый текст")
        assert stale["isError"] and stale["error"]["code"] == "stale_version"
        replaced = _rpc(client, token, "file_write", id=written["id"], base_updated_at=grouped["updatedAt"], text="новый файл")
        assert replaced["structuredContent"]["updated"]["id"] == written["id"]
        assert _rpc(client, token, "file_delete", id=written["id"], confirm=True)["structuredContent"]["deleted"]
        # Общая память компании видна агенту другого сотрудника.
        other, other_id = dispatch._mcp_key(users.ids["boris"], "claude", "")
        assert _rpc(client, other, "memory_search", query="прайс")["structuredContent"]["notes"][0]["shared"]
        db.conn.execute_query("UPDATE mcp_keys SET revoked_at = now() WHERE id = %s", (other_id,))
    finally:
        db.conn.execute_query("UPDATE mcp_keys SET revoked_at = now() WHERE id = %s", (key_id,))
        db.conn.execute_query("DELETE FROM core_notes; DELETE FROM core_skills; DELETE FROM core_profiles;")


def test_people_search_reports_department_heads_and_members_in_subdepartments(monkeypatch):
    from types import SimpleNamespace
    from app.core.db import db
    from app.modules.mcp.apps import people_search

    monkeypatch.setattr(db, "get_departments", lambda: [
        {"id": "product", "name": "Продукт", "parentId": None},
        {"id": "design", "name": "Дизайн", "parentId": "product"},
    ])
    monkeypatch.setattr(db, "get_users", lambda: [
        {"id": "1", "name": "Анна", "department": "product", "is_department_head": True},
        {"id": "2", "name": "Борис", "department": "design", "department_ids": ["design"]},
    ])
    access = SimpleNamespace(me=SimpleNamespace(user_id="1"))
    result = people_search(access, {"department": "Продукт", "limit": 1})
    assert result["total"] == 2 and result["hasMore"] and result["nextOffset"] == 1
    assert result["departments"][0]["heads"] == [{"id": "1", "name": "Анна"}]
    assert people_search(access, {"department": "Продукт", "offset": 1})["people"][0]["name"] == "Борис"


def test_personal_mcp_keys_dont_get_calendar_by_default(client, anna):
    r = anna.post("/api/mcp/keys", json={"name": "Cursor", "scope": {"access": "create"}})
    token = r.json()["token"]
    names = {t["name"] for t in client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                                            headers={"Authorization": f"Bearer {token}"}).json()["result"]["tools"]}
    assert "calendar_create" not in names and "read_item" in names
    assert _rpc(client, token, "calendar_list")["isError"]


def test_permission_mode_is_enforced_by_server(client, admin, users):
    """«Осторожно»: удаление без согласия человека не выполняется; «Разрешить» даёт одно разрешение на этот инструмент."""
    from app.modules.core_agents import dispatch, permissions

    uid = admin.get("/api/auth/session").json()["user"]["id"]
    thread = admin.post("/api/core/threads", json={}).json()["thread"]
    from app.modules.core_chat.router import post_agent_message

    message = post_agent_message(uid, thread["id"], "Claude", status="working", props={"provider": "claude"})
    token, key_id = dispatch._mcp_key(uid, "claude", message["id"])
    try:
        task = _rpc(client, token, "task_create", title="Удалить потом")["structuredContent"]["created"]
        denied = _rpc(client, token, "task_delete", id=task["id"], confirm=True)
        assert denied["isError"] and "request_permission" in denied["content"][0]["text"]
        asked = _rpc(client, token, "request_permission", tool="task_delete", summary="Удалю задачу «Удалить потом»")["structuredContent"]
        card = admin.get(f"/api/core/threads/{thread['id']}/messages").json()["messages"][-1]
        assert card["props"]["ask"]["kind"] == "permission"
        admin.post(f"/api/core/messages/{message['id']}/answer", json={"value": "Разрешить"})
        last = admin.get(f"/api/core/threads/{thread['id']}/messages").json()["messages"]
        mine = [m for m in last if m["role"] == "user"][-1]
        assert mine["body"] == "Разрешить" and asked["approval"] in mine["props"]["agentNote"]
        assert _rpc(client, token, "task_delete", id=task["id"], confirm=True, approval_id=asked["approval"])["structuredContent"]["deleted"]
        # Разрешение — на пачку дел в ближайшие минуты: вторая задача удаляется тем же разрешением; другой инструмент — нет.
        again = _rpc(client, token, "task_create", title="Ещё одна")["structuredContent"]["created"]
        assert _rpc(client, token, "calendar_delete", id="x", confirm=True, approval_id=asked["approval"])["isError"]
        assert _rpc(client, token, "task_delete", id=again["id"], confirm=True, approval_id=asked["approval"])["structuredContent"]["deleted"]
        # Одно согласие на план может покрыть разные инструменты, но только перечисленные.
        followup = post_agent_message(uid, thread["id"], "Claude", status="working", props={"provider": "claude"})
        bundle_token, bundle_key = dispatch._mcp_key(uid, "claude", followup["id"])
        bundled = _rpc(client, bundle_token, "request_permission", tools=["task_delete", "calendar_delete"],
                       summary="Удалю тестовые задачу и событие")["structuredContent"]
        card = admin.get(f"/api/core/threads/{thread['id']}/messages").json()["messages"][-1]
        assert "task_delete" in card["props"]["ask"]["question"] and "calendar_delete" in card["props"]["ask"]["question"]
        admin.post(f"/api/core/messages/{followup['id']}/answer", json={"value": "Разрешить"})
        assert permissions.consume(bundled["approval"], uid, "task_delete")
        assert permissions.consume(bundled["approval"], uid, "calendar_delete")
        assert not permissions.consume(bundled["approval"], uid, "file_delete")
        db.conn.execute_query("UPDATE mcp_keys SET revoked_at = now() WHERE id = %s", (bundle_key,))
        db.conn.execute_query("UPDATE core_approvals SET decided_at = now() - interval '1 hour' WHERE id = %s", (asked["approval"],))
        third = _rpc(client, token, "task_create", title="Третья")["structuredContent"]["created"]
        assert _rpc(client, token, "task_delete", id=third["id"], confirm=True, approval_id=asked["approval"])["isError"]
        # «Под ключ»: задача коллеге — без вопросов, удаление — всё равно с разрешением.
        permissions.set_mode(uid, "auto")
        auto_token, auto_key = dispatch._mcp_key(uid, "claude", message["id"])
        other = users.ids["anna"]
        assert _rpc(client, auto_token, "task_create", title="Коллеге", assignee_ids=[other])["structuredContent"]["created"]
        assert _rpc(client, auto_token, "task_delete", id=third["id"], confirm=True)["isError"]
        db.conn.execute_query("UPDATE mcp_keys SET revoked_at = now() WHERE id = %s", (auto_key,))
    finally:
        permissions.set_mode(uid, "careful")
        db.conn.execute_query("UPDATE mcp_keys SET revoked_at = now() WHERE id = %s", (key_id,))
        _cleanup()


def test_forwarded_reaches_agent_and_chats_stay_closed(client, admin):
    try:
        _, token = _node(admin)
        _poll(client, token)
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')", (uid,))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        admin.post(f"/api/core/threads/{thread['id']}/messages", json={
            "id": uuid.uuid4().hex, "body": "Что решили?",
            "forwarded": [{"author": "Мария", "text": "Едем в Карелию 12-го", "at": "29 окт., 10:00", "files": []}]})
        run = _poll(client, token).json()["jobs"][0]
        assert "Мария" in run["prompt"] and "Едем в Карелию" in run["prompt"]
        opened = _rpc(client, run["mcp"]["token"], "open_in_shar", url="/chats?chat=1")
        assert opened["isError"]
        assert _rpc(client, run["mcp"]["token"], "open_in_shar", url="/office?kind=document&id=1")["structuredContent"]["opened"]
    finally:
        _cleanup()


def test_codex_image_request_stays_marked_during_text_progress(client, admin):
    import base64

    try:
        node, token = _node(admin)
        _poll(client, token, version="1.5.3")
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state, node_id) VALUES (%s, 'codex', 'ready', %s)", (uid, int(node["id"])))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        messages_url = f"/api/core/threads/{thread['id']}/messages"
        normal = admin.post(messages_url, json={"id": uuid.uuid4().hex, "body": "Сделай описание картинки"}).json()
        assert "imageRequested" not in normal["reply"]["props"]
        run = _poll(client, token, version="1.5.3").json()["jobs"][0]
        _events(client, token, run["id"], {"type": "done", "body": "Ярославль зимой"})

        sent = admin.post(messages_url, json={"id": uuid.uuid4().hex, "body": "Сгенери красивый вид Ярославля зимой"}).json()
        assert sent["reply"]["props"]["imageRequested"] is True
        run = _poll(client, token, version="1.5.3").json()["jobs"][0]
        _events(client, token, run["id"], {"type": "progress", "phase": "пишет", "body": "Сгенерирую зимний вид."})
        reply = admin.get(messages_url).json()["messages"][-1]
        assert reply["status"] == "working"
        assert reply["props"]["imageRequested"] is True and not reply["props"]["steps"]
        _events(client, token, run["id"],
                {"type": "attachment", "eventId": "winter-image", "name": "winter.png",
                 "data": base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode()},
                {"type": "done", "body": "Готово"})

        edit = admin.post(messages_url, json={"id": uuid.uuid4().hex, "body": "Сделай аналогичную летнюю"}).json()
        assert edit["reply"]["props"]["imageRequested"] is True
        run = _poll(client, token, version="1.5.3").json()["jobs"][0]
        _events(client, token, run["id"], {"type": "done", "body": "Готово"})
        # Та же фраза после текстового ответа не запускает анимацию.
        normal = admin.post(messages_url, json={"id": uuid.uuid4().hex, "body": "Сделай аналогичную летнюю"}).json()
        assert "imageRequested" not in normal["reply"]["props"]
        quoted = admin.post(messages_url, json={"id": uuid.uuid4().hex, "body": "Теперь летнюю", "replyTo": sent["reply"]["id"]}).json()
        assert quoted["reply"]["props"]["imageRequested"] is True
    finally:
        _cleanup()


def test_agent_images_attach_to_answer_and_land_in_agent_files(client, admin):
    """Картинку агент делает сам (своим средством) и отдаёт image_attach: файл — в загрузки, к ответу и в «Файлы → Агенты».
    Своего генератора у Шара нет: запасной image_generate через Gemini удалён."""
    import base64

    png = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode()
    try:
        node, token = _node(admin)
        _poll(client, token)
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state, node_id) VALUES (%s, 'claude', 'ready', %s)", (uid, int(node["id"])))
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "Нарисуй Кострому"}).json()
        run = _poll(client, token).json()["jobs"][0]
        gone = client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "image_generate", "arguments": {"prompt": "x"}}},
                           headers={"Authorization": f"Bearer {run['mcp']['token']}"}).json()
        assert "error" in gone or gone.get("result", {}).get("isError"), "image_generate больше нет"

        # image_attach кладёт картинку в «Файлы → Агенты» и в ответ; не-картинку и чужой адрес не берёт.
        own = _rpc(client, run["mcp"]["token"], "image_attach", base64=png, name="своя картинка")
        assert not own.get("isError"), own
        assert own["structuredContent"]["image"]["url"].startswith("/api/uploads/")
        assert _rpc(client, run["mcp"]["token"], "image_attach", base64=base64.b64encode(b"not an image").decode())["isError"]
        assert _rpc(client, run["mcp"]["token"], "image_attach", url="http://127.0.0.1:5432/x")["isError"]
        svg = b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
        drawn = _rpc(client, run["mcp"]["token"], "image_attach", base64=base64.b64encode(svg).decode(), name="тигр")
        assert not drawn.get("isError") and drawn["structuredContent"]["image"]["name"].endswith(".svg"), drawn
        evil = svg.replace(b"<circle", b"<script>alert(1)</script><circle")
        assert _rpc(client, run["mcp"]["token"], "image_attach", base64=base64.b64encode(evil).decode())["isError"]
        assert _rpc(client, run["mcp"]["token"], "image_attach", base64=base64.b64encode(svg.replace(b"<circle", b'<circle onload="x()"')).decode())["isError"]

        native = {"type": "attachment", "eventId": "run:image-1", "name": "картинка-gpt.png", "data": png}
        _events(client, token, run["id"], native)
        _events(client, token, run["id"], native)  # повтор доставки не создаёт вторую картинку
        reply = db.conn.fetch_one("SELECT props FROM core_messages WHERE id = %s", (sent["reply"]["id"],))
        assert len(reply["props"]["attachments"]) == 3
        assert reply["props"]["attachments"][2]["eventId"] == "run:image-1"
        assert "встроенным image_gen" in run["system"] if run["provider"] == "codex" else "image_attach" in run["system"] and "Gemini" not in run["system"]
    finally:
        _cleanup()


def test_company_passport_and_search(admin):
    """Паспорт компании — в начале каждого запуска; справочник не забивает «свежее»; поиск — с начала слова."""
    from app.modules.core_agents import memory

    uid = admin.get("/api/auth/session").json()["user"]["id"]
    try:
        memory.add_note(uid, "Юридические данные\n\nИНН 7708596369", ["о компании", "реквизиты"], "тест", shared=True)
        memory.add_note(uid, "Длинные маршруты по Карелии", ["о компании"], "тест", shared=True)
        memory.add_note(uid, "Паспорт компании\n\nТуроператор с 1995 года", ["о компании", "паспорт"], "тест", shared=True)
        memory.add_note(uid, "Свежая договорённость про отчёты", [], "тест", shared=True)
        ctx = memory.prompt_context(uid)
        assert "## О компании" in ctx and "Туроператор с 1995 года" in ctx
        fresh = ctx.split("## Свежее", 1)[1] if "## Свежее" in ctx else ""
        assert "Свежая договорённость" in fresh and "ИНН" not in fresh
        found = [n["text"] for n in memory.search_notes(uid, "ИНН")]
        assert len(found) == 1 and found[0].startswith("Юридические данные")  # «инн» не находит «длинные»
    finally:
        db.conn.execute_query("DELETE FROM core_notes WHERE actor = 'тест'")


def test_tours_catalog_search_and_tools(client, admin, monkeypatch):
    """Каталог туров: снимок с сайта (подменён), направления по географии, фильтры, инструменты агента."""
    from app.modules.core_agents import tours

    def hit(i, name, route, cities, *, own=False, days=3, kind="bus", razdel="po-rossii", sheets=()):
        return {"id": i, "tour_name": name, "route_name": route, "cities_names": cities, "tota": own, "duration_val2": days,
                "duration_type": "day", "type": kind, "razdel": razdel, "TopFilter_russia": 1, "tour_topics": [7], "currency": "RUB",
                "price": 10000, "tour_sheets": [{"day": d, "price": p, "free_places": f, "holiday": h, "can_by_online": True} for d, p, f, h in sheets]}

    hits = [hit(1, "Кострома и Плёс", "Кострома – Плёс", ["Кострома", "Плёс", "Костромская область"], own=True,
                sheets=[("2099-05-01", 21000, 5, "may_holidays"), ("2099-06-10", 19000, 0, None)]),
            hit(2, "Золотое кольцо", "Москва – Кострома – Ярославль", ["Кострома", "Ярославль", "Ярославская область", "Костромская область"],
                sheets=[("2099-05-02", 25000, 12, "may_holidays")]),
            hit(3, "Суздаль за день", "Суздаль", ["Суздаль", "Владимирская область"], days=1, kind="one_day_bus", razdel="odnodnevnye",
                sheets=[("2099-03-01", 4500, 30, None)])]
    hits += [hit(100 + i, f"Тур {i}", "Казань", ["Казань", "Татарстан"], sheets=[("2099-07-01", 30000, 3, None)]) for i in range(60)]

    def fake_get(url, params=None, **kwargs):
        class Res:
            text = json.dumps({"totalHits": len(hits), "totalPages": 1, "hits": hits} if "tour-search" in url else
                              {"topics": [{"id": "7", "name": "Авторские"}], "holidays": [{"id": "may_holidays", "name": "МАЙСКИЕ ПРАЗДНИКИ"}]})

            def raise_for_status(self):
                pass
        return Res()

    monkeypatch.setattr(tours.requests, "get", fake_get)
    db.conn.execute_query("DELETE FROM core_tours_snapshots")
    tours._cache["at"] = None
    try:
        over = tours.overview()  # снимка нет — забирается сразу
        assert over["tours"] == 63 and over["own"] == 1 and "МАЙСКИЕ ПРАЗДНИКИ" in over["holidays"]
        found = tours.search(direction="Кострома", segment="multi_day")
        assert {t["id"] for t in found["tours"]} == {1, 2}
        may = tours.search(holiday="майские", own=True)
        assert [t["id"] for t in may["tours"]] == [1] and may["tours"][0]["next"][0]["holiday"] == "МАЙСКИЕ ПРАЗДНИКИ"
        assert [t["id"] for t in tours.search(query="кострома", free_only=True, date_from="2099-06-01")["tours"]] == []
        card = tours.tour(1)
        assert card["own"] and card["direction"] == "Костромская область" and len(card["next"]) == 2
        assert tours.search(segment="one_day")["tours"][0]["direction"] == "Суздаль"

        # Инструменты агента — через MCP с ключом запуска.
        node, token = _node(admin)
        _poll(client, token)
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state, node_id) VALUES (%s, 'claude', 'ready', %s)", (uid, int(node["id"])))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "Что есть в Кострому?"})
        run = _poll(client, token).json()["jobs"][0]
        res = _rpc(client, run["mcp"]["token"], "tours_search", direction="Кострома", own=True)
        assert res["structuredContent"]["total"] == 1
        assert _rpc(client, run["mcp"]["token"], "tour_get", id=2)["structuredContent"]["sameDirection"]["total"] >= 1
        assert _rpc(client, run["mcp"]["token"], "tour_get", id=999)["isError"]
    finally:
        db.conn.execute_query("DELETE FROM core_tours_snapshots")
        tours._cache["at"] = None
        _cleanup()


def test_outdated_node_gets_no_gemini_or_gpt_and_learns_new_agent(client, admin):
    """Старая нода (оболочка у Gemini, токен ноды в окружении CLI) не получает задач GPT и Gemini; опрос сообщает
    отпечаток свежего агента — по нему нода обновляется сама."""
    try:
        _, token = _node(admin)
        old = client.post("/api/core/node/poll", json={"version": "1.0.0", "clis": {"gemini": "1"}, "wait": False},
                          headers={"Authorization": f"Bearer {token}"}).json()
        assert len(old["agent"]) == 16
        uid = admin.get("/api/auth/session").json()["user"]["id"]
        db.conn.execute_query("INSERT INTO core_accounts (user_id, provider, state) VALUES (%s, 'gemini', 'ready')", (uid,))
        thread = admin.post("/api/core/threads", json={}).json()["thread"]
        sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": "тест"}).json()
        res = client.post("/api/core/node/poll", json={"version": "1.0.0", "clis": {"gemini": "1"}, "wait": False},
                          headers={"Authorization": f"Bearer {token}"}).json()
        assert res["jobs"] == []
        reply = db.conn.fetch_one("SELECT status, body FROM core_messages WHERE id = %s", (sent["reply"]["id"],))
        assert reply["status"] == "failed" and "устарела" in reply["body"]
    finally:
        _cleanup()


def test_open_item_is_background_unless_request_points_at_it():
    """Агент не должен цепляться за открытый у человека файл, когда просьба про другое."""
    from app.modules.core_agents.dispatch import refers_to_screen

    for pointed in ("исправь опечатки здесь", "добавь в таблицу строку", "что в этом документе?", "посмотри", "сыграем тут",
                    "в документе пропущен абзац", "перепиши этот текст короче"):
        assert refers_to_screen(pointed), pointed
    for unrelated in ("как приготовить борщ", "напиши письмо клиенту про скидки", "создай документ про отпуск",
                      "какая погода завтра", "объясни что такое REST", "напомни завтра в 10"):
        assert not refers_to_screen(unrelated), unrelated


def test_work_kinds_prefers_named_material_and_ignores_background():
    from app.modules.core_agents.dispatch import work_kinds

    background = [{"kind": "note", "id": "1"}, {"kind": "task", "id": "2"}]
    assert work_kinds("как приготовить борщ", background) == []
    assert work_kinds("исправь документ", background) == ["document"]
    assert work_kinds("создай задачу", background) == ["task"]
    assert work_kinds("посмотри здесь", background) == ["note", "task"]


def test_memory_recall_dedupe_and_feedback_lessons(admin):
    """Обучение: память по теме просьбы сама попадает агенту, повторы не копятся, оценка ответа становится уроком."""
    from app.core.db import db as _db
    from app.modules.core_agents import memory

    uid = f"learn-{uuid.uuid4().hex[:6]}"
    try:
        a = memory.add_note(uid, "Отчёт по продажам Байкала отправлять Ирине до 12:00", ["отчёт"], "агент")
        b = memory.add_note(uid, "отчёт по продажам байкала отправлять ирине до 12:00", ["байкал"], "агент")
        assert b.get("duplicate") and b["id"] == a["id"]
        note = _db.conn.fetch_one("SELECT tags FROM core_notes WHERE id = %s", (int(a["id"]),))
        assert set(note["tags"]) == {"отчёт", "байкал"}
        memory.add_note(uid, "Бухгалтерия работает по вторникам", [], "агент")
        memory.write_skill(uid, "sales-report", "Как собрать отчёт по продажам туров за неделю", "1. Выгрузка\n2. Сводная", "агент")

        got = memory.recall(uid, "Собери отчёт по продажам на Байкал, пожалуйста")
        assert "Ирине до 12:00" in got and "sales-report" in got and "Бухгалтерия" not in got
        assert memory.recall(uid, "какая погода завтра") == ""

        # Оценки: 👎 с причиной — поправка в профиле и в памяти; без причины — ничего; 👍 — «что получается хорошо».
        memory.learn_from_feedback(uid, "Напиши письмо клиенту про скидку", -1, "слишком официально, на «ты» с клиентами")
        memory.learn_from_feedback(uid, "Напиши письмо", -1, "")
        memory.learn_from_feedback(uid, "Составь сводку по задачам недели", 1)
        profile = memory.profile(uid)
        assert "слишком официально" in profile and "Поправки" in profile and "Составь сводку по задачам недели" in profile
        assert any("слишком официально" in n["text"] for n in memory.search_notes(uid, tag="поправка"))
        assert "Напиши письмо»" not in profile.split("Что получается хорошо")[0].replace("Напиши письмо клиенту", "")

        # Раздел не растёт бесконечно: остаются FEEDBACK_KEEP свежих пунктов.
        for n in range(memory.FEEDBACK_KEEP + 4):
            memory.learn_from_feedback(uid, f"Запрос номер {n} про отпуска", -1, f"причина номер {n}")
        section = memory.profile(uid).split("## Поправки: что было не так в ответах")[1].split("\n## ")[0]
        assert section.count("\n- ") == memory.FEEDBACK_KEEP and "причина номер 11" in section and "причина номер 0" not in section
    finally:
        _db.conn.execute_query("DELETE FROM core_notes WHERE user_id = %s", (uid,))
        _db.conn.execute_query("DELETE FROM core_skills WHERE user_id = %s", (uid,))
        _db.conn.execute_query("DELETE FROM core_profiles WHERE user_id = %s", (uid,))


def test_reply_feedback_endpoint(client, admin):
    """👍/👎 под ответом агента сохраняется в сообщении и учит; чужое сообщение — 404."""
    from app.core.db import db as _db
    from app.modules.core_agents import memory

    thread = admin.post("/api/core/threads", json={}).json()["thread"]
    user_id = _db.conn.fetch_one("SELECT user_id FROM core_threads WHERE id = %s", (thread["id"],))["user_id"]
    ask_id, reply_id = uuid.uuid4().hex, uuid.uuid4().hex
    _db.conn.execute_query("INSERT INTO core_messages (id, thread_id, user_id, role, actor, body, status) VALUES (%s, %s, %s, 'user', 'Я', 'Сделай рассылку для школ', 'done')",
                           (ask_id, thread["id"], user_id))
    _db.conn.execute_query("INSERT INTO core_messages (id, thread_id, user_id, role, actor, body, status) VALUES (%s, %s, %s, 'agent', 'Claude', 'Готово', 'done')",
                           (reply_id, thread["id"], user_id))
    try:
        r = admin.post(f"/api/core/messages/{reply_id}/feedback", json={"rating": -1, "reason": "слишком длинно, нужно в три строки"})
        assert r.status_code == 200, r.text
        assert r.json()["message"]["props"]["feedback"]["rating"] == -1
        assert "слишком длинно" in memory.profile(user_id)
        assert admin.post(f"/api/core/messages/{reply_id}/feedback", json={"rating": 0}).json()["message"]["props"].get("feedback") is None
        assert admin.post(f"/api/core/messages/{uuid.uuid4().hex}/feedback", json={"rating": 1}).status_code == 404
    finally:
        _db.conn.execute_query("DELETE FROM core_messages WHERE thread_id = %s", (thread["id"],))
        _db.conn.execute_query("DELETE FROM core_notes WHERE user_id = %s AND actor = 'оценка'", (user_id,))


def test_limits_merge_per_window_and_model_family(admin):
    """Окна лимита сливаются по типу: ответ Sonnet не стирает недельное окно Opus (использование — по модели)."""
    from app.core.db import db as _db
    from app.modules.core_agents import store

    uid = f"lim-{uuid.uuid4().hex[:6]}"
    try:
        store.save_account(uid, "claude", state="ready", account="x@y.z", models=[{"id": "claude-opus-4-5", "label": "Opus"}], model="claude-opus-4-5")
        store.merge_limits(uid, "claude", [{"type": "five_hour", "used": 10, "resetsAt": 1, "status": "ok", "family": "opus"},
                                           {"type": "seven_day_opus", "used": 55, "resetsAt": 2, "status": "ok", "family": "opus"}])
        store.merge_limits(uid, "claude", [{"type": "five_hour", "used": 12, "resetsAt": 1, "status": "ok", "family": "sonnet"},
                                           {"type": "seven_day_sonnet", "used": 7, "resetsAt": 3, "status": "ok", "family": "sonnet"}])
        row = _db.conn.fetch_one("SELECT limits FROM core_accounts WHERE user_id = %s AND provider = 'claude'", (uid,))
        by_type = {l["type"]: l for l in row["limits"]}
        assert set(by_type) == {"five_hour", "seven_day_opus", "seven_day_sonnet"}
        assert by_type["five_hour"]["used"] == 12 and by_type["seven_day_opus"]["used"] == 55 and by_type["seven_day_sonnet"]["family"] == "sonnet"
        assert all(l["at"] > 0 for l in row["limits"])
    finally:
        _db.conn.execute_query("DELETE FROM core_accounts WHERE user_id = %s", (uid,))


def test_warm_process_key_is_minted_rebound_per_message_and_revoked(client, admin, users):
    """Тёплый процесс Claude: один ключ MCP на процесс. Нода берёт его, на каждое сообщение продлевает и привязывает к новому ответу,
    а закрывшийся процесс отзывает. Чужая нода и чужие ключи недоступны; нода без caps получает ключ в задаче, как раньше."""
    from app.core.db import db as _db
    from app.modules.core_agents import store

    try:
        node, token = _node(admin)
        _, other = _node(admin)
        admin_id = users.ids["admin"]
        store.save_account(admin_id, "claude", state="ready", account="me@example.com", node_id=node["id"],
                           models=[{"id": "claude-sonnet-5-5", "label": "Sonnet"}], model="claude-sonnet-5-5")
        thread = admin.post("/api/core/threads", json={}).json()["thread"]

        def send(text, caps):
            _poll(client, token, caps=caps, clis={"claude": "2"})
            sent = admin.post(f"/api/core/threads/{thread['id']}/messages", json={"id": uuid.uuid4().hex, "body": text, "model": "claude"}).json()
            return sent["reply"]["id"], _poll(client, token, caps=caps).json()["jobs"][0]

        # Нода без caps — всё по-старому: токен в задаче.
        old_reply, old_job = send("раз", [])
        assert old_job["mcp"]["token"].startswith("shar_mcp_") and "lazy" not in old_job["mcp"]
        _events(client, token, old_job["id"], {"type": "done", "body": "ок"})

        # Нода с caps: ключа в задаче нет, есть признак lazy и ключ правил/свежее для сообщения.
        first_reply, first = send("два", ["warm"])
        assert first["mcp"].get("lazy") is True and "token" not in first["mcp"]
        assert first["systemKey"] and "режим разрешений" in first["volatile"]
        auth = {"Authorization": f"Bearer {token}"}
        minted = client.post(f"/api/core/node/jobs/{first['id']}/mcp-key", json={}, headers=auth)
        assert minted.status_code == 200, minted.text
        key_id, mcp_token = minted.json()["keyId"], minted.json()["token"]
        mcp = lambda: client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}, headers={"Authorization": f"Bearer {mcp_token}"})  # noqa: E731
        assert mcp().status_code == 200
        scope = _db.conn.fetch_one("SELECT scope FROM mcp_keys WHERE id = %s", (key_id,))["scope"]
        assert scope["job"] == first_reply and scope["warm"] is True

        # Следующее сообщение: тот же ключ, привязан уже к новому ответу, срок продлён.
        _events(client, token, first["id"], {"type": "done", "body": "ок"})
        second_reply, second = send("три", ["warm"])
        again = client.post(f"/api/core/node/jobs/{second['id']}/mcp-key", json={"keyId": key_id}, headers=auth)
        assert again.status_code == 200 and again.json() == {"keyId": key_id}
        assert _db.conn.fetch_one("SELECT scope FROM mcp_keys WHERE id = %s", (key_id,))["scope"]["job"] == second_reply
        assert mcp().status_code == 200

        # Чужая нода ключ не продлит и не отзовёт; неизвестный ключ — 410 («поднимай процесс заново»).
        assert client.post(f"/api/core/node/jobs/{second['id']}/mcp-key", json={"keyId": key_id}, headers={"Authorization": f"Bearer {other}"}).status_code == 404
        client.post(f"/api/core/node/keys/{key_id}/revoke", json={}, headers={"Authorization": f"Bearer {other}"})
        assert mcp().status_code == 200
        assert client.post(f"/api/core/node/jobs/{second['id']}/mcp-key", json={"keyId": 999999}, headers=auth).status_code == 410

        # Процесс закрылся — нода отозвала ключ.
        assert client.post(f"/api/core/node/keys/{key_id}/revoke", json={}, headers=auth).status_code == 200
        assert mcp().status_code == 401
        assert client.post(f"/api/core/node/jobs/{second['id']}/mcp-key", json={"keyId": key_id}, headers=auth).status_code == 410
    finally:
        _db.conn.execute_query("DELETE FROM core_accounts WHERE provider = 'claude' AND account = 'me@example.com'")
        _cleanup()


def test_long_poll_wakes_on_new_job(client, admin, users, monkeypatch):
    """Нода в долгом опросе получает задачу сразу по событию, а не на следующем шаге POLL_STEP."""
    import threading
    import time

    from app.modules.core_agents import node as core_node
    from app.modules.core_agents import store

    monkeypatch.setattr(core_node, "POLL_STEP", 5.0)  # без пробуждения опрос заметил бы задачу только через 5 с
    created = admin.post("/api/core/nodes", json={"name": "wake-test"}).json()
    headers = {"Authorization": f"Bearer {created['token']}"}
    body = {"version": "1.2.4", "clis": {"gemini": "1"}, "wait": True, "slots": 1}
    result: dict = {}

    def poll():
        started = time.monotonic()
        result["jobs"] = client.post("/api/core/node/poll", json=body, headers=headers).json()["jobs"]
        result["took"] = time.monotonic() - started

    try:
        thread = threading.Thread(target=poll)
        thread.start()
        time.sleep(0.8)  # опрос уже висит
        queued_at = time.monotonic()
        store.enqueue("check", users.ids["admin"], "gemini", node_id=int(created["node"]["id"]))
        thread.join(timeout=6)
        assert result.get("jobs"), result
        assert time.monotonic() - queued_at < 1.5, f"опрос не проснулся по событию: {result}"
    finally:
        from app.core.db import db

        db.conn.execute_query("DELETE FROM core_jobs; DELETE FROM core_nodes;")


def test_agent_system_prompt_formats_without_extra_braces():
    """Памятка в SYSTEM не должна содержать неэкранированных фигурных скобок: иначе .format() падает и агент не стартует."""
    from app.modules.core_agents import dispatch

    text = dispatch.SYSTEM.format(company="Компания", name="Анна", position="", now="сейчас", image_rule="", mode="обычный", memory="")
    assert "Заливка ячеек" in text
