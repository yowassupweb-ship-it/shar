"""Приём заявок, рабочий список и управление распределением."""

from __future__ import annotations

import json
import logging
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request

from app.core import kv, schema
from app.core.db import db
from app.core.db.connection import Json
from app.core.realtime import sse_manager
from app.core.security import Identity, current_identity
from app.modules.chats.access import participant_ids
from app.modules.chats.cache import _get_chat_cached
from app.modules.chats.chat_notifications import send_notification_message
from app.modules.integrations.cards import post_card, update_card
from app.modules.integrations.router import _require_integration_key
from app.modules.workspace.store import table_ready

from .routing import (
    BUILTIN, MODES, MOSCOW, SETTINGS_KEY, absent_on, assign, can_manage, can_work, clean_absences, clean_sources,
    duty_on, managers, next_in_queue, settings, week_start,
)

router = APIRouter()
log = logging.getLogger("shar.leads")

SOURCE = "leads"
AUTHOR = "Заявки"
KINDS = {"callback": "Заявка", "question": "Вопрос", "custom": "Подбор маршрута", "review": "Отзыв"}
STATUSES = ("new", "work", "done")

schema.register("site_leads", """
CREATE TABLE IF NOT EXISTS site_leads (
    id TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    kind TEXT NOT NULL,
    data JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    assignee_id TEXT,
    chat_id TEXT,
    message_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ,
    updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_site_leads_created ON site_leads (created_at DESC);
""")

# Календарь назначений: кто отвечает за сайт в какие дни. Недельный график дежурств
# (routing.settings → rules[site].duty) остаётся совместимым: читаем его как «старые»
# назначения, а назначение на целую неделю для одного человека пишем и туда.
schema.register("lead_assignments", """
CREATE TABLE IF NOT EXISTS lead_assignments (
    id TEXT PRIMARY KEY,
    site TEXT NOT NULL,
    user_id TEXT NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    start_time TEXT,
    end_time TEXT,
    kind TEXT NOT NULL DEFAULT 'duty',
    lead_id TEXT,
    created_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lead_assignments_range ON lead_assignments (site, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_lead_assignments_user ON lead_assignments (user_id, start_date, end_date);
""")

# Поля формы → подпись в карточке, в порядке показа (как в письме менеджерам).
FIELDS = [
    ("name", "Имя"), ("phone", "Телефон"), ("email", "E-mail"), ("where", "Куда"), ("date", "Желаемая дата"),
    ("count", "Размер группы"), ("question", "Вопрос"), ("contact", "Как связаться"), ("organization", "Организация"),
    ("tour", "Тур (из отзыва)"), ("text", "Отзыв"), ("comment", "Комментарий"),
]
LIMITS = {"name": 120, "phone": 40, "email": 160, "comment": 2000, "date": 40, "count": 40, "where": 160,
          "question": 3000, "contact": 160, "organization": 160, "tour": 300, "text": 5000}


# ─── Доступ ──────────────────────────────────────────────────────────────────

def _has_tool(me: Identity) -> bool:
    return me.is_admin or can_work(db.get_user(me.user_id) or {})


def _can_manage(me: Identity) -> bool:
    return me.is_admin or can_manage(db.get_user(me.user_id) or {})


def require_tool(me: Identity = Depends(current_identity)) -> Identity:
    if not _has_tool(me):
        raise HTTPException(403, "Нет доступа к заявкам")
    return me


def require_management(me: Identity = Depends(current_identity)) -> Identity:
    if not _can_manage(me):
        raise HTTPException(403, "Нет доступа к управлению заявками")
    return me


@router.get("/api/leads/settings")
def get_settings(me: Identity = Depends(require_tool)):
    s = settings()
    chats = {}
    for site, chat_id in s["routes"].items():
        chat = _get_chat_cached(chat_id) if chat_id else None
        chats[site] = {"id": chat_id, "title": (chat or {}).get("title") or (chat or {}).get("name")} if chat_id else None
    last = dict.fromkeys(s["sources"])
    overview = {}
    for row in db.conn.fetch_all(
        "SELECT site, max(created_at) AS at, count(*) FILTER (WHERE status = 'new') AS waiting, "
        "count(*) FILTER (WHERE status != 'done' AND assignee_id IS NULL) AS unassigned FROM site_leads GROUP BY site"
    ):
        if row["site"] in last and row["at"]:
            last[row["site"]] = row["at"].isoformat()
            overview[row["site"]] = {"waiting": row["waiting"], "unassigned": row["unassigned"]}
    view = {
        "routes": s["routes"], "chats": chats, "sites": {id_: entry["label"] for id_, entry in s["sources"].items()},
        "lastReceived": last, "sources": s["sources"], "canManage": _can_manage(me),
    }
    if view["canManage"]:
        people = managers()
        now = datetime.now(timezone.utc)
        current_week, current_day = week_start(now).isoformat(), now.astimezone(MOSCOW).date().isoformat()
        absent = absent_on(s["absences"], current_day)
        present = people.keys() - absent.keys()
        rules = {}
        for site, rule in s["rules"].items():
            rules[site] = {
                **rule, "nextId": next_in_queue(rule, present),
                "currentDutyId": duty_on(rule["duty"].get(current_week), present, absent),
            }
        view.update(
            rules=rules, revision=s["revision"], currentWeek=current_week, currentDay=current_day,
            overview=overview, absences=s["absences"],
            managers=[{"id": id_, "name": u.get("name") or u.get("username") or id_} for id_, u in people.items()],
        )
    return view


