"""Маршруты задач: одно дело проходит этапы с передачей ответственному.

Шаблон маршрута живёт у папки задач (task_route_templates): название, описание и список этапов.
Этап — это заголовок, ответственный, инструкция, поля (текст/дата/чекбокс) и действия-переходы
(«Передать Диденко», «Нет полномочий — передать Антону», «Завершить»). Чекбокс может быть
триггером: при отметке выбранным людям уходит уведомление.

Запущенный маршрут хранится в metadata.route самой задачи (снимок шагов + текущий этап + значения
полей + история переходов), поэтому изменение шаблона не ломает уже идущие дела, а задача остаётся
одной карточкой со всеми файлами, комментариями и историей. Сервер сам проверяет обязательные поля,
переводит этап, меняет исполнителей задачи и рассылает уведомления (todos/router.py → _send_task_notice).
"""
from __future__ import annotations

import copy
import json
import logging
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.core import kv
from app.core.camel import snake_to_camel
from app.core.db import db
from app.core.security import Identity, current_identity
from app.modules.todos import folders

log = logging.getLogger("shar.todos.route")

router = APIRouter()

MAX_TEMPLATES_PER_FOLDER = 50
MAX_STEPS = 30
MAX_FIELDS_PER_STEP = 20
MAX_ACTIONS_PER_STEP = 8
MAX_HISTORY = 200
FIELD_TYPES = ("text", "date", "checkbox")
ACTION_TONES = ("default", "primary", "danger")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_route_lock = threading.Lock()


def _routes_key(list_id: str) -> str:
    return f"todos:routes:{list_id}"


def ready() -> bool:
    """Шаблоны хранятся в app_kv (как настройки заявок/задач) — отдельная миграция не нужна."""
    try:
        from app.modules.workspace.store import table_ready

        return table_ready("app_kv")
    except Exception:
        return False


def _template_stamp() -> str:
    return datetime.now(timezone.utc).isoformat()


def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso(value: Any) -> Optional[str]:
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value else None)


