"""Настройки приёма и назначение ответственного за новую заявку."""

from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta, timezone
from urllib.parse import urlsplit

from fastapi import HTTPException

from app.core import kv
from app.core.db import db

TOOL = "site-leads"
MANAGE_TOOL = "manage-leads"
SETTINGS_KEY = "site_leads_settings"
MODES = ("manual", "queue", "duty")
MOSCOW = timezone(timedelta(hours=3))
BUILTIN = {
    "corp": {"label": "Корпоративный сайт", "url": "https://corp.vs-travel.ru", "enabled": True},
    "cruise": {"label": "Круизный сайт", "url": "https://cruise.vs-travel.ru", "enabled": True},
    "school": {"label": "Школьный сайт", "url": "https://school.vs-travel.ru", "enabled": True},
}


def tools(user: dict) -> list:
    return user.get("enabled_tools") or user.get("enabledTools") or []


def can_work(user: dict) -> bool:
    return user.get("role") == "admin" or TOOL in tools(user) or MANAGE_TOOL in tools(user)


def can_manage(user: dict) -> bool:
    return user.get("role") == "admin" or MANAGE_TOOL in tools(user)


def managers() -> dict[str, dict]:
    return {str(u["id"]): u for u in db.get_users() if u.get("id") and can_work(u)}


def settings(state: dict | None = None) -> dict:
    if state is None:
        state = kv.get(SETTINGS_KEY, {}) or {}
    sources = {**BUILTIN, **(state.get("sources") or {})}
    routes = state.get("routes") or {}
    rules = state.get("rules") or {}
    legacy = {"mode": state.get("mode", "manual"), "queue": state.get("queue", []),
              "duty": state.get("duty", {}), "nextId": state.get("nextId")}
    return {
        **state, "sources": sources, "routes": {site: routes.get(site) or None for site in sources},
        "rules": {site: rules.get(site, legacy) for site in sources},
        "absences": state.get("absences", []),
        "revision": state.get("revision", 0),
    }


def clean_sources(raw: dict, previous: dict) -> dict:
    if not isinstance(raw, dict) or len(set(raw) | set(previous)) > 50:
        raise HTTPException(400, "Можно настроить до 50 источников")
    result = dict(previous)
    for source_id, source in raw.items():
        if not re.fullmatch(r"[a-z][a-z0-9_-]{0,31}", source_id) or not isinstance(source, dict):
            raise HTTPException(400, "Код источника: латинские буквы, цифры, дефис или подчёркивание")
        label = str(source.get("label") or "").strip()
        url = str(source.get("url") or "").strip().rstrip("/")
        try:
            parts = urlsplit(url)
            valid_url = parts.scheme == "https" and parts.hostname and not parts.username and not parts.password
            valid_url = valid_url and not parts.query and not parts.fragment and not parts.path and not re.search(r"[\s\\]", url)
        except ValueError:
            valid_url = False
        if not label or len(label) > 80 or (url and (len(url) > 240 or not valid_url)):
            raise HTTPException(400, "Укажите название и HTTPS-адрес сайта без пути, например https://example.ru")
        result[source_id] = {"label": label, "url": url, "enabled": source.get("enabled") is not False}
    return result


def week_start(now: datetime) -> date:
    day = now.astimezone(MOSCOW).date()
    return day - timedelta(days=day.weekday())