def _clean_rule(raw: dict, previous: dict, eligible: dict) -> dict:
    if not isinstance(raw, dict):
        raise HTTPException(400, "Неверные настройки распределения")
    mode = raw.get("mode", previous["mode"])
    if mode not in MODES:
        raise HTTPException(400, "Выберите способ распределения")
    queue = raw.get("queue", previous["queue"])
    if not isinstance(queue, list) or any(not isinstance(uid, str) for uid in queue) or len(queue) != len(set(queue)):
        raise HTTPException(400, "Очередь должна состоять из разных сотрудников")
    if any(uid not in eligible and uid not in previous["queue"] for uid in queue):
        raise HTTPException(400, "Для сотрудника нужен доступ к «Заявкам»")
    if mode == "queue" and not set(queue) & eligible.keys():
        raise HTTPException(400, "Добавьте в очередь хотя бы одного сотрудника")
    duty = raw.get("duty", previous["duty"])
    if not isinstance(duty, dict):
        raise HTTPException(400, "Неверный график")
    for week, uid in duty.items():
        try:
            day = date.fromisoformat(week)
        except ValueError:
            raise HTTPException(400, "Укажите понедельник в формате ГГГГ-ММ-ДД") from None
        if day.isoformat() != week or day.weekday() != 0 or not isinstance(uid, str):
            raise HTTPException(400, "Укажите понедельник и дежурного")
        if uid not in eligible and uid != previous["duty"].get(week):
            raise HTTPException(400, "Для дежурного нужен доступ к «Заявкам»")
    return {
        "mode": mode, "queue": queue, "duty": duty,
        "nextId": previous.get("nextId") if queue == previous["queue"] else next(iter(queue), None),
    }


@router.put("/api/leads/settings")
def put_settings(body: dict = Body(...), me: Identity = Depends(require_management)):
    eligible = managers()

    def save(raw):
        state = settings(raw)
        if "revision" in body and body["revision"] != state["revision"]:
            raise HTTPException(409, "Настройки уже изменились. Обновите страницу и повторите")
        sources = clean_sources(body["sources"], state["sources"]) if "sources" in body else state["sources"]
        routes = body.get("routes", state["routes"])
        if not isinstance(routes, dict):
            raise HTTPException(400, "Неверные настройки чатов")
        normalized_routes = dict(state["routes"])
        for source, chat in routes.items():
            if source not in sources:
                raise HTTPException(400, "Неизвестный источник")
            chat_id = str(chat or "").strip() or None
            if chat_id and chat_id != state["routes"].get(source) and not _get_chat_cached(chat_id):
                raise HTTPException(400, f"Чат для «{sources[source]['label']}» не найден")
            normalized_routes[source] = chat_id
        configs = body.get("rules", {})
        if not isinstance(configs, dict) or set(configs) - set(sources):
            raise HTTPException(400, "Неизвестный источник для распределения")
        previous_rules = state["rules"]
        empty = {"mode": "manual", "queue": [], "duty": {}, "nextId": None}
        rules = {site: previous_rules.get(site, empty) for site in sources}
        for site, config in configs.items():
            rules[site] = _clean_rule(config, rules[site], eligible)
        absences = clean_absences(body["absences"], state["absences"], eligible) if "absences" in body else state["absences"]
        return {**state, "sources": sources, "routes": normalized_routes, "rules": rules, "absences": absences,
                "revision": state["revision"] + 1}

    kv.update(SETTINGS_KEY, {}, save)
    _changed(None)
    return get_settings(me)


# ─── Календарь назначений ────────────────────────────────────────────────────

ASSIGNMENT_KINDS = ("duty", "lead")
WEEK = timedelta(days=6)
ASSIGNMENT_LIMIT_DAYS = 366