def _clean_text(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _clean_id(value: Any, fallback: str, used: set[str]) -> str:
    candidate = _clean_text(value, 64)
    if not _ID_RE.fullmatch(candidate):
        candidate = fallback
    base = candidate
    n = 2
    while candidate in used:
        suffix = f"-{n}"
        candidate = f"{base[:64 - len(suffix)]}{suffix}"
        n += 1
    used.add(candidate)
    return candidate


def _clean_user_ids(raw: Any, limit: int = 50) -> List[str]:
    if isinstance(raw, str):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    out: List[str] = []
    for item in raw:
        uid = _clean_text(item, 255)
        if uid and uid not in out:
            out.append(uid)
        if len(out) >= limit:
            break
    return out


def clean_steps(raw: Any) -> List[Dict[str, Any]]:
    """Проверить и нормализовать шаги шаблона; некорректный шаблон — 400 с понятной причиной."""
    if not isinstance(raw, list) or not raw:
        raise HTTPException(status_code=400, detail="В триггере нужен хотя бы один этап")
    if len(raw) > MAX_STEPS:
        raise HTTPException(status_code=400, detail=f"Слишком много этапов: максимум {MAX_STEPS}")
    steps: List[Dict[str, Any]] = []
    used_steps: set[str] = set()
    used_fields: set[str] = set()
    used_actions: set[str] = set()
    for i, item in enumerate(raw):
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="Этап должен быть объектом")
        step_id = _clean_id(item.get("id"), f"s{i + 1}", used_steps)
        title = _clean_text(item.get("title") or item.get("name"), 160) or f"Этап {i + 1}"
        assignee_id = _clean_text(item.get("assigneeId") or item.get("assignee_id"), 255) or None
        instructions = _clean_text(item.get("instructions") or item.get("description"), 1000)

        fields: List[Dict[str, Any]] = []
        raw_fields = item.get("fields") or []
        if not isinstance(raw_fields, list):
            raise HTTPException(status_code=400, detail=f"Поля этапа «{title}» должны быть списком")
        if len(raw_fields) > MAX_FIELDS_PER_STEP:
            raise HTTPException(status_code=400, detail=f"На этапе «{title}» слишком много полей")
        for j, rf in enumerate(raw_fields):
            if not isinstance(rf, dict):
                continue
            fid = _clean_id(rf.get("id"), f"f{i + 1}_{j + 1}", used_fields)
            label = _clean_text(rf.get("label") or rf.get("title"), 120) or "Поле"
            ftype = str(rf.get("type") or "text").strip().lower()
            if ftype not in FIELD_TYPES:
                ftype = "text"
            field: Dict[str, Any] = {
                "id": fid,
                "label": label,
                "type": ftype,
                "required": bool(rf.get("required")),
            }
            if ftype == "checkbox":
                notify = _clean_user_ids(rf.get("triggerNotify") or rf.get("trigger_notify"))
                if notify:
                    field["triggerNotify"] = notify
                message = _clean_text(rf.get("triggerMessage") or rf.get("trigger_message"), 500)
                if message:
                    field["triggerMessage"] = message
            fields.append(field)

        raw_actions = item.get("actions") or []
        if not isinstance(raw_actions, list):
            raise HTTPException(status_code=400, detail=f"Действия этапа «{title}» должны быть списком")
        if not raw_actions:
            raise HTTPException(status_code=400, detail=f"У этапа «{title}» должно быть хотя бы одно действие")
        if len(raw_actions) > MAX_ACTIONS_PER_STEP:
            raise HTTPException(status_code=400, detail=f"На этапе «{title}» слишком много действий")
        actions: List[Dict[str, Any]] = []
        for j, ra in enumerate(raw_actions):
            if not isinstance(ra, dict):
                continue
            aid = _clean_id(ra.get("id"), f"a{i + 1}_{j + 1}", used_actions)
            label = _clean_text(ra.get("label") or ra.get("title"), 80) or f"Действие {j + 1}"
            next_id = _clean_text(ra.get("nextStepId") or ra.get("next_step_id"), 64) or None
            if next_id in ("__done__", "done"):
                next_id = None
            tone = str(ra.get("tone") or "default").strip().lower()
            if tone not in ACTION_TONES:
                tone = "default"
            actions.append({"id": aid, "label": label, "nextStepId": next_id, "tone": tone})
        if not actions:
            raise HTTPException(status_code=400, detail=f"У этапа «{title}» должно быть хотя бы одно действие")
        steps.append({
            "id": step_id,
            "title": title,
            "assigneeId": assignee_id,
            "instructions": instructions,
            "fields": fields,
            "actions": actions,
        })

    step_ids = {s["id"] for s in steps}
    for step in steps:
        for action in step["actions"]:
            nxt = action.get("nextStepId")
            if nxt is not None and nxt not in step_ids:
                raise HTTPException(status_code=400, detail=f"Действие «{action['label']}» ведёт на несуществующий этап")
    return steps


# ── Доступ ────────────────────────────────────────────────────────────────────

def _folder_visible(list_id: str, me: Identity) -> bool:
    row = db.conn.fetch_one("SELECT creator_id FROM todo_lists WHERE id = %s", (str(list_id),))
    if not row:
        return False
    if me.is_admin or str(row.get("creator_id") or "") == me.user_id:
        return True
    if folders.task_level({"list_id": str(list_id)}, me.user_id):
        return True
    try:
        if any(str(l.get("id")) == str(list_id) for l in (db.get_todo_lists(user_id=me.user_id) or [])):
            return True
    except Exception:
        pass
    return False


def _folder_manage(list_id: str, me: Identity) -> dict:
    row = db.conn.fetch_one("SELECT * FROM todo_lists WHERE id = %s", (str(list_id),))
    if not row:
        raise HTTPException(status_code=404, detail="Папка не найдена")
    if not me.is_admin and str(row.get("creator_id") or "") != me.user_id and folders.task_level({"list_id": str(list_id)}, me.user_id) != "edit":
        raise HTTPException(status_code=403, detail="Триггерами папки управляет её создатель или участник с правом правки")
    return dict(row)


