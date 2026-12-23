"""Маршруты задач: шаблоны у папки, прохождение этапов одним делом, поля и уведомления."""

from __future__ import annotations

import uuid

import pytest


def _folder(owner, uid: str, name="Возвраты") -> str:
    r = owner.post("/api/todos", json={"type": "list", "name": name, "color": "#3b82f6", "allowedUsers": [uid]})
    assert r.status_code in (200, 201), r.text
    return str(r.json()["id"])


def _task(owner, uid, list_id, title="Возврат клиенту") -> str:
    r = owner.post("/api/todos", json={
        "type": "todo", "title": title, "listId": list_id,
        "assignedToId": uid, "assignedToIds": [uid],
    })
    assert r.status_code in (200, 201), r.text
    return str(r.json()["id"])


def _notices(uid: str, task_id: str, kind: str | None = None) -> list[dict]:
    from app.core.db import db

    rows = db.conn.fetch_all(
        "SELECT content, notification_type, metadata FROM messages WHERE chat_id = %s ORDER BY created_at",
        (f"notifications-{uid}",),
    ) or []
    out = []
    for row in rows:
        meta = row.get("metadata") or {}
        if str(meta.get("linkedTaskId")) != str(task_id):
            continue
        if kind and row.get("notification_type") != kind:
            continue
        out.append(dict(row))
    return out


def _task_row(task_id: str) -> dict:
    from app.core.db import db

    return dict(db.get_task(task_id) or {})


def _route(task_id: str) -> dict:
    return (_task_row(task_id).get("metadata") or {}).get("route") or {}


@pytest.fixture()
def refund_route(users, anna):
    folder = _folder(anna, users.ids["anna"], f"Возвраты {uuid.uuid4().hex[:5]}")
    steps = [
        {
            "id": "s1", "title": "Заявление принято", "assigneeId": users.ids["anna"],
            "instructions": "Проверить заявление и сумму",
            "fields": [],
            "actions": [{"id": "a1", "label": "Передать Диденко", "nextStepId": "s2", "tone": "primary"}],
        },
        {
            "id": "s2", "title": "Возврат у Диденко", "assigneeId": users.ids["boris"],
            "fields": [{
                "id": "agreed", "label": "Документ согласован", "type": "checkbox",
                "triggerNotify": [users.ids["anna"]], "triggerMessage": "Документ согласован — сформируйте чек",
            }],
            "actions": [
                {"id": "a2", "label": "Возврат сделан", "nextStepId": "s4", "tone": "primary"},
                {"id": "a3", "label": "Нет полномочий — передать Антону", "nextStepId": "s3", "tone": "default"},
            ],
        },
        {
            "id": "s3", "title": "Возврат у Антона", "assigneeId": users.ids["clara"],
            "fields": [{"id": "exec_date", "label": "Дата исполнения", "type": "date", "required": True}],
            "actions": [{"id": "a4", "label": "Возврат выполнен", "nextStepId": "s4", "tone": "primary"}],
        },
        {
            "id": "s4", "title": "Чек на возврат", "assigneeId": users.ids["anna"],
            "fields": [{"id": "receipt", "label": "Чек сформирован", "type": "checkbox", "required": True}],
            "actions": [{"id": "a5", "label": "Готово", "nextStepId": None, "tone": "primary"}],
        },
    ]
    created = anna.post(f"/api/todos/lists/{folder}/routes", json={
        "name": "Возврат клиенту", "description": "От заявления до чека", "steps": steps,
    })
    assert created.status_code == 201, created.text
    tpl = created.json()
    task = _task(anna, users.ids["anna"], folder, f"Возврат Иванова {uuid.uuid4().hex[:4]}")
    return {"folder": folder, "template": tpl, "task": task}


