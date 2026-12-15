"""Техподдержка: обращения туристов с техническими проблемами сайта.

Доступ к модулю — у всех, кому открыты «Заявки» (site-leads / manage-leads, админ
видит всегда): все они видят все обращения и могут отвечать. Уведомления при этом
приходят только по своим категориям (исполнителю категории) и по своим обращениям
(менеджеру — ответ специалиста).

  * Менеджер отвечает на звонок туриста и сразу создаёт обращение — оно уже в
    работе (менеджер слушает туриста и пишет в переписку). Создатель становится
    менеджером обращения (клейм задачи — создатель), поле не переписывается.
  * Категории можно задавать свои: в форме всегда есть «Другое» со свободным
    названием, а администратор может добавлять категории в справочник.
  * Категория определяет технического специалиста, которому передано обращение.
    Назначать исполнителей на категории и менять передачу обращения может только
    админ; открытые обращения категории следуют за сменой исполнителя.
  * Специалист получает уведомление (отбивку) о переданном обращении и о новых
    сообщениях менеджера; менеджер получает уведомление об ответе специалиста.
    Переписка живёт в support_messages, ответ может быть уточнением или решением.
  * Статусы: в работе → решено → закрыто; приоритеты: низкий, обычный, высокий,
    срочный. Счётчик инструмента — обращения, где ждут ответа именно вас.

Таблицы регистрируются через schema.register (IF NOT EXISTS). На проде схема
применяется отдельным шагом выпуска; без таблиц модуль отвечает ready=false.
"""

from __future__ import annotations

import logging
import re
import uuid
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, Depends, HTTPException

from app.core import schema
from app.core.db import db
from app.core.db.connection import Json
from app.core.realtime import sse_manager
from app.core.security import Identity, current_identity, require_admin
from app.modules.leads.routing import can_work as can_work_leads
from app.modules.workspace.store import column_ready, table_ready

router = APIRouter()
log = logging.getLogger("shar.support")