def _task_or_403(task_id: str, me: Identity) -> dict:
    from app.modules.todos import router as todos

    return todos._owned_task_or_403(task_id, me)


def _require_write(task: dict, me: Identity) -> None:
    from app.modules.todos import router as todos

    todos._require_task_write(task, me)


def _meta(task: dict) -> dict:
    meta = task.get("metadata") or {}
    if isinstance(meta, str):
        try:
            meta = json.loads(meta)
        except ValueError:
            meta = {}
    return dict(meta) if isinstance(meta, dict) else {}


def _route_of(task: dict) -> Optional[dict]:
    route = _meta(task).get("route")
    return route if isinstance(route, dict) and isinstance(route.get("steps"), list) and route.get("stepId") else None


def _step(route: dict, step_id: Optional[str]) -> Optional[dict]:
    for step in route.get("steps") or []:
        if isinstance(step, dict) and str(step.get("id")) == str(step_id):
            return step
    return None


def _field_map(route: dict) -> Dict[str, dict]:
    out: Dict[str, dict] = {}
    for step in route.get("steps") or []:
        for field in (step.get("fields") or []):
            if isinstance(field, dict) and field.get("id"):
                out[str(field["id"])] = field
    return out


def _folder_owner(list_id: Optional[str]) -> str:
    if not list_id:
        return ""
    try:
        row = db.conn.fetch_one("SELECT creator_id FROM todo_lists WHERE id = %s", (str(list_id),)) or {}
        return str(row.get("creator_id") or "")
    except Exception:
        return ""


def _can_act(task: dict, step: dict, me: Identity) -> bool:
    if me.is_admin:
        return True
    actor = me.user_id
    assignee = str(step.get("assigneeId") or "")
    if not assignee:
        return True
    if actor == assignee:
        return True
    if actor in {str(task.get("author_id") or ""), str(task.get("assigned_by_id") or "")}:
        return True
    if actor and actor == _folder_owner(task.get("list_id")):
        return True
    return False


def _ensure_can_act(task: dict, step: dict, me: Identity) -> None:
    if _can_act(task, step, me):
        return
    assignee = str(step.get("assigneeId") or "")
    assignee_name = ""
    if assignee:
        try:
            user = db.get_user(assignee) or {}
            assignee_name = str(user.get("name") or user.get("username") or "")
        except Exception:
            assignee_name = ""
    who = f" ({assignee_name})" if assignee_name else ""
    raise HTTPException(status_code=403, detail=f"Этот этап ведёт другой сотрудник{who}: действие может выполнить он, автор задачи или администратор")


# ── Уведомления и сохранение ─────────────────────────────────────────────────

def _notify(task: dict, recipients: List[str], kind: str, text: str, actor: str) -> None:
    from app.modules.todos import router as todos

    seen: set[str] = set()
    for uid in recipients:
        uid = str(uid or "")
        if not uid or uid == str(actor or "") or uid in seen:
            continue
        seen.add(uid)
        try:
            if not db.get_user(uid):
                continue
            todos._send_task_notice(uid, kind, str(task.get("id") or ""), text, actor)
        except Exception as exc:  # noqa: BLE001 — уведомление не должно ломать переход
            log.debug("route notify %s failed: %s", uid[:8], exc)


def _route_participants(task: dict, route: dict) -> List[str]:
    out: List[str] = []
    for key in ("author_id", "assigned_by_id", "assigned_to_id"):
        uid = str(task.get(key) or "")
        if uid and uid not in out:
            out.append(uid)
    for uid in (task.get("assigned_to_ids") or []):
        uid = str(uid or "")
        if uid and uid not in out:
            out.append(uid)
    for key in ("startedBy",):
        uid = str(route.get(key) or "")
        if uid and uid not in out:
            out.append(uid)
    for step in route.get("steps") or []:
        uid = str((step or {}).get("assigneeId") or "")
        if uid and uid not in out:
            out.append(uid)
    return out