def test_route_template_crud_and_access(users, anna, boris):
    folder = _folder(anna, users.ids["anna"], f"Маршруты {uuid.uuid4().hex[:5]}")
    steps = [{
        "title": "Первый этап", "actions": [{"label": "Завершить", "nextStepId": None, "tone": "primary"}],
        "fields": [{"label": "Комментарий", "type": "text"}],
    }]
    created = anna.post(f"/api/todos/lists/{folder}/routes", json={"name": "Тест", "steps": steps})
    assert created.status_code == 201, created.text
    tpl = created.json()
    assert tpl["listId"] == folder and tpl["name"] == "Тест"
    assert tpl["steps"][0]["title"] == "Первый этап" and tpl["steps"][0]["id"]
    assert tpl["steps"][0]["actions"][0]["id"] and tpl["steps"][0]["fields"][0]["id"]

    # Чужой папке — 404; после открытия доступа список виден, но управлять может только создатель.
    assert boris.get(f"/api/todos/lists/{folder}/routes").status_code == 404
    anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "view"}]})
    listed = boris.get(f"/api/todos/lists/{folder}/routes")
    assert listed.status_code == 200 and [t["id"] for t in listed.json()["templates"]] == [tpl["id"]]
    assert boris.post(f"/api/todos/lists/{folder}/routes", json={"name": "Чужой", "steps": steps}).status_code == 403
    assert boris.put(f"/api/todos/lists/{folder}/routes/{tpl['id']}", json={"name": "Чужой", "steps": steps}).status_code == 403
    assert boris.delete(f"/api/todos/lists/{folder}/routes/{tpl['id']}").status_code == 403

    updated_steps = [{
        "id": "s1", "title": "Приём", "actions": [{"id": "a1", "label": "Далее", "nextStepId": "s2"}],
    }, {
        "id": "s2", "title": "Выдача", "actions": [{"id": "a2", "label": "Завершить", "nextStepId": None}],
    }]
    upd = anna.put(f"/api/todos/lists/{folder}/routes/{tpl['id']}", json={"name": "Тест 2", "steps": updated_steps})
    assert upd.status_code == 200 and upd.json()["name"] == "Тест 2" and len(upd.json()["steps"]) == 2
    # Проверки шаблона.
    assert anna.post(f"/api/todos/lists/{folder}/routes", json={"name": "Пусто", "steps": []}).status_code == 400
    bad = [{"id": "s1", "title": "Один", "actions": [{"id": "a1", "label": "Куда-то", "nextStepId": "nope"}]}]
    assert anna.post(f"/api/todos/lists/{folder}/routes", json={"name": "Кривой", "steps": bad}).status_code == 400
    assert anna.post(f"/api/todos/lists/{folder}/routes", json={"name": "", "steps": updated_steps}).status_code == 400
    assert anna.delete(f"/api/todos/lists/{folder}/routes/{tpl['id']}").status_code == 200
    assert anna.get(f"/api/todos/lists/{folder}/routes").json()["templates"] == []