def clean_absences(raw: list, previous: list, eligible: dict) -> list:
    if not isinstance(raw, list) or len(raw) > 1000:
        raise HTTPException(400, "Неверный список отсутствий")
    known = {entry["id"]: entry for entry in previous}
    result = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise HTTPException(400, "Неверное отсутствие")
        id_, person, substitute = (entry.get(key) for key in ("id", "userId", "substituteId"))
        kind = entry.get("kind")
        if not isinstance(id_, str) or not re.fullmatch(r"[\w-]{1,80}", id_) or not isinstance(person, str):
            raise HTTPException(400, "Выберите отсутствующего сотрудника")
        old = known.get(id_, {})
        if person not in eligible and person != old.get("userId"):
            raise HTTPException(400, "Отсутствующий сотрудник должен иметь доступ к заявкам")
        if substitute is not None and (not isinstance(substitute, str) or substitute == person or (
            substitute not in eligible and substitute != old.get("substituteId")
        )):
            raise HTTPException(400, "Выберите другого сотрудника с доступом к заявкам")
        start, end = entry.get("start"), entry.get("end")
        try:
            valid_dates = date.fromisoformat(start).isoformat() == start and date.fromisoformat(end).isoformat() == end and start <= end
        except (TypeError, ValueError):
            valid_dates = False
        if kind not in ("sick", "vacation") or not valid_dates:
            raise HTTPException(400, "Укажите причину и корректный период отсутствия")
        if any(item["id"] == id_ or (item["userId"] == person and start <= item["end"] and end >= item["start"]) for item in result):
            raise HTTPException(400, "У сотрудника уже есть отсутствие в эти даты")
        result.append({"id": id_, "userId": person, "substituteId": substitute, "kind": kind, "start": start, "end": end})
    return result


def absent_on(absences: list, day: str) -> dict:
    return {entry["userId"]: entry for entry in absences if entry["start"] <= day <= entry["end"]}


def duty_on(duty_id: str | None, present: set[str], absent: dict) -> str | None:
    if duty_id in absent:
        duty_id = absent[duty_id].get("substituteId")
    return duty_id if duty_id in present else None


def next_in_queue(rule: dict, present: set[str]) -> str | None:
    configured = rule["queue"]
    next_id = rule.get("nextId")
    index = configured.index(next_id) if next_id in configured else 0
    return next((user for user in configured[index:] + configured[:index] if user in present), None)


def _phone(value: str) -> str:
    digits = re.sub(r"[^0-9]", "", value)
    if len(digits) == 11 and digits[0] in "78":
        return digits[1:]
    return digits if len(digits) >= 10 else ""


def _previous_lead(cur, lead: dict, monday: date):
    fields = lead["fields"]
    phone = _phone(fields.get("phone", ""))
    email = fields.get("email", "").strip().lower()
    if not phone and not email:
        return None
    start = datetime.combine(monday - timedelta(days=7), time.min, tzinfo=MOSCOW)
    end = datetime.combine(monday, time.min, tzinfo=MOSCOW)
    cur.execute(
        """SELECT id, assignee_id FROM site_leads WHERE site = %s AND created_at >= %s AND created_at < %s
           AND ((%s <> '' AND regexp_replace(regexp_replace(data->'fields'->>'phone', '[^0-9]', '', 'g'),
                                             '^[78]([0-9]{10})$', '\\1') = %s)
                OR (%s <> '' AND lower(data->'fields'->>'email') = %s))
           ORDER BY created_at DESC, id DESC LIMIT 1""",
        (lead["site"], start, end, phone, phone, email, email),
    )
    return cur.fetchone()


def assign(cur, lead: dict, state: dict, eligible: set[str], now: datetime, absences: list) -> tuple[str | None, dict, dict]:
    """Вернуть ответственного, данные назначения и новое состояние очереди."""
    mode = state["mode"]
    absent = absent_on(absences, now.astimezone(MOSCOW).date().isoformat())
    present = eligible - absent.keys()
    if mode == "queue":
        configured = state["queue"]
        assignee = next_in_queue(state, present)
        if assignee:
            next_index = (configured.index(assignee) + 1) % len(configured)
            return assignee, {"mode": mode}, {**state, "nextId": configured[next_index]}
    if mode == "duty":
        monday = week_start(now)
        duty_id = duty_on(state["duty"].get(monday.isoformat()), present, absent)
        previous = _previous_lead(cur, lead, monday)
        if previous:
            old_id = previous["assignee_id"]
            owner = old_id if old_id in present else duty_id
            return owner, {"mode": mode, "previousLeadId": previous["id"], "dutyId": duty_id}, state
        return duty_id, {"mode": mode}, state
    return None, {"mode": mode}, state