def _save_route(task: dict, route: dict, extra: Optional[dict] = None) -> dict:
    from app.modules.todos import router as todos

    meta = _meta(task)
    meta["route"] = route
    updates: Dict[str, Any] = {"metadata": meta}
    if extra:
        updates.update(extra)
    updated = db.update_task(str(task["id"]), updates)
    if not updated:
        raise HTTPException(status_code=500, detail="Не удалось сохранить триггер")
    try:
        todos._push_task_sse(updated, event="task_updated")
    except Exception:
        pass
    return updated


def _task_view(task: dict) -> dict:
    data = snake_to_camel(task)
    return data


def _apply_values(route: dict, raw_values: Any) -> tuple[dict, List[dict]]:
    """Слить присланные значения полей с текущими; вернуть (values, поля-чекбоксы, ставшие true)."""
    if raw_values is None:
        raw_values = {}
    if not isinstance(raw_values, dict):
        raise HTTPException(status_code=400, detail="values должен быть объектом")
    fields = _field_map(route)
    old_values = route.get("values") if isinstance(route.get("values"), dict) else {}
    values = dict(old_values)
    triggered: List[dict] = []
    for key, raw in raw_values.items():
        fid = str(key)
        field = fields.get(fid)
        if not field:
            continue
        ftype = field.get("type") or "text"
        if ftype == "checkbox":
            value: Any = raw is True or str(raw).strip().lower() in ("1", "true", "on", "yes", "да")
        elif ftype == "date":
            value = _clean_text(raw, 64)
        else:
            value = _clean_text(raw, 4000)
        was = old_values.get(fid)
        was_checked = was is True or str(was).strip().lower() in ("1", "true", "on", "yes", "да")
        values[fid] = value
        if ftype == "checkbox" and value and not was_checked and field.get("triggerNotify"):
            triggered.append(field)
    route["values"] = values
    return values, triggered


def _send_triggers(task: dict, fields: List[dict], actor: str, actor_name: str) -> None:
    for field in fields:
        recipients = _clean_user_ids(field.get("triggerNotify"))
        if not recipients:
            continue
        title_line = str(field.get("triggerMessage") or f"Отмечено: {field.get('label') or 'пункт'}").strip()
        text = f"{title_line}\n{actor_name} · задача «{task.get('title') or 'Без названия'}»"
        _notify(task, recipients, "task_route_trigger", text, actor)


def _validate_required(step: dict, values: dict) -> None:
    missing: List[str] = []
    for field in (step.get("fields") or []):
        if not isinstance(field, dict) or not field.get("required"):
            continue
        fid = str(field.get("id") or "")
        val = values.get(fid)
        if field.get("type") == "checkbox":
            filled = val is True or str(val).strip().lower() in ("1", "true", "on", "yes", "да")
        else:
            filled = bool(str(val if val is not None else "").strip())
        if not filled:
            missing.append(str(field.get("label") or "поле"))
    if missing:
        raise HTTPException(status_code=400, detail=f"Заполните обязательные поля: {', '.join(missing)}")


# ── Шаблоны маршрутов у папки ────────────────────────────────────────────────

class RouteTemplateBody(BaseModel):
    name: str = ""
    description: str = ""
    steps: List[Dict[str, Any]] = Field(default_factory=list)


def _template_view(row: dict) -> dict:
    steps = row.get("steps") or []
    if isinstance(steps, str):
        try:
            steps = json.loads(steps)
        except ValueError:
            steps = []
    return {
        "id": str(row.get("id") or ""),
        "listId": str(row.get("listId") or row.get("list_id") or ""),
        "name": str(row.get("name") or ""),
        "description": str(row.get("description") or ""),
        "steps": steps if isinstance(steps, list) else [],
        "createdBy": str(row.get("createdBy") or row.get("created_by") or ""),
        "createdAt": _iso(row.get("createdAt") or row.get("created_at")),
        "updatedAt": _iso(row.get("updatedAt") or row.get("updated_at")),
    }


def _load_templates(list_id: str) -> List[dict]:
    items = kv.get(_routes_key(str(list_id)), [])
    return [dict(item) for item in items if isinstance(item, dict)] if isinstance(items, list) else []


