"""Папки задач: открыть людям (view/edit) и история версий текста задачи."""

from __future__ import annotations


def _folder(owner, name="Папка") -> str:
    r = owner.post("/api/todos", json={"type": "list", "name": name, "color": "#3b82f6"})
    assert r.status_code in (200, 201), r.text
    return r.json()["id"]


def _task(owner, uid, list_id, title="Задача", **extra) -> str:
    r = owner.post("/api/todos", json={"type": "todo", "title": title, "listId": list_id, "assignedToId": uid, "assignedToIds": [uid], **extra})
    assert r.status_code in (200, 201), r.text
    return r.json()["id"]


def _ids(client) -> set[str]:
    return {t["id"] for t in client.get("/api/todos").json()["todos"]}


def test_shared_folder_shows_tasks_and_follows_level(users, anna, boris, clara):
    folder = _folder(anna)
    task = _task(anna, users.ids["anna"], folder, "Общая")
    assert task not in _ids(boris)  # пока не открыта — чужая задача не видна

    r = anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "view"}]})
    assert r.status_code == 200, r.text
    data = boris.get("/api/todos").json()
    assert task in {t["id"] for t in data["todos"]}
    assert folder in {l["id"] for l in data["lists"]}
    assert task not in _ids(clara)

    # только просмотр: ни править, ни добавлять
    assert boris.put("/api/todos", json={"id": task, "type": "todo", "title": "Взлом"}).status_code == 403
    assert boris.post("/api/todos", json={"type": "todo", "title": "Своя", "listId": folder}).status_code == 403

    anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "edit"}]})
    assert boris.put("/api/todos", json={"id": task, "type": "todo", "title": "Правка"}).status_code == 200
    own = _task(boris, users.ids["boris"], folder, "Задача Бориса")
    assert own in _ids(anna) or own in _ids(boris)

    # закрыли доступ — снова не видно
    anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": []})
    assert task not in _ids(boris)


def test_shared_folder_gets_new_badge_and_notification(users, anna, boris):
    """Папку открыли — у получателя она «Новое» и в «Уведомлениях», пока он её не откроет."""
    from app.core.db import db
    from app.modules.todos import seen

    seen.new_since()
    folder = _folder(anna, "Возвраты")
    r = anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "edit"}]})
    assert r.status_code == 200, r.text

    boris_lists = {str(l["id"]): l for l in boris.get("/api/todos").json()["lists"]}
    anna_lists = {str(l["id"]): l for l in anna.get("/api/todos").json()["lists"]}
    assert boris_lists[str(folder)].get("isNew") is True
    assert anna_lists[str(folder)].get("isNew") is False

    def folder_notices():
        rows = db.conn.fetch_all(
            "SELECT * FROM messages WHERE chat_id = %s AND notification_type = 'task_folder_access' ORDER BY created_at DESC",
            (f"notifications-{users.ids['boris']}",),
        ) or []
        return [m for m in rows if str((m.get("metadata") or {}).get("linkedTaskListId")) == str(folder)]

    share_notices = folder_notices()
    assert len(share_notices) == 1
    assert "Доступ к папке задач" in share_notices[0]["content"] and "Возвраты" in share_notices[0]["content"]
    meta = share_notices[0].get("metadata") or {}
    assert str(meta.get("linkedTaskListId")) == str(folder)

    # Повторное сохранение тех же доступов не шлёт уведомление заново.
    anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "edit"}]})
    assert len(folder_notices()) == 1

    # Открыл папку — метка снимается (и больше не возвращается после перечитывания).
    assert boris.post(f"/api/todos/lists/{folder}/seen").status_code == 200
    assert {str(l["id"]): l for l in boris.get("/api/todos").json()["lists"]}[str(folder)].get("isNew") is False


def test_only_owner_manages_shares(users, anna, boris):
    folder = _folder(anna, "Только моя")
    assert boris.get(f"/api/todos/lists/{folder}/shares").status_code == 403
    assert boris.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "edit"}]}).status_code == 403
    # владелец не может «поделиться сам с собой», неизвестные люди игнорируются
    r = anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["anna"]}, {"userId": "нет-такого"}]})
    assert r.status_code == 200 and r.json()["shares"] == []