def test_route_refund_flow_branch_fields_triggers_and_notices(users, anna, boris, clara, refund_route):
    folder, template, task_id = refund_route["folder"], refund_route["template"], refund_route["task"]
    a, b, c = users.ids["anna"], users.ids["boris"], users.ids["clara"]

    # Запуск маршрута: задача сразу уходит первому ответственному, получает статус «в работе».
    applied = anna.post(f"/api/todos/{task_id}/route", json={"templateId": template["id"]})
    assert applied.status_code == 200, applied.text
    task = applied.json()
    route = task["metadata"]["route"]
    assert route["name"] == "Возврат клиенту" and route["stepId"] == "s1" and len(route["steps"]) == 4
    assert task["assignedToIds"] == [a] and task["status"] == "in-progress"
    assert len(route["history"]) == 1 and route["history"][0]["actionLabel"] == "Триггер запущен"
    assert not _notices(a, task_id, "task_route_step")  # себя о старте не уведомляем
    assert anna.post(f"/api/todos/{task_id}/route", json={"templateId": template["id"]}).status_code == 400

    # Шаг 1 → 2: действие первого этапа, исполнитель становится Диденко и получает уведомление.
    moved = anna.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a1"})
    assert moved.status_code == 200, moved.text
    task = moved.json()
    assert task["metadata"]["route"]["stepId"] == "s2" and task["assignedToIds"] == [b]
    step_notices = _notices(b, task_id, "task_route_step")
    assert len(step_notices) == 1 and "Вам передан этап «Возврат у Диденко»" in step_notices[0]["content"]

    # Чужой сотрудник (не исполнитель этапа, не автор) действие выполнить не может.
    assert clara.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a3"}).status_code == 403
    # Действие не с текущего этапа — понятная ошибка.
    assert boris.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a1"}).status_code == 400

    # Чекбокс-триггер: отметил Диденко — Кате пришло уведомление, повторно не дублируется.
    saved = boris.put(f"/api/todos/{task_id}/route/values", json={"values": {"agreed": True}})
    assert saved.status_code == 200, saved.text
    assert saved.json()["metadata"]["route"]["values"]["agreed"] is True
    trig = _notices(a, task_id, "task_route_trigger")
    assert len(trig) == 1
    assert "Документ согласован — сформируйте чек" in trig[0]["content"] and "Возврат у Диденко" not in trig[0]["content"]
    assert boris.put(f"/api/todos/{task_id}/route/values", json={"values": {"agreed": True}}).status_code == 200
    assert len(_notices(a, task_id, "task_route_trigger")) == 1

    # Обычное автосохранение текста задачи со старой копией metadata не откатывает маршрут.
    stale = boris.put("/api/todos", json={
        "id": task_id, "type": "todo", "title": "Возврат Иванова (уточнён)",
        "metadata": {"md": "Заявление приложено", "route": {"stepId": "s1", "steps": [], "name": "старое"}},
    })
    assert stale.status_code == 200, stale.text
    assert stale.json()["metadata"]["route"]["stepId"] == "s2"

    # Ветка «нет полномочий» → этап Антона; обязательное поле не даёт завершить этап пустым.
    to_anton = boris.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a3", "comment": "Нужны полномочия"})
    assert to_anton.status_code == 200, to_anton.text
    task = to_anton.json()
    assert task["metadata"]["route"]["stepId"] == "s3" and task["assignedToIds"] == [c]
    assert task["metadata"]["route"]["history"][-1]["comment"] == "Нужны полномочия"
    assert len(_notices(c, task_id, "task_route_step")) == 1
    missing = clara.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a4"})
    assert missing.status_code == 400 and "Дата исполнения" in missing.json()["detail"]
    done_refund = clara.post(f"/api/todos/{task_id}/route/action", json={
        "actionId": "a4", "values": {"exec_date": "2026-12-23"},
    })
    assert done_refund.status_code == 200, done_refund.text
    task = done_refund.json()
    assert task["metadata"]["route"]["stepId"] == "s4" and task["assignedToIds"] == [a]
    assert task["metadata"]["route"]["values"]["exec_date"] == "2026-12-23"
    # Катя получила этап «Чек на возврат» — отбивка после возврата Антона.
    kate_steps = _notices(a, task_id, "task_route_step")
    assert len(kate_steps) == 1 and "Вам передан этап «Чек на возврат»" in kate_steps[0]["content"]

    # Финальный этап: без чека не закрыть, с чеком маршрут завершается и задача становится выполненной.
    assert anna.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a5"}).status_code == 400
    finished = anna.post(f"/api/todos/{task_id}/route/action", json={
        "actionId": "a5", "values": {"receipt": True},
    })
    assert finished.status_code == 200, finished.text
    task = finished.json()
    route = task["metadata"]["route"]
    assert route["completed"] is True and route["completedAt"]
    assert task["completed"] is True and task["isCompleted"] is True and task["status"] == "completed"
    assert [h["actionLabel"] for h in route["history"]] == [
        "Триггер запущен", "Передать Диденко", "Нет полномочий — передать Антону", "Возврат выполнен", "Готово",
    ]
    assert route["history"][-1]["toStepTitle"] is None and route["history"][-1]["fromStepTitle"] == "Чек на возврат"
    # О завершении узнали остальные участники маршрута (Диденко и Антон), но не тот, кто завершил.
    done_b = _notices(b, task_id, "task_route_done")
    done_c = _notices(c, task_id, "task_route_done")
    assert len(done_b) == 1 and "Триггер «Возврат клиенту» завершён" in done_b[0]["content"]
    assert len(done_c) == 1 and not _notices(a, task_id, "task_route_done")
    # После завершения действия недоступны.
    assert anna.post(f"/api/todos/{task_id}/route/action", json={"actionId": "a5"}).status_code == 400

    # Снять маршрут может автор; исполнитель — нет.
    assert boris.delete(f"/api/todos/{task_id}/route").status_code == 403
    removed = anna.delete(f"/api/todos/{task_id}/route")
    assert removed.status_code == 200 and "route" not in (removed.json().get("metadata") or {})
    assert _route(task_id) == {}