def _day(value: str, title: str) -> date:
    try:
        day = date.fromisoformat(str(value))
    except (TypeError, ValueError):
        raise HTTPException(400, f"Укажите {title} в формате ГГГГ-ММ-ДД") from None
    if day.isoformat() != str(value):
        raise HTTPException(400, f"Укажите {title} в формате ГГГГ-ММ-ДД")
    return day


def _assignment_range(start_raw: str, end_raw: str) -> tuple[date, date]:
    start, end = _day(start_raw, "начало периода"), _day(end_raw, "конец периода")
    if end < start:
        raise HTTPException(400, "Конец периода не может быть раньше начала")
    if (end - start).days > ASSIGNMENT_LIMIT_DAYS:
        raise HTTPException(400, "Период не может быть длиннее года")
    return start, end


def _dt(value: Any) -> str:
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def _assignment_view(row: dict, users: Dict[str, dict]) -> dict:
    user = users.get(str(row["user_id"])) or {}
    return {
        "id": str(row["id"]), "site": row["site"], "userId": str(row["user_id"]),
        "userName": user.get("name") or user.get("username") or str(row["user_id"]),
        "start": _dt(row["start_date"]), "end": _dt(row["end_date"]),
        "startTime": row.get("start_time") or None, "endTime": row.get("end_time") or None,
        "kind": row.get("kind") or "duty", "leadId": row.get("lead_id") or None,
        "createdBy": row.get("created_by") or None, "legacy": False,
    }


def _legacy_assignments(state: dict, start: date, end: date, site: str = "") -> list:
    """Недельный график дежурств старого вида — те же назначения, только на всю неделю.

    Новое назначение на ту же неделю и того же человека важнее: старую запись не показываем,
    чтобы в календаре не было двух одинаковых строк.
    """
    result = []
    for site_id, rule in state["rules"].items():
        if site and site_id != site:
            continue
        for week, uid in (rule.get("duty") or {}).items():
            if not uid:
                continue
            try:
                monday = date.fromisoformat(str(week))
            except (TypeError, ValueError):
                continue  # старые/битые ключи не должны ломать весь календарь
            if monday.isoformat() != str(week):
                continue
            sunday = monday + WEEK
            if sunday < start or monday > end:
                continue
            result.append((site_id, str(uid), monday, sunday))
    return result


@router.get("/api/leads/assignments")
def list_assignments(
    from_: str = Query("", alias="from"), to: str = Query("", alias="to"), site: str = "",
    me: Identity = Depends(require_tool),
):
    """Назначения на диапазон дат: новые из таблицы плюс старый недельный график дежурств."""
    state = settings()
    if site and site not in state["sources"]:
        raise HTTPException(400, "Неизвестный сайт")
    start, end = _assignment_range(from_, to)
    users = _users_by_id()
    items = []
    if table_ready("lead_assignments"):
        sql = "SELECT * FROM lead_assignments WHERE start_date <= %s AND end_date >= %s"
        params: list = [end, start]
        if site:
            sql += " AND site = %s"
            params.append(site)
        sql += " ORDER BY start_date, start_time NULLS FIRST, user_id"
        for row in db.conn.fetch_all(sql, tuple(params)) or []:
            items.append(_assignment_view(dict(row), users))
    for site_id, uid, monday, sunday in _legacy_assignments(state, start, end, site):
        # Новое назначение важнее старой недели, только если покрывает её целиком:
        # назначение на один вторник не должно прятать дежурство на остальные дни.
        if any(item["site"] == site_id and item["userId"] == uid
               and item["start"] <= monday.isoformat() and item["end"] >= sunday.isoformat() for item in items):
            continue
        user = users.get(uid) or {}
        items.append({
            "id": f"legacy:{site_id}:{monday.isoformat()}", "site": site_id, "userId": uid,
            "userName": user.get("name") or user.get("username") or uid,
            "start": monday.isoformat(), "end": sunday.isoformat(), "startTime": None, "endTime": None,
            "kind": "duty", "leadId": None, "createdBy": None, "legacy": True,
        })
    items.sort(key=lambda a: (a["start"], a["startTime"] or "", a["userName"], a["site"]))
    return {"assignments": items, "revision": state["revision"]}


def _clock(value: Any, title: str) -> Optional[str]:
    if value in (None, ""):
        return None
    if not isinstance(value, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value):
        raise HTTPException(400, f"Укажите {title} в формате ЧЧ:ММ")
    return value


