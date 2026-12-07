"""Режимы разрешений агента «Ядра»: что он делает сам, а что — только с согласия человека.

Кто-то хочет «под ключ», кто-то боится, что агент натворит лишнего. Человек выбирает режим в Настройки → Ядро:

  auto      под ключ: сам делает всё, что можно человеку; спрашивает только перед удалением
  careful   осторожно (по умолчанию): ещё спрашивает перед тем, что касается других людей — задачи коллегам, приглашения
            в календарь и «всем», запись во внешние API, подключение и удаление API
  ask       спрашивать всегда: любое изменение — только с разрешения

Правило держит сервер, а не совесть агента: инструмент MCP, которому в этом режиме нужно разрешение, без одобренного
approval_id не выполнится. Агент зовёт request_permission — под его ответом появляется карточка «Разрешить / Запретить»,
он заканчивает ход и ждёт. «Разрешить» открывает этот инструмент на 15 минут — на то дело, о котором агент спросил
(«удалить четыре дубля» — четыре вызова), и агент продолжает. Другой инструмент — снова спросит.
"""

from __future__ import annotations

import uuid
import json
import re
from typing import Any, Optional

from app.core import schema
from app.core.db import db

MODES = {
    "auto": {"label": "Под ключ", "hint": "Делает сам, спрашивает только перед удалением"},
    "careful": {"label": "Осторожно", "hint": "Спрашивает перед удалением и тем, что касается других людей"},
    "ask": {"label": "Спрашивать всегда", "hint": "Любое изменение — только с вашего разрешения"},
}
DEFAULT = "careful"

# Удаление и необратимое — с разрешением в любом режиме, «под ключ» тоже (так обещает его подпись в настройках).
ALWAYS_ASK = {"delete_item", "calendar_delete", "task_delete", "file_delete", "integration_delete", "agent_disconnect", "mcp_remove"}
# Касается других людей или внешних систем.
SOCIAL = {"integration_save", "mcp_install", "item_access", "office_folder_access", "task_folder_access",
          "file_access", "file_folder_access"}
# Не изменения: чтение, память и навыки агента, вопросы человеку, открыть окно.
FREE = {"request_permission", "ask_user", "open_in_shar", "profile_note", "profile_write", "memory_add", "skill_write"}

schema.register("core_permissions", """
CREATE TABLE IF NOT EXISTS core_settings (
    user_id TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'careful',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS core_approvals (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL DEFAULT '',
    tool TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at TIMESTAMPTZ
);
""")


def mode_of(user_id: str) -> str:
    row = db.conn.fetch_one("SELECT mode FROM core_settings WHERE user_id = %s", (user_id,))
    mode = (row or {}).get("mode") or DEFAULT
    return mode if mode in MODES else DEFAULT


def set_mode(user_id: str, mode: str) -> None:
    db.conn.execute_query(
        "INSERT INTO core_settings (user_id, mode) VALUES (%s, %s) ON CONFLICT (user_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()",
        (user_id, mode))


def _others(ids: Any, me: str) -> bool:
    return any(str(x) != me for x in (ids or []))


def reason(mode: str, tool: dict[str, Any], args: dict[str, Any], me: str) -> Optional[str]:
    """Почему этому вызову нужно согласие человека (None — можно сразу)."""
    name = tool["name"]
    if name in FREE:
        return None
    if name in SOCIAL and name.endswith("_access") and "role" not in args:
        return None  # посмотреть, кому открыто, — не изменение доступа
    writes = tool["level"] != "read" or (name == "integration_call" and str(args.get("method") or "GET").upper() != "GET")
    if not writes and name not in ALWAYS_ASK:
        return None
    if name in ALWAYS_ASK:
        return "удаление"
    if mode == "auto":
        return None
    if mode == "ask":
        return "любое изменение в режиме «Спрашивать всегда»"
    if name in SOCIAL:
        if name.endswith("_access"):
            return "выдача или изменение доступа другим людям"
        return "подключение MCP-сервера" if name == "mcp_install" else "подключение API компании"
    if name == "integration_call":
        return "запись во внешний сервис"
    if name in ("task_create", "task_update") and _others(args.get("assignee_ids"), me):
        return "задача другим людям"
    if name in ("calendar_create", "calendar_update") and (_others(args.get("participants"), me) or args.get("shared_with_all") or args.get("shared_departments")):
        return "событие с другими людьми"
    return None


def request(user_id: str, message_id: str, tool: str | list[str], summary: str) -> str:
    names = [tool] if isinstance(tool, str) else tool
    if not isinstance(names, list) or not 1 <= len(names) <= 10 or any(
        not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_]*", name) for name in names
    ):
        raise ValueError("Укажите от 1 до 10 названий инструментов")
    names = list(dict.fromkeys(names))
    stored = names[0] if len(names) == 1 else json.dumps(names)
    question = summary[:500] if len(names) == 1 else f"{summary[:380]} (инструменты: {', '.join(names)})"[:500]
    approval_id = uuid.uuid4().hex[:16]
    db.conn.execute_query("INSERT INTO core_approvals (id, user_id, message_id, tool, summary) VALUES (%s, %s, %s, %s, %s)",
                          (approval_id, user_id, message_id, stored, question))
    from app.modules.core_chat.router import update_agent_message

    update_agent_message(message_id, props={
        "ask": {"kind": "permission", "question": question, "approvalId": approval_id, "tool": stored},
        "actions": [{"label": "Разрешить", "value": "Разрешить"}, {"label": "Запретить", "value": "Запретить"}],
    })
    return approval_id


def decide(approval_id: str, user_id: str, allow: bool) -> Optional[dict]:
    return db.conn.fetch_one(
        "UPDATE core_approvals SET status = %s, decided_at = now() WHERE id = %s AND user_id = %s AND status = 'pending' RETURNING *",
        ("granted" if allow else "denied", approval_id, user_id))


APPROVAL_MINUTES = 15


def consume(approval_id: Any, user_id: str, tool: str) -> bool:
    """Разрешение на этот инструмент действует APPROVAL_MINUTES после «Разрешить» — на всю пачку, о которой спросили."""
    if not approval_id:
        return False
    row = db.conn.fetch_one(
        "SELECT tool FROM core_approvals WHERE id = %s AND user_id = %s AND status = 'granted' "
        f"AND decided_at > now() - interval '{APPROVAL_MINUTES} minutes'", (str(approval_id), user_id))
    if not row:
        return False
    stored = row["tool"]
    if stored == tool:
        return True
    if not stored.startswith("["):
        return False
    try:
        return tool in json.loads(stored)
    except (ValueError, TypeError):
        return False


def view() -> list[dict]:
    return [{"id": k, **v} for k, v in MODES.items()]