# Встроенные категории. Свои категории живут в support_categories и идут после них.
CATEGORIES = (
    ("auth", "Авторизация"),
    ("interface", "Интерфейс"),
    ("availability", "Доступность сайта"),
    ("other", "Другое"),
)
STATUSES = (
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
STATUS_ALIASES = {"new": "in_progress"}
PRIORITY_IDS = {key for key, _ in PRIORITIES}
STATUS_LABEL = dict(STATUSES)
PRIORITY_LABEL = dict(PRIORITIES)
# В работе — и новые, и старые строки со статусом new (до обновления схемы).
OPEN_STATUSES = ("in_progress", "new")

MAX_PROBLEM = 160
MAX_DESCRIPTION = 4000
MAX_NAME = 120
MAX_CONTACT = 160
MAX_CATEGORY = 80
MAX_MESSAGE = 4000
MAX_ATTACHMENTS = 10
_UPLOAD_URL_RE = re.compile(r"^/api/uploads/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$")

schema.register("support_tickets", """
CREATE TABLE IF NOT EXISTS support_tickets (
    id BIGSERIAL PRIMARY KEY,
    category TEXT NOT NULL,
    problem TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    tourist_name TEXT NOT NULL DEFAULT '',
    tourist_contact TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'in_progress',
    manager_id TEXT NOT NULL,
    assignee_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_created ON support_tickets (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets (status);
CREATE INDEX IF NOT EXISTS idx_support_tickets_category ON support_tickets (category);
UPDATE support_tickets SET status = 'in_progress', updated_at = NOW() WHERE status = 'new';
""")

schema.register("support_categories", """
CREATE TABLE IF NOT EXISTS support_categories (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_support_categories_label ON support_categories (lower(label));
""")

schema.register("support_category_assignees", """
CREATE TABLE IF NOT EXISTS support_category_assignees (
    category TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    updated_by TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
""")

schema.register("support_messages", """
CREATE TABLE IF NOT EXISTS support_messages (
    id BIGSERIAL PRIMARY KEY,
    ticket_id BIGINT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL,
    text TEXT NOT NULL,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE support_messages ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_support_messages_ticket ON support_messages (ticket_id, created_at, id);
INSERT INTO support_messages (ticket_id, author_id, text, created_at)
SELECT t.id, t.manager_id, t.description, t.created_at
FROM support_tickets t
WHERE t.description <> ''
  AND NOT EXISTS (SELECT 1 FROM support_messages m WHERE m.ticket_id = t.id);
""")


# ─── Доступ ──────────────────────────────────────────────────────────────────

def _can_access(user: Optional[Dict[str, Any]]) -> bool:
    """Доступ к техподдержке — тот же, что к «Заявкам» (site-leads / manage-leads, админ)."""
    if not user:
        return False
    return can_work_leads(user)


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


def _categories_ready() -> bool:
    return table_ready("support_categories")


def _messages_ready() -> bool:
    return table_ready("support_messages")


def _attachments_ready() -> bool:
    return _messages_ready() and column_ready("support_messages", "attachments")


def _require_messages_ready() -> None:
    if not _messages_ready():
        raise HTTPException(503, "Переписка по обращениям ещё не включена на сервере — нужна миграция схемы")


def _normalize_status(status: Any) -> str:
    value = str(status or "")
    return STATUS_ALIASES.get(value, value)


def _normalize_filter_status(status: str) -> str:
    value = _normalize_status(status)
    if value not in STATUS_IDS:
        raise HTTPException(400, "Неизвестный статус")
    return value


def _all_categories() -> Dict[str, str]:
    """id → название: сначала встроенные, затем свои из support_categories."""
    categories = dict(CATEGORIES)
    seen = {label.strip().casefold().replace("ё", "е") for label in categories.values()}
    if _categories_ready():
        rows = db.conn.fetch_all("SELECT id, label FROM support_categories ORDER BY created_at, id") or []
        for row in rows:
            cid = str(row.get("id") or "")
            label = str(row.get("label") or "").strip()
            key = label.casefold().replace("ё", "е")
            if cid and label and cid not in categories and key not in seen:
                categories[cid] = label
                seen.add(key)
    return categories


def _find_category_by_label(label: str, categories: Optional[Dict[str, str]] = None) -> Optional[str]:
    wanted = label.strip().casefold().replace("ё", "е")
    for cid, existing in (categories if categories is not None else _all_categories()).items():
        if existing.strip().casefold().replace("ё", "е") == wanted:
            return cid
    return None


def _new_category(label: str, created_by: str) -> str:
    if not _categories_ready():
        raise HTTPException(503, "Свои категории станут доступны после обновления схемы базы")
    cid = f"custom_{uuid.uuid4().hex[:10]}"
    db.conn.execute_query(
        "INSERT INTO support_categories (id, label, created_by) VALUES (%s, %s, %s) "
        "ON CONFLICT (id) DO NOTHING",
        (cid, label, created_by),
    )
    return cid


def _resolve_category_for_create(body: Dict[str, Any], me: Identity) -> str:
    custom = _clean_text(body.get("customCategory"), MAX_CATEGORY, "Своя категория")
    categories = _all_categories()
    if custom:
        existing = _find_category_by_label(custom, categories)
        if existing:
            return existing
        return _new_category(custom, me.user_id)
    category = str(body.get("category") or "").strip()
    if category not in categories:
        raise HTTPException(400, "Выберите категорию обращения")
    return category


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


def _ticket_view(row: Dict[str, Any], users: Dict[str, Dict[str, Any]], categories: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    manager_id = str(row.get("manager_id") or "")
    assignee_id = str(row["assignee_id"]) if row.get("assignee_id") else None
    manager = users.get(manager_id)
    assignee = users.get(assignee_id) if assignee_id else None
    category = str(row.get("category") or "")
    category_map = categories if categories is not None else _all_categories()
    status = _normalize_status(row.get("status"))
    priority = str(row.get("priority") or "")
    return {
        "id": int(row["id"]),
        "category": category,
        "categoryLabel": category_map.get(category, category),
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


def _clean_attachments(raw: Any) -> list[dict]:
    """Вложения сообщения — только наши загрузки /api/uploads/…, не больше 10 на сообщение."""
    if raw in (None, ""):
        return []
    if not isinstance(raw, list):
        raise HTTPException(400, "Неверный список вложений")
    if len(raw) > MAX_ATTACHMENTS:
        raise HTTPException(400, f"Не больше {MAX_ATTACHMENTS} вложений в одном сообщении")
    result: list[dict] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            raise HTTPException(400, "Неверное вложение")
        url = str(item.get("url") or "").strip()
        if not _UPLOAD_URL_RE.fullmatch(url):
            raise HTTPException(400, "Неверная ссылка на вложение")
        if url in seen:
            continue
        seen.add(url)
        name = str(item.get("name") or item.get("filename") or "файл").strip()[:255] or "файл"
        mime = str(item.get("mime") or item.get("mimeType") or "").strip()[:120]
        try:
            size = max(0, int(item.get("size") or 0))
        except (TypeError, ValueError):
            size = 0
        kind = str(item.get("type") or "").strip().lower()
        if kind not in ("image", "file"):
            kind = "image" if mime.startswith("image/") else "file"
        attachment: Dict[str, Any] = {"url": url, "name": name, "mime": mime, "size": size, "type": kind}
        for dimension in ("width", "height"):
            try:
                value = int(item.get(dimension) or 0)
            except (TypeError, ValueError):
                value = 0
            if value > 0:
                attachment[dimension] = value
        result.append(attachment)
    return result


def _message_view(row: Dict[str, Any], users: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    author_id = str(row.get("author_id") or "")
    raw_attachments = row.get("attachments")
    attachments = raw_attachments if isinstance(raw_attachments, list) else []
    return {
        "id": int(row["id"]),
        "ticketId": int(row["ticket_id"]),
        "authorId": author_id,
        "authorName": _display_name(users.get(author_id), "Недоступный сотрудник"),
        "text": row.get("text") or "",
        "attachments": attachments,
        "createdAt": _dt(row.get("created_at")),
    }


def _ticket_messages(ticket_id: int, users: Optional[Dict[str, Dict[str, Any]]] = None) -> list[dict]:
    if not _messages_ready():
        return []
    people = users if users is not None else _users_map()
    rows = db.conn.fetch_all(
        "SELECT * FROM support_messages WHERE ticket_id = %s ORDER BY created_at, id",
        (ticket_id,),
    ) or []
    return [_message_view(row, people) for row in rows]


def _clean_text(value: Any, limit: int, label: str) -> str:
    text = str(value or "").strip()
    if len(text) > limit:
        raise HTTPException(400, f"{label}: не длиннее {limit} символов")
    return text


def _notify_user(user_id: Optional[str], text: str, ticket_id: int) -> None:
    """Отбивка в чат уведомлений Шара (колокольчик + пуш, если окно закрыто)."""
    if not user_id:
        return
    try:
        from app.modules.chats.chat_notifications import send_notification_message  # поздний импорт: тянет чаты

        send_notification_message(user_id, {
            "content": text,
            "notificationType": "support",
            "metadata": {"linkedSupportTicketId": str(ticket_id)},
        })
    except Exception:  # noqa: BLE001 — уведомление не должно ронять само обращение
        log.warning("support ticket %s: notification to %s failed", ticket_id, user_id, exc_info=True)


def _notify_assigned(row: Dict[str, Any], users: Dict[str, Dict[str, Any]], categories: Dict[str, str], assignee_id: Optional[str], *, reassigned: bool = False) -> None:
    if not assignee_id:
        return
    manager_id = str(row.get("manager_id") or "")
    if assignee_id == manager_id:
        return
    ticket_id = int(row["id"])
    category_label = categories.get(str(row.get("category") or ""), "")
    problem = str(row.get("problem") or "обращение")
    prefix = "Обращение переназначено вам" if reassigned else "Вам передано обращение"
    text = f"Техподдержка: {prefix} #{ticket_id} — {problem}"
    if category_label:
        text += f" ({category_label})"
    manager = users.get(manager_id)
    manager_name = _display_name(manager)
    if manager_name:
        text += f". Менеджер: {manager_name}"
    if row.get("tourist_name"):
        text += f", турист: {row['tourist_name']}"
    if row.get("tourist_contact"):
        text += f" ({row['tourist_contact']})"
    _notify_user(assignee_id, text, ticket_id)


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
    # «Все» — это рабочий список активных обращений; решённые и закрытые
    # уходят в архив (вкладки «Решено» / «Закрыты») и в общий счётчик не входят.
    counts = {"all": 0, **{key: 0 for key, _ in STATUSES}}
    rows = db.conn.fetch_all("SELECT status, count(*) AS n FROM support_tickets GROUP BY status") or []
    for row in rows:
        status = _normalize_status(row.get("status"))
        n = int(row.get("n") or 0)
        if status in counts:
            counts[status] += n
        if status in OPEN_STATUSES:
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
    if ready:
        for cid, label in _all_categories().items():
            uid = assignees.get(cid)
            user = users.get(uid) if uid else None
            categories.append({
                "id": cid,
                "label": label,
                "builtin": cid in CATEGORY_IDS,
                "assigneeId": uid if user else None,
                "assigneeName": _display_name(user) if user else "",
            })
    return {
        "ready": ready,
        "canManage": me.is_admin,
        "categories": categories,
        "statuses": [{"id": key, "label": label} for key, label in STATUSES],
        "priorities": [{"id": key, "label": label} for key, label in PRIORITIES],
        "problems": list(PROBLEMS),
        "users": _eligible_users(users),
        "me": {"id": me.user_id, "name": _display_name(current, me.display_name)},
    }


@router.post("/api/support/categories")
def add_category(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_admin)):
    """Добавить свою категорию (только администратор)."""
    _require_ready()
    label = _clean_text(body.get("label"), MAX_CATEGORY, "Название категории")
    if not label:
        raise HTTPException(400, "Укажите название категории")
    existing = _find_category_by_label(label)
    if existing:
        raise HTTPException(400, "Такая категория уже есть")
    _new_category(label, me.user_id)
    _notify_changed()
    return support_meta(me)


@router.put("/api/support/assignees")
def set_assignees(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_admin)):
    """Назначить исполнителя на категорию (только администратор). Открытые обращения категории следуют за настройкой."""
    _require_ready()
    raw = body.get("assignees")
    if not isinstance(raw, dict):
        raise HTTPException(400, "Неверный список исполнителей")
    users = _users_map()
    categories = _all_categories()
    normalized: Dict[str, Optional[str]] = {}
    for category, value in raw.items():
        if category not in categories:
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
    for category in categories:
        if category not in normalized:
            continue
        uid = normalized[category]
        changed = db.conn.fetch_all(
            "UPDATE support_tickets SET assignee_id = %s, updated_at = NOW() "
            "WHERE category = %s AND status = ANY(%s) AND assignee_id IS DISTINCT FROM %s "
            "RETURNING *",
            (uid, category, list(OPEN_STATUSES), uid),
        ) or []
        if uid:
            for row in changed:
                _notify_assigned(row, users, categories, uid, reassigned=True)
    _notify_changed()
    return support_meta(me)


# ─── Обращения ───────────────────────────────────────────────────────────────

@router.get("/api/support/waiting")
def support_waiting(me: Identity = Depends(require_support)):
    """Сколько обращений ждут ответа именно этого человека (специалиста или менеджера)."""
    if not _tables_ready():
        return {"total": 0}
    rows = db.conn.fetch_all(
        "SELECT id, manager_id, assignee_id FROM support_tickets "
        "WHERE status = ANY(%s) AND (manager_id = %s OR assignee_id = %s)",
        (list(OPEN_STATUSES), me.user_id, me.user_id),
    ) or []
    if not rows:
        return {"total": 0}
    ids = [int(row["id"]) for row in rows]
    last_author: Dict[int, str] = {}
    if _messages_ready():
        for msg in db.conn.fetch_all(
            "SELECT DISTINCT ON (ticket_id) ticket_id, author_id FROM support_messages "
            "WHERE ticket_id = ANY(%s) ORDER BY ticket_id, created_at DESC, id DESC",
            (ids,),
        ) or []:
            last_author[int(msg["ticket_id"])] = str(msg["author_id"])
    total = 0
    for row in rows:
        tid = int(row["id"])
        manager_id = str(row.get("manager_id") or "")
        assignee_id = str(row.get("assignee_id") or "")
        author = last_author.get(tid, manager_id)
        if me.user_id == assignee_id:
            if author != me.user_id:
                total += 1
        elif me.user_id == manager_id and assignee_id and author == assignee_id and author != me.user_id:
            total += 1
    return {"total": total}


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
    categories = _all_categories()
    where: list[str] = []
    params: list[Any] = []
    if status == "all":
        # Явный запрос всего списка (включая архив) — интерфейс держит его
        # локально, чтобы переключение вкладок и поиск были мгновенными.
        pass
    elif status:
        normalized = _normalize_filter_status(status)
        if normalized == "in_progress":
            where.append("status = ANY(%s)")
            params.append(list(OPEN_STATUSES))
        else:
            where.append("status = %s")
            params.append(normalized)
    else:
        # Без явного фильтра («Все») показываем только активные обращения:
        # решённые и закрытые архивные не должны засорять рабочий список.
        where.append("status = ANY(%s)")
        params.append(list(OPEN_STATUSES))
    if category:
        if category not in categories:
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
    tickets = [_ticket_view(row, users, categories) for row in rows]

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


def _get_ticket_row(ticket_id: int) -> Dict[str, Any]:
    row = db.conn.fetch_one("SELECT * FROM support_tickets WHERE id = %s", (ticket_id,))
    if not row:
        raise HTTPException(404, "Обращение не найдено")
    return row


@router.get("/api/support/tickets/{ticket_id}")
def get_ticket(ticket_id: int, me: Identity = Depends(require_support)):
    _require_ready()
    row = _get_ticket_row(ticket_id)
    users = _users_map()
    return {
        "ticket": _ticket_view(row, users, _all_categories()),
        "messages": _ticket_messages(ticket_id, users),
    }


@router.post("/api/support/tickets")
def create_ticket(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    _require_ready()
    category = _resolve_category_for_create(body, me)
    problem = _clean_text(body.get("problem"), MAX_PROBLEM, "Проблема")
    if not problem:
        raise HTTPException(400, "Укажите проблему")
    description = _clean_text(body.get("description"), MAX_DESCRIPTION, "Сообщение")
    tourist_name = _clean_text(body.get("touristName"), MAX_NAME, "Имя туриста")
    tourist_contact = _clean_text(body.get("touristContact"), MAX_CONTACT, "Контакт туриста")
    priority = str(body.get("priority") or "normal").strip()
    if priority not in PRIORITY_IDS:
        raise HTTPException(400, "Неизвестный приоритет")

    users = _users_map()
    categories = _all_categories()
    assignee_id = _assignees().get(category)
    if assignee_id and assignee_id not in users:
        assignee_id = None

    # Обращение создаётся сразу «в работе»: менеджер уже слушает туриста и пишет сюда.
    row = db.conn.fetch_one(
        "INSERT INTO support_tickets "
        "(category, problem, description, tourist_name, tourist_contact, priority, status, manager_id, assignee_id) "
        "VALUES (%s, %s, %s, %s, %s, %s, 'in_progress', %s, %s) RETURNING *",
        (category, problem, description, tourist_name, tourist_contact, priority, me.user_id, assignee_id),
    )
    if not row:
        raise HTTPException(500, "Не удалось сохранить обращение")
    if description and _messages_ready():
        db.conn.execute_query(
            "INSERT INTO support_messages (ticket_id, author_id, text) VALUES (%s, %s, %s)",
            (int(row["id"]), me.user_id, description),
        )
    _notify_assigned(row, users, categories, assignee_id)
    _notify_changed()
    return {"ticket": _ticket_view(row, users, categories)}


@router.post("/api/support/tickets/{ticket_id}/messages")
def add_message(ticket_id: int, body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    """Сообщение в переписке обращения: менеджер пишет специалисту, специалист отвечает менеджеру."""
    _require_ready()
    _require_messages_ready()
    row = _get_ticket_row(ticket_id)
    attachments = _clean_attachments(body.get("attachments"))
    if attachments and not _attachments_ready():
        raise HTTPException(503, "Вложения станут доступны после обновления схемы базы")
    text = _clean_text(body.get("text"), MAX_MESSAGE, "Сообщение")
    if not text and not attachments:
        raise HTTPException(400, "Напишите сообщение или прикрепите файл")
    if _attachments_ready():
        msg = db.conn.fetch_one(
            "INSERT INTO support_messages (ticket_id, author_id, text, attachments) VALUES (%s, %s, %s, %s) RETURNING *",
            (ticket_id, me.user_id, text, Json(attachments)),
        )
    else:
        msg = db.conn.fetch_one(
            "INSERT INTO support_messages (ticket_id, author_id, text) VALUES (%s, %s, %s) RETURNING *",
            (ticket_id, me.user_id, text),
        )
    if not msg:
        raise HTTPException(500, "Не удалось сохранить сообщение")
    db.conn.execute_query("UPDATE support_tickets SET updated_at = NOW() WHERE id = %s", (ticket_id,))
    if attachments:
        try:
            from app.modules.files.uploads import mark_uploads_used  # поздний импорт: тянет файлы
            mark_uploads_used(attachments)
        except Exception:  # noqa: BLE001 — реестр загрузок не должен ронять отправку
            log.warning("support ticket %s: mark uploads used failed", ticket_id, exc_info=True)

    users = _users_map()
    author_name = _display_name(users.get(me.user_id), me.display_name)
    manager_id = str(row.get("manager_id") or "")
    assignee_id = str(row.get("assignee_id") or "")
    recipients = {uid for uid in (manager_id, assignee_id) if uid and uid != me.user_id}
    if text:
        preview = text if len(text) <= 220 else f"{text[:217]}…"
    else:
        names = ", ".join(str(item.get("name") or "файл") for item in attachments[:3])
        preview = f"📎 {names}{'…' if len(attachments) > 3 else ''}"
    for uid in recipients:
        _notify_user(uid, f"Техподдержка · обращение #{ticket_id}: {author_name}: {preview}", ticket_id)
    _notify_changed()
    return {"message": _message_view(msg, users)}


@router.patch("/api/support/tickets/{ticket_id}")
def update_ticket(ticket_id: int, body: Dict[str, Any] = Body(...), me: Identity = Depends(require_support)):
    _require_ready()
    existing = _get_ticket_row(ticket_id)
    old_status = _normalize_status(existing.get("status"))

    if ("category" in body or "assigneeId" in body) and not me.is_admin:
        raise HTTPException(403, "Передачу обращения может менять только администратор")
    if "assigneeId" in body:
        raise HTTPException(400, "Технический специалист назначается по категории в настройках")

    updates: Dict[str, Any] = {}
    users = _users_map()
    categories = _all_categories()
    if body.get("take") is True and "status" not in body:
        body = {**body, "status": "in_progress"}
    if "status" in body:
        status = _normalize_status(body.get("status"))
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
        if category not in categories:
            raise HTTPException(400, "Неизвестная категория обращения")
        updates["category"] = category
        assignee_id = _assignees().get(category)
        target = users.get(assignee_id) if assignee_id else None
        updates["assignee_id"] = assignee_id if target and _can_access(target) else None
    if "problem" in body:
        problem = _clean_text(body.get("problem"), MAX_PROBLEM, "Проблема")
        if not problem:
            raise HTTPException(400, "Укажите проблему")
        updates["problem"] = problem
    if "description" in body:
        updates["description"] = _clean_text(body.get("description"), MAX_DESCRIPTION, "Сообщение")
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

    old_assignee = str(existing["assignee_id"]) if existing.get("assignee_id") else None
    new_assignee = str(row["assignee_id"]) if row.get("assignee_id") else None
    if new_assignee and new_assignee != old_assignee:
        _notify_assigned(row, users, categories, new_assignee, reassigned=bool(old_assignee))

    # Специалист решил проблему клиента — менеджеру-создателю приходит отдельная отбивка.
    new_status = _normalize_status(row.get("status"))
    manager_id = str(row.get("manager_id") or "")
    if (
        new_status in ("resolved", "closed")
        and old_status not in ("resolved", "closed")
        and manager_id
        and manager_id != me.user_id
    ):
        actor_name = _display_name(users.get(me.user_id), me.display_name)
        is_assignee = bool(new_assignee) and new_assignee == me.user_id
        who = "Специалист" if is_assignee else "Сотрудник"
        problem = str(row.get("problem") or "обращение")
        if new_status == "resolved":
            text = f"Техподдержка: проблема решена — обращение #{ticket_id} «{problem}». {who}: {actor_name}"
        else:
            text = f"Техподдержка: обращение #{ticket_id} «{problem}» закрыто. {who}: {actor_name}"
        if row.get("tourist_name"):
            text += f". Турист: {row['tourist_name']}"
        _notify_user(manager_id, text, ticket_id)

    _notify_changed()
    return {"ticket": _ticket_view(row, users, categories)}