@router.get("/api/todos/lists/{list_id}/routes")
def list_routes(list_id: str, me: Identity = Depends(current_identity)):
    if not _folder_visible(list_id, me):
        raise HTTPException(status_code=404, detail="Папка не найдена")
    if not ready():
        return {"templates": [], "ready": False}
    items = _load_templates(list_id)
    items.sort(key=lambda t: (str(t.get("createdAt") or ""), str(t.get("name") or "")))
    return {"templates": [_template_view(t) for t in items], "ready": True}


@router.post("/api/todos/lists/{list_id}/routes", status_code=201)
def create_route_template(list_id: str, body: RouteTemplateBody, me: Identity = Depends(current_identity)):
    _folder_manage(list_id, me)
    if not ready():
        raise HTTPException(status_code=503, detail="Триггеры ещё не включены на сервере: нужна схема (выкладка с -Schema)")
    name = _clean_text(body.name, 120)
    if not name:
        raise HTTPException(status_code=400, detail="Название триггера обязательно")
    description = _clean_text(body.description, 1000)
    steps = clean_steps(body.steps)
    created: Dict[str, Any] = {}

    def add(current: Any) -> List[dict]:
        items = [dict(x) for x in current if isinstance(x, dict)] if isinstance(current, list) else []
        if len(items) >= MAX_TEMPLATES_PER_FOLDER:
            raise HTTPException(status_code=400, detail=f"В папке уже максимум триггеров ({MAX_TEMPLATES_PER_FOLDER})")
        now = _template_stamp()
        tpl = {
            "id": f"route-{uuid.uuid4().hex[:12]}",
            "listId": str(list_id),
            "name": name,
            "description": description,
            "steps": steps,
            "createdBy": me.user_id,
            "createdAt": now,
            "updatedAt": now,
        }
        items.append(tpl)
        created.update(tpl)
        return items

    kv.update(_routes_key(str(list_id)), [], add)
    return _template_view(created)


@router.put("/api/todos/lists/{list_id}/routes/{route_id}")
def update_route_template(list_id: str, route_id: str, body: RouteTemplateBody, me: Identity = Depends(current_identity)):
    _folder_manage(list_id, me)
    if not ready():
        raise HTTPException(status_code=503, detail="Триггеры ещё не включены на сервере: нужна схема (выкладка с -Schema)")
    name = _clean_text(body.name, 120)
    if not name:
        raise HTTPException(status_code=400, detail="Название триггера обязательно")
    description = _clean_text(body.description, 1000)
    steps = clean_steps(body.steps)
    updated: Dict[str, Any] = {}

    def edit(current: Any) -> List[dict]:
        items = [dict(x) for x in current if isinstance(x, dict)] if isinstance(current, list) else []
        found = False
        for item in items:
            if str(item.get("id")) == str(route_id):
                item.update(name=name, description=description, steps=steps, updatedAt=_template_stamp())
                updated.update(item)
                found = True
                break
        if not found:
            raise HTTPException(status_code=404, detail="Триггер не найден")
        return items

    kv.update(_routes_key(str(list_id)), [], edit)
    return _template_view(updated)


@router.delete("/api/todos/lists/{list_id}/routes/{route_id}")
def delete_route_template(list_id: str, route_id: str, me: Identity = Depends(current_identity)):
    _folder_manage(list_id, me)
    if not ready():
        raise HTTPException(status_code=503, detail="Триггеры ещё не включены на сервере: нужна схема (выкладка с -Schema)")
    found = {"ok": False}

    def drop(current: Any) -> List[dict]:
        items = [dict(x) for x in current if isinstance(x, dict)] if isinstance(current, list) else []
        left = [x for x in items if str(x.get("id")) != str(route_id)]
        if len(left) == len(items):
            raise HTTPException(status_code=404, detail="Триггер не найден")
        found["ok"] = True
        return left

    kv.update(_routes_key(str(list_id)), [], drop)
    return {"ok": True}


# ── Запуск и прохождение маршрута на задаче ─────────────────────────────────

class RouteApplyBody(BaseModel):
    templateId: str


class RouteValuesBody(BaseModel):
    values: Dict[str, Any] = Field(default_factory=dict)