def _sync_weekly_duty(site: str, user_id: str, start: date, end: date) -> int:
    """Назначение на целую неделю одному человеку — это и есть недельный график дежурств.

    Так автоназначение заявок (routing.assign) видит новые назначения без отдельной миграции.
    Дробные недели и несколько человек в недельном графике не выражаются — остаются в календаре.
    """
    monday = start + timedelta(days=(7 - start.weekday()) % 7)
    weeks = []
    while monday + WEEK <= end:
        weeks.append(monday.isoformat())
        monday += timedelta(days=7)
    if not weeks:
        return 0

    def save(raw):
        state = settings(raw)
        rule = state["rules"].get(site) or {"mode": "manual", "queue": [], "duty": {}}
        duty = dict(rule.get("duty") or {})
        changed = False
        for week in weeks:
            if duty.get(week) != user_id:
                duty[week] = user_id
                changed = True
        if not changed:
            return state
        return {**state, "rules": {**state["rules"], site: {**rule, "duty": duty}}, "revision": state["revision"] + 1}

    kv.update(SETTINGS_KEY, {}, save)
    return len(weeks)


@router.post("/api/leads/assignments")
def create_assignments(body: Dict[str, Any] = Body(...), me: Identity = Depends(require_management)):
    """Назначить людей на сайт в дни [start..end]; время необязательно."""
    if not table_ready("lead_assignments"):
        raise HTTPException(503, "Календарь назначений станет доступен после обновления схемы")
    state = settings()
    site = str(body.get("site") or "")
    if site not in state["sources"]:
        raise HTTPException(400, "Выберите сайт")
    raw_users = body.get("userIds")
    if not isinstance(raw_users, list) or not raw_users or len(raw_users) > 50:
        raise HTTPException(400, "Выберите хотя бы одного сотрудника")
    eligible = managers()
    user_ids: list[str] = []
    for raw in raw_users:
        uid = str(raw or "")
        if uid not in eligible:
            raise HTTPException(400, "У сотрудника должен быть доступ к «Заявкам»")
        if uid not in user_ids:
            user_ids.append(uid)
    start, end = _assignment_range(str(body.get("start") or ""), str(body.get("end") or body.get("start") or ""))
    start_time = _clock(body.get("startTime"), "начало времени")
    end_time = _clock(body.get("endTime"), "конец времени")
    if (start_time is None) != (end_time is None):
        raise HTTPException(400, "Укажите и начало, и конец времени — или оставьте день без времени")
    if start_time and end_time and end_time <= start_time:
        raise HTTPException(400, "Конец времени должен быть позже начала")
    kind = str(body.get("kind") or "duty")
    if kind not in ASSIGNMENT_KINDS:
        raise HTTPException(400, "Неизвестный вид назначения")
    lead_id = str(body.get("leadId") or "").strip() or None
    if kind == "lead" and not lead_id:
        raise HTTPException(400, "Для назначения по заявке укажите заявку")

    rows = []
    for uid in user_ids:
        row = db.conn.fetch_one(
            "INSERT INTO lead_assignments (id, site, user_id, start_date, end_date, start_time, end_time, kind, lead_id, created_by) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING *",
            (str(uuid.uuid4()), site, uid, start, end, start_time, end_time, kind, lead_id, me.user_id),
        )
        rows.append(row)
    if kind == "duty" and len(user_ids) == 1:
        _sync_weekly_duty(site, user_ids[0], start, end)
    _changed(None)
    users = _users_by_id()
    return {
        "assignments": [_assignment_view(dict(row), users) for row in rows],
        "revision": settings()["revision"],
    }


