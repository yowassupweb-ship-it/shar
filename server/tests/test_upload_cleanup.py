"""Реестр загрузок и уборка «сирот»: чужие и попавшие в сообщение файлы не удаляются."""

from __future__ import annotations

from urllib.parse import urlparse

import pytest


@pytest.fixture()
def private_chat(users, anna):
    # Групповой чат с уникальным названием: личный чат той же пары API может вернуть
    # уже существующий, и тогда тест увидит чужие сообщения.
    import uuid

    r = anna.post("/api/chats", json={
        "participantIds": [users.ids["boris"]], "isGroup": True, "title": f"upload-{uuid.uuid4().hex[:8]}",
    })
    assert r.status_code == 200, r.text
    return r.json()["id"]


def upload(client, name="note.txt", data=b"hello", origin="chat"):
    r = client.post(
        "/api/upload",
        params={"origin": origin},
        files={"file": (name, data, "text/plain")},
    )
    assert r.status_code == 200, r.text
    return r.json()["url"]


def upload_name(url: str) -> str:
    return urlparse(url).path.rsplit("/", 1)[-1]


def registry(user_id: str):
    from app.core.db import db

    return db.conn.fetch_all("SELECT name, user_id, used_at FROM uploads WHERE user_id = %s", (user_id,))


def test_upload_is_recorded_and_discard_only_removes_unused(users, anna, boris, private_chat):
    from app.modules.files.uploads import sweep_orphan_uploads

    url = upload(anna)
    name = upload_name(url)
    rows = [row for row in registry(users.ids["anna"]) if row["name"] == name]
    assert rows and rows[0]["used_at"] is None

    # Чужой не может удалить мою загрузку.
    assert boris.post("/api/uploads/discard", json={"urls": [url]}).json()["deleted"] == 0
    assert [row for row in registry(users.ids["anna"]) if row["name"] == name]

    # Файл попал в сообщение — удалять нельзя.
    r = anna.post(
        f"/api/chats/{private_chat}/messages",
        json={"authorId": "x", "content": "файл", "attachments": [{"url": url, "name": "note.txt", "size": 5, "type": "file"}]},
    )
    assert r.status_code == 200, r.text
    assert anna.post("/api/uploads/discard", json={"urls": [url]}).json()["deleted"] == 0

    # Старый, но использованный файл уборка тоже не трогает.
    from app.core.db import db

    db.conn.execute_query("UPDATE uploads SET created_at = now() - interval '60 days' WHERE name = %s", (name,))
    sweep_orphan_uploads()
    assert [row for row in registry(users.ids["anna"]) if row["name"] == name]


def test_discard_and_sweep_remove_orphans(users, anna):
    from app.core.db import db
    from app.modules.files.uploads import sweep_orphan_uploads

    fresh = upload_name(upload(anna, "fresh.txt"))
    assert anna.post("/api/uploads/discard", json={"urls": [f"/api/uploads/{fresh}"]}).json()["deleted"] == 1
    assert not [row for row in registry(users.ids["anna"]) if row["name"] == fresh]

    old = upload_name(upload(anna, "old.txt"))
    db.conn.execute_query("UPDATE uploads SET created_at = now() - interval '60 days' WHERE name = %s", (old,))
    sweep_orphan_uploads()
    assert not [row for row in registry(users.ids["anna"]) if row["name"] == old]


def test_other_origins_are_not_swept(users, anna):
    from app.core.db import db
    from app.modules.files.uploads import sweep_orphan_uploads

    name = upload_name(upload(anna, "cloud.txt", origin="files"))
    db.conn.execute_query("UPDATE uploads SET created_at = now() - interval '60 days' WHERE name = %s", (name,))
    # Файлы из «Файлов», почты и Офиса уборка чата не трогает.
    sweep_orphan_uploads()
    assert [row for row in registry(users.ids["anna"]) if row["name"] == name]