def test_route_apply_requires_same_folder_and_write_access(users, anna, boris, clara):
    folder_a = _folder(anna, users.ids["anna"], f"Папка A {uuid.uuid4().hex[:5]}")
    folder_b = _folder(anna, users.ids["anna"], f"Папка B {uuid.uuid4().hex[:5]}")
    steps = [{"id": "s1", "title": "Этап", "actions": [{"id": "a1", "label": "Завершить", "nextStepId": None}]}]
    template = anna.post(f"/api/todos/lists/{folder_a}/routes", json={"name": "Маршрут A", "steps": steps}).json()

    task_other = _task(anna, users.ids["anna"], folder_b)
    wrong = anna.post(f"/api/todos/{task_other}/route", json={"templateId": template["id"]})
    assert wrong.status_code == 404
    task_bare = anna.post("/api/todos", json={"type": "todo", "title": "Без папки"}).json()["id"]
    bare = anna.post(f"/api/todos/{task_bare}/route", json={"templateId": template["id"]})
    assert bare.status_code == 400

    # Папка открыта только на просмотр: чужой не может запустить маршрут или менять значения.
    task = _task(anna, users.ids["anna"], folder_a)
    anna.put(f"/api/todos/lists/{folder_a}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "view"}]})
    assert boris.post(f"/api/todos/{task}/route", json={"templateId": template["id"]}).status_code == 403
    applied = anna.post(f"/api/todos/{task}/route", json={"templateId": template["id"]})
    assert applied.status_code == 200, applied.text
    assert boris.put(f"/api/todos/{task}/route/values", json={"values": {}}).status_code == 403
    assert clara.post(f"/api/todos/{task}/route", json={"templateId": template["id"]}).status_code == 403


def test_route_action_after_completion_and_unassigned_step(users, anna):
    folder = _folder(anna, users.ids["anna"], f"Без ответственного {uuid.uuid4().hex[:5]}")
    steps = [{
        "id": "s1", "title": "Общий этап", "assigneeId": None,
        "fields": [{"id": "txt", "label": "Что сделано", "type": "text", "required": True}],
        "actions": [{"id": "a1", "label": "Готово", "nextStepId": None, "tone": "primary"}],
    }]
    tpl = anna.post(f"/api/todos/lists/{folder}/routes", json={"name": "Общий", "steps": steps}).json()
    task = _task(anna, users.ids["anna"], folder)
    applied = anna.post(f"/api/todos/{task}/route", json={"templateId": tpl["id"]}).json()
    assert applied["metadata"]["route"]["stepId"] == "s1"
    missing = anna.post(f"/api/todos/{task}/route/action", json={"actionId": "a1"})
    assert missing.status_code == 400 and "Что сделано" in missing.json()["detail"]
    done = anna.post(f"/api/todos/{task}/route/action", json={"actionId": "a1", "values": {"txt": "Сделано"}})
    assert done.status_code == 200 and done.json()["metadata"]["route"]["completed"] is True
    # Шаблон изменили после запуска — копия в задаче не меняется.
    upd_steps = [{"id": "s1", "title": "Новое имя", "actions": [{"id": "a1", "label": "Ок", "nextStepId": None}]}]
    assert anna.put(f"/api/todos/lists/{folder}/routes/{tpl['id']}", json={"name": "Общий 2", "steps": upd_steps}).status_code == 200
    assert anna.get("/api/todos", params={"taskId": task}).json()["todos"][0]["metadata"]["route"]["steps"][0]["title"] == "Общий этап"