class RouteActionBody(BaseModel):
    actionId: str
    values: Optional[Dict[str, Any]] = None
    comment: str = ""


@router.post("/api/todos/{task_id}/route")
def apply_route(task_id: str, body: RouteApplyBody, me: Identity = Depends(current_identity)):
    with _route_lock:
        task = _task_or_403(task_id, me)
        _require_write(task, me)
        if not ready():
            raise HTTPException(status_code=503, detail="Триггеры ещё не включены на сервере: нужна схема (выкладка с -Schema)")
        if _route_of(task):
            raise HTTPException(status_code=400, detail="У задачи уже есть триггер")
        if task.get("is_completed") or task.get("completed"):
            raise HTTPException(status_code=400, detail="Задача уже выполнена — сначала верните её в работу")
        list_id = str(task.get("list_id") or "")
        if not list_id:
            raise HTTPException(status_code=400, detail="Сначала выберите папку задачи — триггеры живут в папках")
        row = next((t for t in _load_templates(list_id) if str(t.get("id")) == str(body.templateId or "")), None)
        if not row:
            raise HTTPException(status_code=404, detail="Триггер не найден в папке этой задачи")
        tpl = _template_view(row)
        steps = tpl["steps"]
        if not steps:
            raise HTTPException(status_code=400, detail="В триггере нет этапов")
        first = steps[0]
        now = _now_ms()
        route: Dict[str, Any] = {
            "templateId": tpl["id"],
            "name": tpl["name"],
            "description": tpl["description"],
            "listId": list_id,
            "steps": copy.deepcopy(steps),
            "stepId": str(first["id"]),
            "stepStartedAt": now,
            "startedAt": now,
            "startedBy": me.user_id,
            "completed": False,
            "completedAt": None,
            "values": {},
            "history": [{
                "id": f"h_{uuid.uuid4().hex[:10]}",
                "at": now,
                "by": me.user_id,
                "byName": me.display_name,
                "actionId": "__start__",
                "actionLabel": "Триггер запущен",
                "toStepId": str(first["id"]),
                "toStepTitle": str(first["title"]),
            }],
        }
        extra: Dict[str, Any] = {}
        assignee = str(first.get("assigneeId") or "")
        if assignee:
            extra["assigned_to_id"] = assignee
            extra["assigned_to_ids"] = [assignee]
        if not (task.get("is_completed") or task.get("completed")):
            extra["status"] = "in-progress"
        updated = _save_route(task, route, extra)
        if assignee and assignee != me.user_id:
            _notify(
                task, [assignee], "task_route_step",
                f"Вам назначен этап «{first['title']}»\nЗадача «{task.get('title') or 'Без названия'}» · триггер «{route['name']}»",
                me.user_id,
            )
        return _task_view(updated)


@router.put("/api/todos/{task_id}/route/values")
def save_route_values(task_id: str, body: RouteValuesBody, me: Identity = Depends(current_identity)):
    with _route_lock:
        task = _task_or_403(task_id, me)
        _require_write(task, me)
        route = _route_of(task)
        if not route:
            raise HTTPException(status_code=400, detail="У задачи нет триггера")
        if route.get("completed"):
            raise HTTPException(status_code=400, detail="Триггер уже завершён")
        step = _step(route, route.get("stepId"))
        if not step:
            raise HTTPException(status_code=400, detail="Текущий этап триггера не найден")
        _ensure_can_act(task, step, me)
        _, triggered = _apply_values(route, body.values)
        updated = _save_route(task, route)
        if triggered:
            _send_triggers(task, triggered, me.user_id, me.display_name)
        return _task_view(updated)