@router.delete("/api/leads/assignments")
def cancel_assignments(
    user_id: str = Query("", alias="userId"), from_: str = Query("", alias="from"), to: str = Query("", alias="to"),
    site: str = "", me: Identity = Depends(require_management),
):
    """Снять все назначения человека за период — одним действием, без обхода дней."""
    state = settings()
    if not re.fullmatch(r"[\w.:-]{1,100}", user_id):
        raise HTTPException(400, "Выберите сотрудника")
    if site and site not in state["sources"]:
        raise HTTPException(400, "Неизвестный сайт")
    start, end = _assignment_range(from_, to)
    removed = trimmed = 0
    if table_ready("lead_assignments"):
        sql = "SELECT * FROM lead_assignments WHERE user_id = %s AND start_date <= %s AND end_date >= %s"
        params: list = [user_id, end, start]
        if site:
            sql += " AND site = %s"
            params.append(site)
        for row in db.conn.fetch_all(sql, tuple(params)) or []:
            # Отменяем только попавшие в период дни: назначение «на месяц» не исчезает целиком,
            # если снимают одну неделю — остальные дни остаются как были.
            before = row["start_date"] < start
            after = row["end_date"] > end
            if before and after:
                db.conn.execute_query("UPDATE lead_assignments SET end_date = %s WHERE id = %s",
                                      (start - timedelta(days=1), row["id"]))
                db.conn.execute_query(
                    "INSERT INTO lead_assignments (id, site, user_id, start_date, end_date, start_time, end_time, kind, lead_id, created_by) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                    (str(uuid.uuid4()), row["site"], row["user_id"], end + timedelta(days=1), row["end_date"],
                     row.get("start_time"), row.get("end_time"), row.get("kind") or "duty", row.get("lead_id"), row.get("created_by")),
                )
                trimmed += 1
            elif before:
                db.conn.execute_query("UPDATE lead_assignments SET end_date = %s WHERE id = %s",
                                      (start - timedelta(days=1), row["id"]))
                trimmed += 1
            elif after:
                db.conn.execute_query("UPDATE lead_assignments SET start_date = %s WHERE id = %s",
                                      (end + timedelta(days=1), row["id"]))
                trimmed += 1
            else:
                db.conn.execute_query("DELETE FROM lead_assignments WHERE id = %s", (row["id"],))
                removed += 1

    removed_legacy = [0]

    def save(raw):
        current = settings(raw)
        rules = dict(current["rules"])
        changed = False
        for site_id, rule in rules.items():
            if site and site_id != site:
                continue
            duty = dict(rule.get("duty") or {})
            for week, uid in list(duty.items()):
                if str(uid) != user_id:
                    continue
                try:
                    monday = date.fromisoformat(week)
                except (TypeError, ValueError):
                    continue
                if monday.isoformat() != week or monday + WEEK < start or monday > end:
                    continue
                duty.pop(week, None)
                removed_legacy[0] += 1
                changed = True
            if duty != (rule.get("duty") or {}):
                rules[site_id] = {**rule, "duty": duty}
        if not changed:
            return current
        return {**current, "rules": rules, "revision": current["revision"] + 1}

    saved = kv.update(SETTINGS_KEY, {}, save)
    if removed or trimmed or removed_legacy[0]:
        _changed(None)
    return {
        "removed": removed, "trimmed": trimmed, "legacyRemoved": removed_legacy[0],
        "total": removed + trimmed + removed_legacy[0], "revision": saved.get("revision", state["revision"]),
    }


# ─── Приём с сайта ───────────────────────────────────────────────────────────

def _clean(payload: Dict[str, Any], sources: dict) -> Dict[str, Any]:
    """Сайт уже всё проверил, но служебный ключ — не повод доверять размерам и типам."""
    s = lambda v, n: v.strip()[:n] if isinstance(v, str) else ""  # noqa: E731
    lead_id = s(payload.get("id"), 100)
    if not re.fullmatch(r"[A-Za-z0-9._:-]+", lead_id):
        raise HTTPException(status_code=400, detail="id is required")
    kind = s(payload.get("kind"), 20)
    site = s(payload.get("site"), 32) or "corp"
    if kind not in KINDS or site not in sources:
        raise HTTPException(status_code=400, detail="unknown kind or site")
    stamp = s(payload.get("createdAt"), 40)
    try:
        created = datetime.fromisoformat(stamp.replace("Z", "+00:00")) if stamp else datetime.now(timezone.utc)
    except ValueError:
        raise HTTPException(400, "invalid createdAt") from None
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    raw = payload.get("fields") if isinstance(payload.get("fields"), dict) else {}
    fields = {k: s(raw.get(k), n) for k, n in LIMITS.items() if s(raw.get(k), n)}
    tour_raw = payload.get("tour") if isinstance(payload.get("tour"), dict) else None
    tour = {"id": s(tour_raw.get("id"), 20), "title": s(tour_raw.get("title"), 300)} if tour_raw and s(tour_raw.get("id"), 20) else None
    return {
        "id": lead_id, "kind": kind, "site": site, "fields": fields, "tour": tour,
        "tours": s(payload.get("tours"), 3000) or None, "page": s(payload.get("page"), 300),
        "pageName": s(payload.get("pageName"), 200) or None, "source": s(payload.get("source"), 60),
        "createdAt": created.isoformat(),
        "consentAt": s(payload.get("consentAt"), 40) or None,
    }


def _card_id(lead_id: str) -> str:
    # Свой id карточки из id заявки: повторная доставка вставляет ту же строку — и ничего не делает.
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"shar:site-lead:{lead_id}"))


def _who(lead: Dict[str, Any]) -> str:
    f = lead["fields"]
    return f.get("name") or f.get("contact") or f.get("phone") or f.get("email") or ""


def _summary(lead: Dict[str, Any]) -> str:
    """Текст карточки для превью в списке чатов, поиска и пуша («с сайта» — уже в имени автора)."""
    head = KINDS[lead["kind"]]
    who = _who(lead)
    bits = [b for b in (who, lead["fields"].get("phone") if who != lead["fields"].get("phone") else None, lead["tour"]["title"] if lead.get("tour") else None) if b]
    return f"{head}: {', '.join(bits)}" if bits else head


