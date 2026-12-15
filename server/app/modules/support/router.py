"""Техподдержка: обращения туристов с техническими проблемами сайта.

Модуль для менеджеров (инструмент `support` в enabled_tools; админ видит всегда).

  * Обращение создаёт менеджер, отвечающий на звонок. Создатель сразу становится
    менеджером обращения (клейм задачи — создатель), поле не переписывается.
  * Категория определяет исполнителя: «Авторизация», «Интерфейс», «Доступность сайта».
    Назначение исполнителя на категорию настраивают сами менеджеры; при смене
    исполнителя открытые обращения категории переназначаются автоматически.
  * Статусы: новое → в работе → решено → закрыто; приоритеты: низкий, обычный,
    высокий, срочный. Новые обращения считаются в счётчике инструмента.

Таблицы регистрируются через schema.register (IF NOT EXISTS). На проде схема
применяется отдельным шагом выпуска; без таблиц модуль отвечает ready=false.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, Depends, HTTPException

from app.core import schema
from app.core.db import db
from app.core.realtime import sse_manager
from app.core.security import Identity, current_identity
from app.modules.workspace.store import table_ready

router = APIRouter()
log = logging.getLogger("shar.support")

TOOL = "support"

CATEGORIES = (
    ("auth", "Авторизация"),
    ("interface", "Интерфейс"),
    ("availability", "Доступность сайта"),
)
STATUSES = (
    ("new", "Новое"),
    ("in_progress", "В работе"),
    ("resolved", "Решено"),
    ("closed", "Закрыто"),
)
PRIORITIES = (
    ("low", "Низкий"),
    ("normal", "Обычный"),
    ("high", "Высокий"),
    ("urgent", "Срочный"),
)
PROBLEMS = ("Не могу купить", "Не могу войти", "Не могу оформить", "Рейт-лимит")

CATEGORY_IDS = {key for key, _ in CATEGORIES}
STATUS_IDS = {key for key, _ in STATUSES}
PRIORITY_IDS = {key for key, _ in PRIORITIES}
CATEGORY_LABEL = dict(CATEGORIES)
STATUS_LABEL = dict(STATUSES)
PRIORITY_LABEL = dict(PRIORITIES)
OPEN_STATUSES = ("new", "in_progress")

MAX_PROBLEM = 160
MAX_DESCRIPTION = 4000
MAX_NAME = 120
MAX_CONTACT = 160

schema.register("support_tickets", """
CREATE TABLE IF NOT EXISTS support_tickets (
    id BIGSERIAL PRIMARY KEY,
    category TEXT NOT NULL,
    problem TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    tourist_name TEXT NOT NULL DEFAULT '',
    tourist_contact TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'new',
    manager_id TEXT NOT NULL,
    assignee_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_created ON support_tickets (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets (status);
CREATE INDEX IF NOT EXISTS idx_support_tickets_category ON support_tickets (category);
""")

schema.register("support_category_assignees", """
CREATE TABLE IF NOT EXISTS support_category_assignees (
    category TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
""")


# ─── Доступ ──────────────────────────────────────────────────────────────────

def _tools(user: Dict[str, Any]) -> list:
    return user.get("enabled_tools") or user.get("enabledTools") or []


def _can_access(user: Optional[Dict[str, Any]]) -> bool:
    if not user:
        return False
    return user.get("role") == "admin" or TOOL in _tools(user)


def require_support(me: Identity = Depends(current_identity)) -> Identity:
    if me.is_admin:
        return me
    user = db.get_user_by_id(me.user_id)
    if not _can_access(user):
        raise HTTPException(403, "Нет доступа к техподдержке")
    return me


# ─── Общие помощники ─────────────────────────────────────────────────────────

def _tables_ready() -> bool:
    return table_ready("support_tickets") and table_ready("support_category_assignees")


def _require_ready() -> None:
    if not _tables_ready():
        raise HTTPException(503, "Техподдержка ещё не включена на сервере — нужна миграция схемы")


def _users_map() -> Dict[str, Dict[str, Any]]:
    return {str(u["id"]): u for u in (db.get_users() or []) if u and u.get("id")}


def _display_name(user: Optional[Dict[str, Any]], fallback: str = "") -> str:
    if not user:
        return fallback
    return str(user.get("name") or user.get("username") or fallback or "")


def _eligible_users(users: Optional[Dict[str, Dict[str, Any]]] = None) -> list[dict]:
    people = users if users is not None else _users_map()
    out = [
        {"id": uid, "name": _display_name(user, uid), "position": user.get("position") or ""}
        for uid, user in people.items() if _can_access(user)
    ]
    out.sort(key=lambda item: item["name"].casefold())
    return out


def _assignees() -> Dict[str, str]:
    if not table_ready("support_category_assignees"):
        return {}
    rows = db.conn.fetch_all("SELECT category, user_id FROM support_category_assignees") or []
    return {str(row["category"]): str(row["user_id"]) for row in rows if row.get("user_id")}


def _dt(value: Any) -> Optional[str]:
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value else None)


def _ticket_view(row: Dict[str, Any], users: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    manager_id = str(row.get("manager_id") or "")
    assignee_id = str(row["assignee_id"]) if row.get("assignee_id") else None
    manager = users.get(manager_id)
    assignee = users.get(assignee_id) if assignee_id else None
    category = str(row.get("category") or "")
    status = str(row.get("status") or "")
    priority = str(row.get("priority") or "")
    return {
        "id": int(row["id"]),
        "category": category,
        "categoryLabel": CATEGORY_LABEL.get(category, category),
        "problem": row.get("problem") or "",
        "description": row.get("description") or "",
        "touristName": row.get("tourist_name") or "",
        "touristContact": row.get("tourist_contact") or "",
        "priority": priority,
        "priorityLabel": PRIORITY_LABEL.get(priority, priority),
        "status": status,
        "statusLabel": STATUS_LABEL.get(status, status),
        "managerId": manager_id,
        "managerName": _display_name(manager, "Недоступный сотрудник" if manager_id else ""),
        "assigneeId": assignee_id,
        "assigneeName": _display_name(assignee, "Недоступный сотрудник" if assignee_id else ""),
        "createdAt": _dt(row.get("created_at")),
        "updatedAt": _dt(row.get("updated_at")),
        "resolvedAt": _dt(row.get("resolved_at")),
    }


def _clean_text(value: Any, limit: int, label: str) -> str:
    text = str(value or "").strip()
    if len(text) > limit:
        raise HTTPException(400, f"{label}: не длиннее {limit} символов")
    return text


def _notify_changed() -> None:
    """Событие support_changed — списки и счётчик на иконке обновляются сразу."""
    for user in db.get_users() or []:
        if not user or not user.get("id") or not _can_access(user):
            continue
        try:
            sse_manager.push(str(user["id"]), {"type": "support_changed"})
        except Exception:  # noqa: BLE001 — счётчик догонит при следующем запросе
            pass


def _counts() -> Dict[str, int]:
    counts = {"all": 0, **{key: 0 for key, _ in STATUSES}}
    rows = db.conn.fetch_all("SELECT status, count(*) AS n FROM support_tickets GROUP BY status") or []
    for row in rows:
        status = str(row.get("status") or "")
        n = int(row.get("n") or 0)
        if status in counts:
            counts[status] = n
        counts["all"] += n
    return counts


# ─── Справочник и настройки ──────────────────────────────────────────────────

@router.get("/api/support/meta")
def support_meta(me: Identity = Depends(require_support)):
    users = _users_map()
    ready = _tables_ready()
    current = users.get(me.user_id)
    assignees = _assignees() if ready else {}
    categories = []
    for key, label in CATEGORIES:
        uid = assignees.get(key)
        user = users.get(uid) if uid else None
        categories.append({
            "id": key, "label": label,
            "assigneeId": uid if user else None,
            "assigneeName": _display_name(user) if user else "",
        })
    return {
        "ready": ready,
        "categories": categories,
        "statuses": [{"id": key, "label": label} for key, label in STATUSES],
        "priorities": [{"id": key, "label": label} for key, label in PRIORITIES],
        "problems": list(PROBLEMS),
        "users": _eligible_users(users),
        "me": {"id": me.user_id, "name": _display_name(current, me.display_name)},
    }


@router.put("/api/support/assignees")
def set_assignees(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    """Назначить исполнителя на категорию. Открытые обращения категории следуют за настройкой."""
    _require_ready()
    raw = body.get("assignees")
    if not isinstance(raw, dict):
        raise HTTPException(400, "Неверный список исполнителей")
    users = _users_map()
    normalized: Dict[str, Optional[str]] = {}
    for category, value in raw.items():
        if category not in CATEGORY_IDS:
            raise HTTPException(400, "Неизвестная категория обращения")
        if value is None or value == "":
            normalized[category] = None
            continue
        uid = str(value)
        user = users.get(uid)
        if not user:
            raise HTTPException(400, "Сотрудник не найден")
        if not _can_access(user):
            raise HTTPException(400, "У выбранного сотрудника нет доступа к техподдержке")
        normalized[category] = uid

    db.conn.execute_query("DELETE FROM support_category_assignees")
    for category, uid in normalized.items():
        if uid:
            db.conn.execute_query(
                "INSERT INTO support_category_assignees (category, user_id, updated_by, updated_at) "
                "VALUES (%s, %s, %s, NOW())",
                (category, uid, me.user_id),
            )
    for category in CATEGORY_IDS:
        if category not in normalized:
            continue
        uid = normalized[category]
        db.conn.execute_query(
            "UPDATE support_tickets SET assignee_id = %s, updated_at = NOW() "
            "WHERE category = %s AND status = ANY(%s) AND assignee_id IS DISTINCT FROM %s",
            (uid, category, list(OPEN_STATUSES), uid),
        )
    _notify_changed()
    return support_meta(me)


# ─── Обращения ───────────────────────────────────────────────────────────────

@router.get("/api/support/waiting")
def support_waiting(me: Identity = Depends(require_support)):
    if not _tables_ready():
        return {"total": 0}
    row = db.conn.fetch_one("SELECT count(*) AS n FROM support_tickets WHERE status = 'new'") or {}
    return {"total": int(row.get("n") or 0)}


@router.get("/api/support/tickets")
def list_tickets(
    status: str = "",
    category: str = "",
    priority: str = "",
    scope: str = "",
    q: str = "",
    me: Identity = Depends(require_support),
):
    _require_ready()
    where: list[str] = []
    params: list[Any] = []
    if status:
        if status not in STATUS_IDS:
            raise HTTPException(400, "Неизвестный статус")
        where.append("status = %s")
        params.append(status)
    if category:
        if category not in CATEGORY_IDS:
            raise HTTPException(400, "Неизвестная категория")
        where.append("category = %s")
        params.append(category)
    if priority:
        if priority not in PRIORITY_IDS:
            raise HTTPException(400, "Неизвестный приоритет")
        where.append("priority = %s")
        params.append(priority)
    if scope == "mine":
        where.append("(manager_id = %s OR assignee_id = %s)")
        params.extend([me.user_id, me.user_id])
    elif scope == "unassigned":
        where.append("assignee_id IS NULL AND status = ANY(%s)")
        params.append(list(OPEN_STATUSES))

    sql = "SELECT * FROM support_tickets"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY (status = ANY(%s)) ASC, created_at DESC, id DESC"
    params.append(["resolved", "closed"])
    rows = db.conn.fetch_all(sql, tuple(params)) or []
    users = _users_map()
    tickets = [_ticket_view(row, users) for row in rows]

    term = q.strip().casefold()
    if term:
        def matches(ticket: Dict[str, Any]) -> bool:
            haystack = " ".join(str(ticket.get(key) or "") for key in (
                "id", "problem", "description", "touristName", "touristContact",
                "categoryLabel", "priorityLabel", "statusLabel", "managerName", "assigneeName",
            )).casefold()
            return term in haystack
        tickets = [ticket for ticket in tickets if matches(ticket)]
    return {"tickets": tickets, "counts": _counts(), "ready": True}


@router.post("/api/support/tickets")
def create_ticket(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    _require_ready()
    category = str(body.get("category") or "").strip()
    if category not in CATEGORY_IDS:
        raise HTTPException(400, "Выберите категорию обращения")
    problem = _clean_text(body.get("problem"), MAX_PROBLEM, "Проблема")
    if not problem:
        raise HTTPException(400, "Укажите проблему")
    description = _clean_text(body.get("description"), MAX_DESCRIPTION, "Описание")
    tourist_name = _clean_text(body.get("touristName"), MAX_NAME, "Имя туриста")
    tourist_contact = _clean_text(body.get("touristContact"), MAX_CONTACT, "Контакт туриста")
    priority = str(body.get("priority") or "normal").strip()
    if priority not in PRIORITY_IDS:
        raise HTTPException(400, "Неизвестный приоритет")

    users = _users_map()
    assignee_id = _assignees().get(category)
    if assignee_id and assignee_id not in users:
        assignee_id = None

    row = db.conn.fetch_one(
        "INSERT INTO support_tickets "
        "(category, problem, description, tourist_name, tourist_contact, priority, status, manager_id, assignee_id) "
        "VALUES (%s, %s, %s, %s, %s, %s, 'new', %s, %s) RETURNING *",
        (category, problem, description, tourist_name, tourist_contact, priority, me.user_id, assignee_id),
    )
    if not row:
        raise HTTPException(500, "Не удалось сохранить обращение")
    _notify_changed()
    return {"ticket": _ticket_view(row, users)}


@router.patch("/api/support/tickets/{ticket_id}")
def update_ticket(ticket_id: int, body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    _require_ready()
    existing = db.conn.fetch_one("SELECT * FROM support_tickets WHERE id = %s", (ticket_id,))
    if not existing:
        raise HTTPException(404, "Обращение не найдено")

    updates: Dict[str, Any] = {}
    if body.get("take") is True and "status" not in body:
        body = {**body, "status": "in_progress"}
    if "status" in body:
        status = str(body.get("status") or "").strip()
        if status not in STATUS_IDS:
            raise HTTPException(400, "Неизвестный статус")
        updates["status"] = status
        updates["resolved_at"] = "now" if status in ("resolved", "closed") else None
    if "priority" in body:
        priority = str(body.get("priority") or "").strip()
        if priority not in PRIORITY_IDS:
            raise HTTPException(400, "Неизвестный приоритет")
        updates["priority"] = priority
    if "category" in body:
        category = str(body.get("category") or "").strip()
        if category not in CATEGORY_IDS:
            raise HTTPException(400, "Неизвестная категория обращения")
        updates["category"] = category
        users = _users_map()
        assignee_id = _assignees().get(category)
        updates["assignee_id"] = assignee_id if assignee_id in users else None
    if "problem" in body:
        problem = _clean_text(body.get("problem"), MAX_PROBLEM, "Проблема")
        if not problem:
            raise HTTPException(400, "Укажите проблему")
        updates["problem"] = problem
    if "description" in body:
        updates["description"] = _clean_text(body.get("description"), MAX_DESCRIPTION, "Описание")
    if "touristName" in body:
        updates["tourist_name"] = _clean_text(body.get("touristName"), MAX_NAME, "Имя туриста")
    if "touristContact" in body:
        updates["tourist_contact"] = _clean_text(body.get("touristContact"), MAX_CONTACT, "Контакт туриста")

    if not updates:
        raise HTTPException(400, "Нет изменений")

    set_clauses: list[str] = []
    params: list[Any] = []
    for column, value in updates.items():
        if column == "resolved_at":
            set_clauses.append("resolved_at = COALESCE(resolved_at, NOW())" if value == "now" else "resolved_at = NULL")
            continue
        set_clauses.append(f"{column} = %s")
        params.append(value)
    set_clauses.append("updated_at = NOW()")
    params.append(ticket_id)
    row = db.conn.fetch_one(
        f"UPDATE support_tickets SET {', '.join(set_clauses)} WHERE id = %s RETURNING *",
        tuple(params),
    )
    if not row:
        raise HTTPException(404, "Обращение не найдено")
    _notify_changed()
    return {"ticket": _ticket_view(row, _users_map())}