def test_delete_folder_drops_shares(users, anna, boris):
    from app.core.db import db

    folder = _folder(anna, "Удаляемая")
    anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "edit"}]})
    assert anna.delete(f"/api/todos?id={folder}&type=list").status_code == 200
    assert db.conn.fetch_one("SELECT 1 FROM todo_list_shares WHERE list_id = %s", (folder,)) is None


def test_versions_merge_restore_and_access(users, anna, boris):
    task = _task(anna, users.ids["anna"], None, "Версии")
    anna.put("/api/todos", json={"id": task, "type": "todo", "title": "Версии", "metadata": {"md": "первый текст"}})
    anna.put("/api/todos", json={"id": task, "type": "todo", "title": "Версии", "metadata": {"md": "первый текст, дополнен"}})
    versions = anna.get(f"/api/todos/{task}/versions").json()["versions"]
    assert len(versions) == 1  # правки подряд одного автора слиты в одну версию
    assert anna.post(f"/api/todos/{task}/versions", json={"label": "Черновик"}).status_code == 201
    anna.put("/api/todos", json={"id": task, "type": "todo", "title": "Версии", "metadata": {"md": "второй текст"}})
    listed = anna.get(f"/api/todos/{task}/versions").json()["versions"]
    assert [v["label"] for v in listed][:2] == ["", "Черновик"]
    draft = next(v for v in listed if v["label"] == "Черновик")
    got = anna.get(f"/api/todos/{task}/versions/{draft['id']}").json()
    assert got["md"] == "первый текст, дополнен"
    restored = anna.post(f"/api/todos/{task}/versions/{draft['id']}/restore").json()
    assert restored["md"] == "первый текст, дополнен"
    assert any(v["label"] == "Перед восстановлением" for v in anna.get(f"/api/todos/{task}/versions").json()["versions"])
    assert boris.get(f"/api/todos/{task}/versions").status_code == 403


def test_drag_into_folder_and_reorder_persist(users, anna):
    """Перетаскивание в «Задачах»: перенос в папку и ручной порядок сохраняются и видны при перечитывании."""
    folder = _folder(anna, "Перенос")
    a = anna.post("/api/todos", json={"type": "todo", "title": "Первая"}).json()["id"]
    b = anna.post("/api/todos", json={"type": "todo", "title": "Вторая"}).json()["id"]
    assert anna.put("/api/todos", json={"id": a, "type": "todo", "listId": folder}).status_code == 200
    assert anna.put("/api/todos", json={"id": a, "type": "todo", "taskOrder": 2048}).status_code == 200
    assert anna.put("/api/todos", json={"id": b, "type": "todo", "taskOrder": 1024}).status_code == 200
    got = {str(t["id"]): t for t in anna.get("/api/todos").json()["todos"]}
    assert str(got[a]["listId"]) == str(folder) and got[a]["taskOrder"] == 2048 and got[b]["taskOrder"] == 1024


def test_long_title_is_trimmed_not_500(anna):
    """Задача из длинного текста без переносов: заголовок обрезается, задача создаётся и правится."""
    long = "слово " * 80
    r = anna.post("/api/todos", json={"type": "todo", "title": long})
    assert r.status_code in (200, 201), r.text
    tid = r.json()["id"]
    assert len(r.json()["title"]) <= 255 and r.json()["title"].endswith("…")
    assert anna.put("/api/todos", json={"id": tid, "type": "todo", "title": long + "ещё"}).status_code == 200


def test_view_folder_keeps_level_when_listed_twice(users, anna, boris):
    """Папка «на просмотр», где у человека есть своя задача, приходит и обычным списком — уровень доступа всё равно
    виден (иначе клиент давал завести в ней задачу, а сервер отказывал 403)."""
    folder = _folder(anna, "Только смотреть")
    anna.post("/api/todos", json={"type": "todo", "title": "Борису", "listId": folder, "assignedToId": users.ids["boris"], "assignedToIds": [users.ids["boris"]]})
    assert anna.put(f"/api/todos/lists/{folder}/shares", json={"shares": [{"userId": users.ids["boris"], "level": "view"}]}).status_code == 200
    lists = {str(l["id"]): l for l in boris.get("/api/todos").json()["lists"]}
    assert lists[str(folder)].get("sharedLevel") == "view"
    r = boris.post("/api/todos", json={"type": "todo", "title": "Своя", "listId": folder})
    assert r.status_code == 403 and "просмотр" in r.json()["detail"]