def _card(lead: Dict[str, Any], source: dict, status: str, assignee: Optional[dict] = None) -> Dict[str, Any]:
    base = source.get("url")
    f = lead["fields"]
    title = _who(lead) or KINDS[lead["kind"]]
    # Телефон и почта — отдельной строкой ссылок; поле, ставшее заголовком, не повторяем.
    rows = [[label, f[key]] for key, label in FIELDS if f.get(key) and key not in ("phone", "email") and f[key] != title]
    if lead.get("tours"):
        rows.append(["Туры из избранного", lead["tours"]])
    links = []
    if base and lead.get("tour"):
        links.append({"label": f"{lead['tour']['title']} (№ {lead['tour']['id']})", "url": f"{base}/tour/{lead['tour']['id']}"})
    if base and lead.get("page", "").startswith("/"):
        links.append({"label": lead.get("pageName") or "Страница заявки", "url": base + lead["page"]})
    routing = lead.get("routing") or {}
    return {
        "kind": "lead", "leadId": lead["id"], "type": KINDS[lead["kind"]], "site": source["label"],
        "title": title, "phone": f.get("phone"), "email": f.get("email"),
        "rows": rows, "links": links, "status": status,
        "assigneeId": (assignee or {}).get("id"), "assigneeName": (assignee or {}).get("name"),
        "assignmentMode": routing.get("mode"), "dutyId": routing.get("dutyId"),
    }


def _involved(chat_id: Optional[str]) -> set:
    """Кому важны изменения заявок: у кого есть приложение (и админы) и участники чата, куда заявка пришла."""
    ids = {str(u["id"]) for u in (db.get_users() or []) if u.get("id") and (
        can_work(u))}
    chat = _get_chat_cached(chat_id) if chat_id else None
    if chat:
        ids |= set(participant_ids(chat))
    return ids


def _changed(chat_id: Optional[str]) -> None:
    """Событие leads_changed: счётчики невзятых заявок на значке и на иконке приложения обновятся сразу."""
    for uid in _involved(chat_id):
        try:
            sse_manager.push(uid, {"type": "leads_changed"})
        except Exception:  # noqa: BLE001 — счётчик догонит при следующем запросе
            pass


@router.get("/api/leads/waiting")
def leads_waiting(me: Identity = Depends(current_identity)):
    if _can_manage(me):
        row = db.conn.fetch_one("SELECT count(*) AS n FROM site_leads WHERE status = 'new'") or {}
        return {"total": int(row.get("n") or 0)}
    personal = "assignee_id = %s OR data->'routing'->>'dutyId' = %s"
    if _has_tool(me):
        row = db.conn.fetch_one(
            f"SELECT count(*) AS n FROM site_leads WHERE status = 'new' AND (assignee_id IS NULL OR {personal})",
            (me.user_id, me.user_id),
        ) or {}
        return {"total": int(row.get("n") or 0)}
    rows = db.conn.fetch_all(
        "SELECT chat_id, count(*) AS n FROM site_leads WHERE status = 'new' AND chat_id IS NOT NULL "
        "AND assignee_id IS NULL GROUP BY chat_id"
    )
    total = 0
    for row in rows:
        chat = _get_chat_cached(str(row["chat_id"]))
        if chat and me.user_id in participant_ids(chat):
            total += int(row["n"])
    return {"total": total}


def _tell(uid: str, lead_id: str, key: str, text: str) -> None:
    message_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"shar:lead-notice:{uid}:{lead_id}:{key}"))
    try:
        send_notification_message(uid, {
            "content": text, "notificationType": "lead",
            "metadata": {"linkedLeadId": lead_id},
        }, message_id=message_id)
    except Exception:
        log.warning("lead %s: notification delivery failed", lead_id, exc_info=True)


