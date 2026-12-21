"""Комментарии к задачам — как у документов «Офиса» (workspace/comments.py): ветка к выделенному тексту задачи
(anchor {"kind": "text", "quote": …}) и ответы на неё, «Решено» убирает ветку в архив.

Видят и пишут все, кому видна задача (участники, папка открыта, админ). Править текст — автор, удалять — автор,
автор задачи или админ. Таблицы на проде может ещё не быть (схема — отдельным шагом): тогда список пуст, а запись
отвечает понятной ошибкой 503.
"""
from __future__ import annotations

import logging
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.core import schema
from app.core.db import db
from app.core.realtime import sse_manager
from app.core.security import Identity, current_identity
from app.modules.todos import folders
from app.modules.workspace import store

log = logging.getLogger(__name__)

router = APIRouter()

MAX_BODY = 4000
MAX_PER_TASK = 2000
MAX_QUOTE = 500

schema.register("task_comments", """
CREATE TABLE IF NOT EXISTS task_comments (
    id BIGSERIAL PRIMARY KEY,
    task_id TEXT NOT NULL,
    parent_id BIGINT REFERENCES task_comments(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL,
    body TEXT NOT NULL,
    anchor JSONB NOT NULL DEFAULT '{}'::jsonb,
    resolved BOOLEAN NOT NULL DEFAULT false,
    resolved_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_task_comments_task ON task_comments(task_id, id);
""")

_COLUMNS = ("id::text AS id, parent_id::text AS parent_id, author_id, body, anchor, resolved, resolved_by, "
            "created_at::text AS created_at, updated_at::text AS updated_at")


def ready() -> bool:
    return store.table_ready("task_comments")


def open_counts(task_ids: list[str]) -> dict[str, int]:
    """{task_id: сколько незакрытых веток} для списка задач.

    Считаем только корни (parent_id IS NULL) без resolved — так же, как кнопка комментариев в задаче
    (useComments: open = threads без resolved). Таблицы ещё нет — пусто, список задач работает как раньше.
    """
    ids = [str(t) for t in task_ids if t]
    if not ids or not ready():
        return {}
    try:
        rows = db.conn.fetch_all(
            "SELECT task_id, count(*)::int AS n FROM task_comments "
            "WHERE parent_id IS NULL AND NOT resolved AND task_id = ANY(%s) GROUP BY task_id",
            (ids,),
        ) or []
    except Exception as exc:
        log.debug("open task comments failed: %s", exc)
        return {}
    return {str(r["task_id"]): int(r["n"]) for r in rows}


def _task_or_404(task_id: str, me: Identity) -> dict:
    # Доступ — тем же правилом, что у самой задачи (todos/router.py). Импорт здесь: router импортирует этот модуль.
    from app.modules.todos.router import _can_access_task
    task = db.get_task(task_id)
    if not task or not _can_access_task(task, me):
        raise HTTPException(status_code=404, detail="Задача не найдена")
    return task


