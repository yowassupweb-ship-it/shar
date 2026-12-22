"""Доступ агенту к тем же приглашениям, что человек выдаёт в интерфейсе Шара.

Без role инструмент читает текущие права; role=null снимает прямой доступ.
Публичные ссылки и настройки всей компании здесь намеренно не открыты.
"""

from __future__ import annotations

from typing import Any

from app.core.db import db
from app.modules.cloud import router as cloud
from app.modules.todos import folders as task_folders
from app.modules.workspace import folders as office_folders
from app.modules.workspace import router as office
from app.modules.workspace import store as office_store


def _call(fn, *args):
    from app.modules.mcp.tools import _call as call

    return call(fn, *args)


def _error(message: str):
    from app.modules.mcp.tools import ToolError

    raise ToolError(message)


def _recipient(args: dict[str, Any], *, department: bool = True) -> tuple[str, str]:
    user = str(args.get("user_id") or "")
    dept = str(args.get("department_id") or "")
    if bool(user) == bool(dept) or (dept and not department):
        _error("Укажите одного человека (user_id)" + (" или один отдел (department_id)" if department else ""))
    if user and not db.get_user_by_id(user):
        _error("Человек не найден")
    if dept and not db.get_department(dept):
        _error("Отдел не найден")
    return ("user", user) if user else ("department", dept)


def _role(args: dict[str, Any], allowed: set[str]) -> str | None:
    role = args["role"]
    if role is not None and role not in allowed:
        _error("role: " + ", ".join(sorted(allowed)) + " или null для снятия доступа")
    return role


def item_access(access, args: dict[str, Any]) -> dict[str, Any]:
    item_id = str(args.get("id") or "")
    access.load(item_id, content=False)  # проверка видов, папок и «Скрыть от агента» у ключа
    if "role" not in args:
        return _call(office.list_shares, item_id, access.me)
    role = _role(args, {"view", "edit"})
    kind, recipient = _recipient(args)
    body = office.ShareBody(**({"userId": recipient} if kind == "user" else {"departmentId": recipient}), role=role, deliverDm=True)
    return _call(office.set_share, item_id, body, access.me)


def office_folder_access(access, args: dict[str, Any]) -> dict[str, Any]:
    folder_id = str(args.get("id") or "")
    if folder_id not in access.paths or not access.folder_ok(folder_id):
        _error("Папка не найдена или этому ключу не открыта")
    if set(access.kinds) != set(office_store.KINDS):
        _error("Для выдачи доступа ко всей папке ключу нужны все виды материалов «Офиса»")
    if "role" not in args:
        return _call(office_folders.folder_shares, folder_id, access.me)
    role = _role(args, {"view", "edit", "move"})
    kind, recipient = _recipient(args)
    body = office_folders.FolderShareBody(**({"userId": recipient} if kind == "user" else {"departmentId": recipient}), role=role)
    return _call(office_folders.set_folder_share, folder_id, body, access.me)


def task_folder_access(access, args: dict[str, Any]) -> dict[str, Any]:
    folder_id = str(args.get("id") or "")
    current = _call(task_folders.get_shares, folder_id, access.me)
    if "role" not in args:
        return current
    role = _role(args, {"view", "edit"})
    _, recipient = _recipient(args, department=False)
    shares = [s for s in current["shares"] if str(s["userId"]) != recipient]
    if role:
        shares.append({"userId": recipient, "level": role})
    return _call(task_folders.put_shares, folder_id, task_folders.SharesBody(shares=shares), access.me)


def _cloud_access(access, args: dict[str, Any], *, folder: bool) -> dict[str, Any]:
    from app.modules.mcp.files import _hidden

    item_id = str(args.get("id") or "")
    row = db.get_cloud_folder_by_id(item_id) if folder else db.get_cloud_file_by_id(item_id)
    if not row or str(row.get("owner_id") or "") != access.me.user_id or _hidden(access, folder_id=item_id if folder else row.get("folder_id"), file_id=None if folder else item_id):
        _error("Файл или папка не найдены либо доступом управляет владелец")
    shared = {str(x) for x in (row.get("shared_with") or [])}
    editors = {str(x) for x in (row.get("edit_access") or [])}
    if "role" not in args:
        return {"id": item_id, "shares": [{"recipient": uid, "role": "edit" if uid in editors else "view"} for uid in sorted(shared)]}
    role = _role(args, {"view", "edit"})
    kind, recipient = _recipient(args)
    key = recipient if kind == "user" else f"dept:{recipient}"
    if role is None:
        shared.discard(key)
        editors.discard(key)
    else:
        shared.add(key)
        if role == "edit":
            editors.add(key)
        else:
            editors.discard(key)
    body = cloud.CloudAccessUpdate(sharedWith=sorted(shared), editAccess=sorted(editors))
    if folder:
        _call(cloud.update_cloud_folder_access, item_id, body, access.me)
    else:
        _call(cloud.update_cloud_file_access, item_id, body, access.me)
    return {"id": item_id, "shares": [{"recipient": uid, "role": "edit" if uid in editors else "view"} for uid in sorted(shared)]}


def file_access(access, args: dict[str, Any]) -> dict[str, Any]:
    return _cloud_access(access, args, folder=False)


def file_folder_access(access, args: dict[str, Any]) -> dict[str, Any]:
    return _cloud_access(access, args, folder=True)


_PERSON = {"user_id": {"type": "string", "description": "id человека из people_search"},
           "department_id": {"type": "string", "description": "id отдела из people_search"}}
_ROLE = {"type": ["string", "null"], "enum": ["view", "edit", None],
         "description": "Нет поля — показать права; view/edit — выдать или изменить; null — снять прямой доступ"}

TOOLS = [
    {"name": "item_access", "handler": item_access, "level": "edit",
     "description": "Посмотреть или изменить доступ к заметке, документу, таблице или презентации. Владелец и редактор с разрешением делиться. Человек/отдел — из people_search; унаследованный доступ снимается у папки.",
     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, **_PERSON, "role": _ROLE}, "required": ["id"]}},
    {"name": "office_folder_access", "handler": office_folder_access, "level": "edit",
     "description": "Посмотреть или изменить доступ к папке «Офиса» и всему внутри. Только владелец папки; role=move позволяет также перемещать и добавлять материалы.",
     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, **_PERSON,
                                                "role": {**_ROLE, "enum": ["view", "edit", "move", None]}}, "required": ["id"]}},
    {"name": "task_folder_access", "app": "tasks", "handler": task_folder_access, "level": "edit",
     "description": "Посмотреть или изменить доступ человека ко всей папке задач. Только создатель папки; отделы не поддерживаются.",
     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, "user_id": _PERSON["user_id"], "role": _ROLE}, "required": ["id"]}},
    {"name": "file_access", "app": "files", "handler": file_access, "level": "edit",
     "description": "Посмотреть или изменить доступ человека/отдела к файлу в «Файлах». Только владелец; получатель может смотреть или править.",
     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, **_PERSON, "role": _ROLE}, "required": ["id"]}},
    {"name": "file_folder_access", "app": "files", "handler": file_folder_access, "level": "edit",
     "description": "Посмотреть или изменить доступ человека/отдела к облачной папке «Файлов» и вложенному. Только владелец.",
     "inputSchema": {"type": "object", "properties": {"id": {"type": "string"}, **_PERSON, "role": _ROLE}, "required": ["id"]}},
]