@router.post("/api/integrations/leads")
def receive_lead(request: Request, payload: Dict[str, Any] = Body(...)):
    """Сохранить входящее обращение. Повтор доставки не сдвигает очередь."""
    _require_integration_key(request)
    people = managers()
    now = datetime.now(timezone.utc)
    received = {}

    def insert(raw, cur):
        s = settings(raw)
        lead = _clean(payload, s["sources"])
        site, external_id = lead["site"], lead["id"]
        source = s["sources"][site]
        lead_id = external_id
        cur.execute("SELECT * FROM site_leads WHERE id = %s", (lead_id,))
        existing = cur.fetchone()
        if site not in BUILTIN or (existing and existing["site"] != site):
            lead_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"shar:lead:{site}:{external_id}"))
            cur.execute("SELECT * FROM site_leads WHERE id = %s", (lead_id,))
            existing = cur.fetchone()
        received.update(externalId=external_id, source=source)
        if existing:
            received.update(row=existing, duplicate=True)
            return raw
        if not source["enabled"]:
            raise HTTPException(400, "Источник выключен")
        rule = s["rules"][site]
        assignee, routing, after = assign(cur, lead, rule, set(people), now, s["absences"])
        lead.update(id=lead_id, routing={**routing, "initialAssigneeId": assignee})
        cur.execute(
            "INSERT INTO site_leads (id, site, kind, data, created_at, assignee_id, chat_id) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING *",
            (lead_id, site, lead["kind"], Json(lead), lead["createdAt"], assignee, s["routes"].get(site)),
        )
        received.update(row=cur.fetchone(), duplicate=False)
        return {**raw, "rules": {**s["rules"], site: after}} if after != rule else raw

    kv.update_with_cursor(SETTINGS_KEY, {}, insert)
    row = received["row"]
    lead = row["data"]
    lead_id, chat_id, message_id = row["id"], row["chat_id"], row["message_id"]
    duplicate = received["duplicate"]
    if chat_id and not message_id and _get_chat_cached(chat_id):
        try:
            owner = people.get(str(row["assignee_id"])) if row["assignee_id"] else None
            msg = post_card(chat_id, source=SOURCE, author_name=AUTHOR, content=_summary(lead),
                            card=_card(lead, received["source"], row["status"], owner), message_id=_card_id(lead_id))
            message_id = msg["id"]
            db.conn.execute_query("UPDATE site_leads SET message_id = %s WHERE id = %s", (message_id, lead_id))
        except HTTPException as e:
            log.warning("lead %s: card not posted: %s", lead_id, e.detail)
    routing = lead.get("routing") or {}
    owner = routing.get("initialAssigneeId")
    duty = routing.get("dutyId")
    if owner in people:
        _tell(owner, lead_id, "assigned", "Вам назначено повторное обращение" if routing.get("previousLeadId") else "Вам назначена новая заявка")
    if duty in people and duty != owner:
        _tell(duty, lead_id, "duty", "Повторное обращение от клиента прошлой недели")
    if routing.get("mode") in ("queue", "duty") and not owner:
        for uid, user in people.items():
            if can_manage(user):
                _tell(uid, lead_id, "unassigned", "Новая заявка осталась без ответственного")
    if not duplicate:
        _changed(chat_id)
    if duplicate and row["message_id"]:
        return {"ok": True, "id": received["externalId"], "duplicate": True}
    return {"ok": True, "id": received["externalId"], "duplicate": duplicate, "chat": bool(message_id)}


# ─── Приложение ──────────────────────────────────────────────────────────────

def _view(row: dict, users: Dict[str, dict], sources: dict) -> dict:
    data = row.get("data") or {}
    assignee = users.get(str(row.get("assignee_id") or ""))
    routing = data.get("routing") or {}
    public = {k: v for k, v in data.items() if k != "routing"}
    return {
        **public, "id": row["id"], "dutyId": routing.get("dutyId"), "previousLeadId": routing.get("previousLeadId"),
        "assignmentMode": routing.get("mode"), "manualAssignment": bool(routing.get("manualAssignment")),
        "status": row.get("status") or "new",
        "assigneeId": row.get("assignee_id"), "assigneeName": (assignee or {}).get("name") if assignee else None,
        "chatId": row.get("chat_id"), "messageId": row.get("message_id"),
        "createdAt": (row["created_at"].isoformat() if hasattr(row.get("created_at"), "isoformat") else data.get("createdAt")),
        "updatedAt": row["updated_at"].isoformat() if hasattr(row.get("updated_at"), "isoformat") else None,
        "siteLabel": (sources.get(row.get("site")) or {}).get("label", row.get("site")), "kindLabel": KINDS.get(row.get("kind"), row.get("kind")),
    }


def _users_by_id() -> Dict[str, dict]:
    return {str(u["id"]): u for u in (db.get_users(include_disabled=True) or []) if u.get("id")}