def _users(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    ids = sorted({str(r["author_id"]) for r in rows} | {str(r["resolved_by"]) for r in rows if r.get("resolved_by")})
    if not ids:
        return {}
    return {str(u["id"]): u for u in (db.conn.fetch_all("SELECT id, name, username, avatar FROM users WHERE id = ANY(%s)", (ids,)) or [])}


def _present(row: dict[str, Any], users: dict[str, dict[str, Any]]) -> dict[str, Any]:
    author = users.get(str(row["author_id"])) or {}
    resolver = users.get(str(row.get("resolved_by") or "")) or {}
    anchor = row["anchor"] if isinstance(row["anchor"], dict) else {}
    return {
        "id": row["id"], "parentId": row["parent_id"], "body": row["body"], "anchor": row["anchor"] or {},
        "color": _clean_color(anchor.get("color")),
        "authorId": str(row["author_id"]), "authorName": author.get("name") or author.get("username") or "",
        "authorAvatar": author.get("avatar") or "",
        "resolved": bool(row["resolved"]), "resolvedByName": (resolver.get("name") or resolver.get("username") or "") if row["resolved"] else "",
        "createdAt": row["created_at"], "updatedAt": row["updated_at"],
    }


COMMENT_COLORS = ("yellow", "blue", "green", "orange", "pink", "purple")


def _clean_color(value: Any) -> str:
    color = str(value or "").strip().lower()
    return color if color in COMMENT_COLORS else ""


def _clean_anchor(anchor: Any) -> dict[str, Any]:
    if not isinstance(anchor, dict):
        return {}
    color = _clean_color(anchor.get("color"))
    if anchor.get("kind") == "text" and str(anchor.get("quote") or "").strip():
        out: dict[str, Any] = {"kind": "text", "quote": str(anchor["quote"])[:MAX_QUOTE]}
        # Цвет комментария храним в той же JSON-привязке — схему ради него не меняем.
        if color:
            out["color"] = color
        return out
    # Комментарий без выделенного текста — цвет всё равно полезен (карточка и подсветка).
    return {"color": color} if color else {}


def _clean_reply(anchor: Any) -> dict[str, Any]:
    """У ответа — только пометка «кому» (ответ на конкретное сообщение ветки): id, имя и начало его текста."""
    if isinstance(anchor, dict) and anchor.get("kind") == "reply" and str(anchor.get("to") or "").isdigit():
        return {"kind": "reply", "to": str(anchor["to"]), "name": str(anchor.get("name") or "")[:120], "quote": str(anchor.get("quote") or "")[:200]}
    return {}


def _get(task_id: str, comment_id: str) -> dict[str, Any]:
    row = db.conn.fetch_one(f"SELECT {_COLUMNS} FROM task_comments WHERE id = %s AND task_id = %s",
                            (int(comment_id), str(task_id))) if str(comment_id).isdigit() else None
    if not row:
        raise HTTPException(status_code=404, detail="Комментарий не найден")
    return row


def _need_table() -> None:
    if not ready():
        raise HTTPException(status_code=503, detail="Комментарии к задачам появятся после обновления сервера")


def participants(task: dict) -> set[str]:
    """Участники задачи для комментариев: заказчик, автор, исполнители, ответственный за этап цепочки и все, кто уже
    писал комментарии. Им комментарий приходит как сообщение — уведомлением и числом на кнопке «Задачи»."""
    ids: set[str] = set()
    for key in ("author_id", "assigned_to_id", "assigned_by_id"):
        if task.get(key):
            ids.add(str(task[key]))
    ids |= {str(x) for x in (task.get("assigned_to_ids") or []) if x}
    meta = task.get("metadata") if isinstance(task.get("metadata"), dict) else {}
    chain = meta.get("chain")
    if isinstance(chain, dict) and chain.get("owner"):
        ids.add(str(chain["owner"]))
    try:
        rows = db.conn.fetch_all("SELECT DISTINCT author_id FROM task_comments WHERE task_id = %s", (str(task.get("id")),)) or []
        ids |= {str(r["author_id"]) for r in rows if r.get("author_id")}
    except Exception:  # noqa: BLE001
        pass
    return ids


def _notify(task: dict, by_id: str, by_name: str, text: str) -> None:
    """Комментарий — как сообщение: уведомление (в Шаре, на компьютере и пушем) каждому участнику, кроме автора."""
    from app.modules.todos.router import _send_task_notice  # router импортирует этот модуль

    title = str(task.get("title") or "Задача").strip() or "Задача"
    snippet = " ".join(text.split())
    snippet = snippet if len(snippet) <= 160 else snippet[:159].rstrip() + "…"
    for uid in participants(task) - {str(by_id), ""}:
        _send_task_notice(uid, "task_comment", str(task.get("id")), f"💬 {by_name or 'Коллега'} — «{title}»\n{snippet}", by_id)


def _announce(task: dict, by_id: str, action: str, comment_id: Any, parent_id: Any = None) -> None:
    """Участникам задачи и тем, кому открыта папка, — перечитать комментарии (себе не шлём)."""
    recipients = participants(task)
    recipients |= folders.members(task.get("list_id"))
    recipients.discard(str(by_id))
    payload = {"type": "task_comments", "taskId": str(task.get("id")), "action": action, "commentId": comment_id,
               "parentId": str(parent_id) if parent_id else None}
    for uid in recipients:
        try:
            sse_manager.push(uid, payload)
        except Exception:  # noqa: BLE001 - событие — подсказка обновиться, не критично
            pass


class CommentBody(BaseModel):
    body: str = Field(max_length=MAX_BODY * 2)
    anchor: Optional[dict[str, Any]] = None
    parentId: Optional[str] = None


class CommentPatch(BaseModel):
    body: Optional[str] = Field(default=None, max_length=MAX_BODY * 2)
    resolved: Optional[bool] = None


@router.get("/api/todos/{task_id}/comments")
def list_task_comments(task_id: str, me: Identity = Depends(current_identity)):
    _task_or_404(task_id, me)
    if not ready():
        return {"comments": [], "ready": False}
    rows = db.conn.fetch_all(f"SELECT {_COLUMNS} FROM task_comments WHERE task_id = %s ORDER BY id", (str(task_id),)) or []
    users = _users(rows)
    return {"comments": [_present(r, users) for r in rows], "ready": True}


@router.post("/api/todos/{task_id}/comments", status_code=201)
def add_task_comment(task_id: str, body: CommentBody, me: Identity = Depends(current_identity)):
    task = _task_or_404(task_id, me)
    _need_table()
    text = (body.body or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Пустой комментарий")
    if len(text) > MAX_BODY:
        raise HTTPException(status_code=413, detail="Комментарий слишком длинный")
    count = db.conn.fetch_one("SELECT count(*) AS n FROM task_comments WHERE task_id = %s", (str(task_id),))["n"]
    if count >= MAX_PER_TASK:
        raise HTTPException(status_code=400, detail="Слишком много комментариев")
    parent = None
    if body.parentId:
        root = _get(task_id, body.parentId)
        if root["parent_id"]:
            raise HTTPException(status_code=400, detail="Отвечать можно только на ветку")
        parent = int(body.parentId)
    row = db.conn.fetch_one(
        f"INSERT INTO task_comments (task_id, parent_id, author_id, body, anchor) VALUES (%s, %s, %s, %s, %s) RETURNING {_COLUMNS}",
        (str(task_id), parent, me.user_id, text, store.as_json(_clean_reply(body.anchor) if parent else _clean_anchor(body.anchor))),
    )
    comment = _present(row, _users([row]))
    _announce(task, me.user_id, "added", comment["id"], parent_id=comment.get("parentId"))
    try:
        _notify(task, me.user_id, comment["authorName"] or me.display_name, text)
    except Exception:  # noqa: BLE001 — уведомление не должно ломать сам комментарий
        pass
    return {"comment": comment}


@router.patch("/api/todos/{task_id}/comments/{comment_id}")
def change_task_comment(task_id: str, comment_id: str, body: CommentPatch, me: Identity = Depends(current_identity)):
    task = _task_or_404(task_id, me)
    _need_table()
    row = _get(task_id, comment_id)
    sets: list[str] = []
    params: list[Any] = []
    if body.body is not None:
        if str(row["author_id"]) != me.user_id:
            raise HTTPException(status_code=403, detail="Править можно только свой комментарий")
        text = body.body.strip()
        if not text or len(text) > MAX_BODY:
            raise HTTPException(status_code=400, detail="Комментарий пустой или слишком длинный")
        sets += ["body = %s", "updated_at = now()"]
        params.append(text)
    if body.resolved is not None:
        if row["parent_id"]:
            raise HTTPException(status_code=400, detail="Закрывается вся ветка")
        sets += ["resolved = %s", "resolved_by = %s"]
        params += [body.resolved, me.user_id if body.resolved else ""]
    if not sets:
        return {"comment": _present(row, _users([row]))}
    params.append(int(comment_id))
    fresh = db.conn.fetch_one(f"UPDATE task_comments SET {', '.join(sets)} WHERE id = %s RETURNING {_COLUMNS}", tuple(params))
    comment = _present(fresh, _users([fresh]))
    _announce(task, me.user_id, "changed", comment["id"])
    return {"comment": comment}


@router.delete("/api/todos/{task_id}/comments/{comment_id}")
def delete_task_comment(task_id: str, comment_id: str, me: Identity = Depends(current_identity)):
    task = _task_or_404(task_id, me)
    _need_table()
    row = _get(task_id, comment_id)
    if str(row["author_id"]) != me.user_id and str(task.get("author_id") or "") != me.user_id and not me.is_admin:
        raise HTTPException(status_code=403, detail="Удалить может автор комментария, автор задачи или админ")
    db.conn.execute_query("DELETE FROM task_comments WHERE id = %s", (int(comment_id),))
    _announce(task, me.user_id, "deleted", comment_id)
    return {"ok": True}