@router.post("/api/todos/{task_id}/route/action")
def route_action(task_id: str, body: RouteActionBody, me: Identity = Depends(current_identity)):
    with _route_lock:
        task = _task_or_403(task_id, me)
        _require_write(task, me)
        route = _route_of(task)
        if not route:
            raise HTTPException(status_code=400, detail="У задачи нет триггера")
        if route.get("completed"):
            raise HTTPException(status_code=400, detail="Триггер уже завершён")
        step = _step(route, route.get("stepId"))
        if not step:
            raise HTTPException(status_code=400, detail="Текущий этап триггера не найден")
        action = next((a for a in (step.get("actions") or []) if str(a.get("id")) == str(body.actionId)), None)
        if not action:
            raise HTTPException(status_code=400, detail="Действие не найдено на текущем этапе")
        _ensure_can_act(task, step, me)

        triggered: List[dict] = []
        if body.values is not None:
            _, triggered = _apply_values(route, body.values)
        values = route.get("values") if isinstance(route.get("values"), dict) else {}
        _validate_required(step, values)

        now = _now_ms()
        next_id = action.get("nextStepId")
        next_step = _step(route, next_id) if next_id else None
        if next_id and not next_step:
            raise HTTPException(status_code=400, detail="Следующий этап триггера не найден")
        history = route.get("history")
        if not isinstance(history, list):
            history = []
        comment = _clean_text(body.comment, 1000)
        entry = {
            "id": f"h_{uuid.uuid4().hex[:10]}",
            "at": now,
            "by": me.user_id,
            "byName": me.display_name,
            "actionId": str(action.get("id") or ""),
            "actionLabel": str(action.get("label") or "Действие"),
            "fromStepId": str(step.get("id") or ""),
            "fromStepTitle": str(step.get("title") or ""),
            "toStepId": str(next_step["id"]) if next_step else None,
            "toStepTitle": str(next_step["title"]) if next_step else None,
        }
        if comment:
            entry["comment"] = comment
        history.append(entry)
        route["history"] = history[-MAX_HISTORY:]

        extra: Dict[str, Any] = {}
        title = str(task.get("title") or "Без названия")
        actors = f"{me.display_name} завершил(а) этап «{step.get('title')}»"
        if next_step:
            route["stepId"] = str(next_step["id"])
            route["stepStartedAt"] = now
            assignee = str(next_step.get("assigneeId") or "")
            if assignee:
                extra["assigned_to_id"] = assignee
                extra["assigned_to_ids"] = [assignee]
            if not (task.get("is_completed") or task.get("completed")):
                extra["status"] = "in-progress"
            updated = _save_route(task, route, extra)
            if triggered:
                _send_triggers(task, triggered, me.user_id, me.display_name)
            if assignee and assignee != me.user_id:
                _notify(
                    task, [assignee], "task_route_step",
                    f"Вам передан этап «{next_step['title']}»\n{me.display_name} завершил(а) этап «{step.get('title')}» · задача «{title}»",
                    me.user_id,
                )
            return _task_view(updated)

        route["completed"] = True
        route["completedAt"] = now
        extra["is_completed"] = True
        extra["completed"] = True
        extra["status"] = "completed"
        updated = _save_route(task, route, extra)
        if triggered:
            _send_triggers(task, triggered, me.user_id, me.display_name)
        recipients = _route_participants(task, route)
        _notify(
            task, recipients, "task_route_done",
            f"Триггер «{route.get('name')}» завершён\n{actors} в задаче «{title}»",
            me.user_id,
        )
        return _task_view(updated)


@router.delete("/api/todos/{task_id}/route")
def remove_route(task_id: str, me: Identity = Depends(current_identity)):
    with _route_lock:
        task = _task_or_403(task_id, me)
        _require_write(task, me)
        if not me.is_admin and me.user_id not in {str(task.get("author_id") or ""), str(task.get("assigned_by_id") or ""), _folder_owner(task.get("list_id"))}:
            raise HTTPException(status_code=403, detail="Снять триггер может автор задачи, создатель папки или администратор")
        meta = _meta(task)
        if "route" not in meta:
            return _task_view(task)
        meta.pop("route", None)
        updated = db.update_task(str(task["id"]), {"metadata": meta})
        if not updated:
            raise HTTPException(status_code=500, detail="Не удалось снять триггер")
        from app.modules.todos import router as todos

        try:
            todos._push_task_sse(updated, event="task_updated")
        except Exception:
            pass
        return _task_view(updated)