@router.get("/api/leads")
def list_leads(status: str = "", site: str = "", q: str = "", scope: str = "", limit: int = 50, offset: int = 0, me: Identity = Depends(require_tool)):
    where, params = [], []
    sources = settings()["sources"]
    if scope == "mine":
        where.append("(assignee_id = %s OR data->'routing'->>'dutyId' = %s)")
        params.extend((me.user_id, me.user_id))
    elif scope == "unassigned":
        where.append("assignee_id IS NULL AND status <> 'done'")
    elif scope == "repeat":
        where.append("data->'routing'->>'previousLeadId' IS NOT NULL")
    if site:
        where.append("site = %s")
        params.append(site)
    if q.strip():
        where.append("data::text ILIKE %s")
        params.append(f"%{q.strip()[:100]}%")
    criteria = " WHERE " + " AND ".join(where) if where else ""
    counts = {r["status"]: int(r["n"]) for r in db.conn.fetch_all(
        "SELECT status, count(*) AS n FROM site_leads" + criteria + " GROUP BY status", tuple(params),
    )}
    if status in STATUSES:
        where.append("status = %s")
        params.append(status)
    sql = "SELECT * FROM site_leads" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY created_at DESC, id DESC LIMIT %s OFFSET %s"
    size = max(1, min(limit, 300))
    params.extend((size + 1, max(0, offset)))
    rows = db.conn.fetch_all(sql, tuple(params)) or []
    users = _users_by_id()
    return {"leads": [_view(dict(r), users, sources) for r in rows[:size]], "counts": {s: counts.get(s, 0) for s in STATUSES}, "hasMore": len(rows) > size}


@router.get("/api/leads/{lead_id}")
def get_lead(lead_id: str, me: Identity = Depends(require_tool)):
    row = db.conn.fetch_one("SELECT * FROM site_leads WHERE id = %s", (lead_id,))
    if not row:
        raise HTTPException(404, "Заявка не найдена")
    return {"lead": _view(dict(row), _users_by_id(), settings()["sources"])}


@router.patch("/api/leads/{lead_id}")
def change_lead(lead_id: str, body: Dict[str, Any] = Body(...), me: Identity = Depends(current_identity)):
    """Статус и ответственный. `take: true` — «Беру» (ответственный — я, статус «в работе»)."""
    row = db.conn.fetch_one("SELECT * FROM site_leads WHERE id = %s", (lead_id,))
    if not row:
        raise HTTPException(status_code=404, detail="Lead not found")
    row = dict(row)
    in_chat = False
    if row.get("chat_id"):
        chat = _get_chat_cached(str(row["chat_id"]))
        in_chat = bool(chat) and me.user_id in participant_ids(chat)
    if not in_chat and not _has_tool(me):
        raise HTTPException(status_code=403, detail="Нет доступа к заявке")

    status = row["status"] or "new"
    assignee_id = row["assignee_id"]
    routing = row["data"].get("routing") or {}
    manage = _can_manage(me)
    protected = assignee_id and (routing.get("mode") in ("queue", "duty") or routing.get("manualAssignment"))
    if not manage and protected and me.user_id not in (assignee_id, routing.get("dutyId")):
        raise HTTPException(403, "У заявки уже есть ответственный")
    if "assigneeId" in body and not manage:
        raise HTTPException(403, "Назначать ответственных может руководитель")
    if body.get("take"):
        if status != "new":
            raise HTTPException(409, "Заявка уже в работе или закрыта")
        assignee_id, status = assignee_id or me.user_id, "work"
    if body.get("status") in STATUSES:
        status = body["status"]
        if status == "new":
            assignee_id = None
    data = row["data"]
    if "assigneeId" in body:
        assignee_id = str(body.get("assigneeId") or "") or None
        if assignee_id and assignee_id not in managers():
            raise HTTPException(400, "У сотрудника должен быть доступ к «Заявкам»")
        if not assignee_id and status == "work":
            status = "new"
        data = {**data, "routing": {**routing, "manualAssignment": bool(assignee_id)}}
    if (status, assignee_id, data) == (row["status"], row["assignee_id"], row["data"]):
        return {"lead": _view(row, _users_by_id(), settings()["sources"])}
    fresh = db.conn.fetch_one(
        "UPDATE site_leads SET status = %s, assignee_id = %s, data = %s, updated_at = now(), updated_by = %s "
        "WHERE id = %s AND updated_at IS NOT DISTINCT FROM %s RETURNING *",
        (status, assignee_id, Json(data), me.user_id, lead_id, row["updated_at"]),
    )
    if not fresh:
        raise HTTPException(409, "Заявка уже изменилась. Обновите её и повторите")
    assignee = db.get_user(assignee_id) if assignee_id else None
    if row["message_id"]:
        update_card(str(row["message_id"]), {
            "status": status, "assigneeId": assignee_id,
            "assigneeName": (assignee or {}).get("name") or (assignee or {}).get("username"),
            "manualAssignment": bool((data.get("routing") or {}).get("manualAssignment")),
        })
    if assignee_id and assignee_id != me.user_id and assignee_id != row["assignee_id"]:
        _tell(assignee_id, lead_id, fresh["updated_at"].isoformat(), "Вам передали заявку")
    _changed(row["chat_id"])
    return {"lead": _view(dict(fresh), _users_by_id(), settings()["sources"])}
