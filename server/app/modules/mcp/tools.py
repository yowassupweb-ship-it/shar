"""Инструменты MCP «Офиса»: что агент может делать с заметками, документами, таблицами, презентациями и папками.

Каждый вызов идёт в два слоя проверок:
  1. доступ ключа (keys.KeyContext.scope): уровень (read / edit / create), виды, папки, чужие материалы. Материал
     вне доступа для агента не существует — ответ тот же, что на несуществующий;
  2. права человека: инструменты зовут обработчики интерфейса (workspace/router.py, workspace/folders.py) от его
     имени — права, история версий и живые события коллегам те же.

Правки бережные: перед каждой — версия с пометкой «До правки агента «…»» (вернуть можно из истории), запись — с
проверкой, что материал не изменили, пока агент думал (иначе — «перечитайте»). Сверх событий коллегам сообщаем и
самому человеку: правка агента для него — чужая, открытая заметка должна её подтянуть.

Форматы для агента: заметка — Markdown (вкладки — строками `<!-- shar-tab: Название -->`), документ — Markdown или
чистый текст (docformat.py), таблица — листы со строками ячеек, презентация — только текст.
"""

from __future__ import annotations

import base64
import difflib
import io
import json
import logging
import os
import re
from collections.abc import Callable
from datetime import datetime
from typing import Any
from urllib.parse import parse_qs, urlparse

from fastapi import HTTPException

from app.core.db import db
from app.modules.mcp import docformat, xlsxstyle
from app.modules.mcp.keys import KeyContext
from app.modules.workspace import comments as ws_comments
from app.modules.workspace import folders as ws_folders
from app.modules.workspace import router as ws
from app.modules.workspace import store

log = logging.getLogger("shar.mcp")

KIND_NAMES = {"note": "заметка", "document": "документ", "table": "таблица", "presentation": "презентация"}
LEVELS = {"read": 0, "edit": 1, "create": 2}
SERVER_VERSION = "1.4.1"


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    """Целое из окружения: пределы чтения и записи больших материалов можно поднять на сервере без правки кода."""
    try:
        return max(minimum, int(os.getenv(name, "") or default))
    except ValueError:
        return default


# Пределы для больших таблиц и текстов: щедрые по умолчанию, чтобы бухгалтерская таблица в тысячи строк и десятки
# колонок читалась страницами без обрезки посреди данных. Страницу таблицы дополнительно ограничивает бюджет знаков.
MAX_TABLE_ROWS = _env_int("SHAR_MCP_TABLE_ROWS", 5000)
MAX_TABLE_COLS = _env_int("SHAR_MCP_TABLE_COLS", 200)
MAX_CHARS = _env_int("SHAR_MCP_MAX_CHARS", 250_000)
# История разделов не должна тянуть мегабайты версий: дальше подписываем только то, что успели проверить.
MAX_HISTORY_CHARS = _env_int("SHAR_MCP_HISTORY_CHARS", 5_000_000)
DEFAULT_CHARS = min(_env_int("SHAR_MCP_DEFAULT_CHARS", 100_000), MAX_CHARS)
# Бюджет знаков JSON на одну страницу таблицы (строки режутся по строкам, а не посреди ответа).
DEFAULT_TABLE_CHARS = min(_env_int("SHAR_MCP_TABLE_CHARS", 100_000), MAX_CHARS)
# Запись таблиц: большие таблицы наполняются крупными пачками, а не по сотне строк за вызов.
MAX_TABLE_CELLS = _env_int("SHAR_MCP_TABLE_CELLS", 10_000)
MAX_TABLE_APPEND_ROWS = _env_int("SHAR_MCP_TABLE_APPEND_ROWS", 5_000)
MAX_TABLE_OPERATIONS = _env_int("SHAR_MCP_TABLE_OPERATIONS", 100)
MAX_CREATE_ROWS = _env_int("SHAR_MCP_CREATE_ROWS", 50_000)
MAX_CREATE_COLS = _env_int("SHAR_MCP_CREATE_COLS", 1_000)
HIDDEN = "Материал не найден или этому ключу он не открыт"
_CELL = re.compile(r"^[A-Z]{1,3}[1-9][0-9]{0,6}$")
_HYPERLINK_FORMULA = re.compile(r'^=\s*HYPERLINK\(\s*"([^"]+)"\s*(?:[,;]\s*"([^"]*)"\s*)?\)\s*$', re.IGNORECASE)


class ToolError(Exception):
    """Ошибка, которую агент должен увидеть текстом (isError), а не сбоем протокола."""

    def __init__(self, message: str, code: str = "tool_error"):
        super().__init__(message)
        self.code = code


def _call(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    try:
        return fn(*args, **kwargs)
    except HTTPException as exc:
        code = "not_found" if exc.status_code == 404 else "permission_denied" if exc.status_code == 403 else "tool_error"
        raise ToolError(str(exc.detail), code) from exc
    except store.WorkspaceError as exc:
        code = "not_found" if exc.status == 404 else "permission_denied" if exc.status == 403 else "tool_error"
        raise ToolError(exc.message, code) from exc


# ── доступ ключа ────────────────────────────────────────────────────────────

class Access:
    """Доступ ключа к «Офису» на время одного вызова: папки раскрыты во вложенные, видимое человеку посчитано."""

    def __init__(self, ctx: KeyContext):
        self.ctx = ctx
        self.me = ctx.me
        self.level = LEVELS[ctx.scope["access"]]
        self.kinds = set(ctx.scope["kinds"])
        self.shared = ctx.scope["shared"]
        self.folders = ws_folders._folders(self.me.user_id)
        by_parent: dict[str, list[str]] = {}
        for f in self.folders:
            by_parent.setdefault(f.get("parentId") or "", []).append(f["id"])
        # «Скрыть от агента» (core_agents/hidden.py): скрытая папка закрывает всё вложенное, скрытый материал — себя.
        from app.modules.core_agents.hidden import hidden_ids

        hidden = hidden_ids(self.me.user_id)
        self.hidden_items = hidden["office_item"]
        self.hidden_folders: set[str] = set()
        todo = list(hidden["office_folder"])
        while todo:
            fid = todo.pop()
            if fid not in self.hidden_folders:
                self.hidden_folders.add(fid)
                todo += by_parent.get(fid, [])
        self.allowed: set[str] | None = None
        if ctx.scope["folders"] is not None:
            self.allowed = set()
            todo = list(ctx.scope["folders"])
            while todo:
                fid = todo.pop()
                if fid not in self.allowed:
                    self.allowed.add(fid)
                    todo += by_parent.get(fid, [])
        names = {f["id"]: f for f in self.folders}

        def path(f: dict[str, Any], depth: int = 0) -> str:
            parent = names.get(f.get("parentId") or "")
            return f"{path(parent, depth + 1)} / {f['title']}" if parent and depth < 16 else f["title"]

        self.paths = {f["id"]: path(f) for f in self.folders}

    def need(self, level: str, what: str) -> None:
        if self.level < LEVELS[level]:
            raise ToolError(f"Этому ключу нельзя {what}: в настройках MCP ему дан доступ «{self.ctx.scope['access']}»", "permission_denied")

    def folder_ok(self, folder_id: str | None) -> bool:
        if folder_id is not None and str(folder_id) in self.hidden_folders:
            return False
        return self.allowed is None or (folder_id is not None and str(folder_id) in self.allowed)

    def target_folder(self, folder_id: Any) -> str | None:
        """Куда класть новое: при доступе к выбранным папкам — только в них, и папку указывать обязательно."""
        folder = str(folder_id) if folder_id else None
        if self.allowed is not None and not self.folder_ok(folder):
            raise ToolError("Этому ключу открыты только выбранные папки: укажите folder_id одной из них (list_folders)")
        if folder and (folder not in self.paths or folder in self.hidden_folders):
            raise ToolError("Папка не найдена")
        return folder

    def visible(self, kind: str, owner_id: str, folder_id: str | None, item_id: Any = None) -> bool:
        if item_id is not None and str(item_id) in self.hidden_items:
            return False
        return kind in self.kinds and (self.shared or str(owner_id) == self.me.user_id) and self.folder_ok(folder_id)

    def item_folder(self, item_id: str) -> str | None:
        """Папка материала для человека — по тем же правилам, что в списке: своя раскладка, иначе папка владельца,
        если она открыта человеку."""
        shared_ids = list(store.shared_folder_roles(self.me.user_id).keys())
        row = db.conn.fetch_one(
            "SELECT COALESCE(f.folder_id, CASE WHEN ofo.folder_id = ANY(%s) THEN ofo.folder_id END)::text AS folder_id "
            "FROM workspace_items i LEFT JOIN workspace_item_folder f ON f.item_id = i.id AND f.user_id = %s "
            f"{store.owner_place_join('i')}WHERE i.id = %s",
            (shared_ids, self.me.user_id, int(item_id)))
        return row["folder_id"] if row else None

    def load(self, item_id: Any, *, content: bool = True) -> dict[str, Any]:
        """Материал, если он открыт и человеку, и ключу. Иначе — как будто его нет. Отметку «просмотрено» не ставим:
        «Новые для вас» — для человека, а не для агента."""
        item_id = str(item_id or "")
        try:
            row = store.get_visible(item_id, self.me.user_id, content=content)
        except store.WorkspaceError:
            raise ToolError(HIDDEN, "not_found") from None
        folder = self.item_folder(item_id)
        if not self.visible(row["kind"], row["owner_id"], folder, item_id):
            raise ToolError(HIDDEN, "not_found")
        item = store.present(row, self.me.user_id, with_content=content)
        item["folderId"] = folder
        return item


def item_url(kind: str, item_id: Any) -> str:
    """Внутренний адрес материала в Шаре (без домена — домен у Шара меняется, а приложение открывает такую ссылку само).
    Публичные ссылки /d/<токен>, /t/<токен> — другое: их выдаёт человек в окне «Поделиться», по id они не открываются."""
    return f"/office?kind={kind}&id={item_id}"


def _brief(item: dict[str, Any], access: Access) -> dict[str, Any]:
    out = {
        "id": item["id"], "kind": item["kind"], "url": item_url(item["kind"], item["id"]), "title": item["title"] or "Без названия",
        "folderId": item.get("folderId"), "folder": access.paths.get(item.get("folderId") or "", ""),
        "updatedAt": item["updatedAt"], "owner": item.get("ownerName") or "", "mine": str(item.get("ownerId")) == access.me.user_id,
        "canEdit": bool(item.get("canEdit")) and access.level >= LEVELS["edit"], "snippet": item.get("snippet") or "",
    }
    if item.get("matchedIn"):
        out["matchedIn"] = item["matchedIn"]
    return out


def _notify_self(access: Access, item_id: str, kind: str, *, content: bool) -> None:
    """Правка агента — и для самого человека событие: список перестроится, открытый материал подтянет правку."""
    try:
        from app.core.realtime import sse_manager

        live = store.get_row(item_id, full=False)
        if not live:
            return
        if content:
            sse_manager.push(access.me.user_id, {"type": "workspace_changed", "reason": "content", "itemId": item_id, "kind": kind,
                                                 "updatedAt": live["updated_at"], "by": f"Агент «{access.ctx.key_name}»", "byId": "mcp"})
        store.announce({access.me.user_id}, live, "changed")
    except Exception as exc:  # noqa: BLE001 — событие лишь удобство, не повод ломать ответ агенту
        log.warning("mcp: could not notify %s about %s: %s", access.me.user_id, item_id, exc)


def _via(access: Access) -> str:
    return f"агент «{access.ctx.key_name}»"


def _write(access: Access, item: dict[str, Any], **fields: Any) -> dict[str, Any]:
    """Записать правку агента и вернуть подтверждение фактически сохранённой версии."""
    if not item.get("canEdit"):
        raise ToolError("Этот материал вам открыт только для просмотра", "permission_denied")
    via = _via(access)
    if "content" in fields:
        row = store.get_row(item["id"])
        # Граница — когда агент начинает править чужое состояние (человека, другого агента). Серия его правок подряд —
        # одна версия, как у человека, иначе история зарастает «До правки агента» после каждого вызова.
        if row and (row.get("updated_via") or "") != via:
            store.snapshot(row, access.me.user_id, force=True, label=f"До правки агента «{access.ctx.key_name}»", keep_object=True)
    patch = ws.ItemPatch(**fields, **({"baseUpdatedAt": item["updatedAt"]} if "content" in fields else {}))
    token = store.EDIT_VIA.set(via)
    try:
        saved = _call(ws.patch_item, item["id"], patch, access.me)["item"]
    except ToolError as exc:
        if "изменили" in str(exc):
            raise ToolError("Материал изменили, пока агент работал: перечитайте его (read_item) и повторите правку", "stale_version") from exc
        raise
    finally:
        store.EDIT_VIA.reset(token)
    _notify_self(access, item["id"], item["kind"], content="content" in fields or "title" in fields)
    return {"id": item["id"], "updatedAt": saved["updatedAt"]}


def _text(item: dict[str, Any], content: str | None = None) -> str:
    """Человекочитаемое содержимое для diff и предпросмотра, без служебного JSON/base64."""
    kind, raw = item["kind"], item.get("content") if content is None else content
    raw = raw or ""
    if kind == "note":
        return raw
    if kind == "document":
        try:
            return docformat.snapshot_to_markdown(json.loads(raw))
        except (ValueError, TypeError, AttributeError):
            return ""
    if kind == "table":
        try:
            return "\n".join(f"[{sheet['name']}]\n" + "\n".join("\t".join(str(v) for v in row) for row in sheet["rows"])
                             for sheet in _table_rows(raw, {"max_rows": MAX_TABLE_ROWS, "max_cols": MAX_TABLE_COLS,
                                                            "max_chars": MAX_CHARS}))
        except Exception:  # noqa: BLE001 — старое представление остаётся доступным даже для повреждённой книги
            return store.text_of(kind, raw)
    return store.text_of(kind, raw)


def _preview(item: dict[str, Any], content: str) -> dict[str, Any]:
    before, after = _text(item), _text(item, content)
    diff = "\n".join(difflib.unified_diff(before.splitlines(), after.splitlines(), fromfile="До", tofile="После", lineterm=""))
    return {"id": item["id"], "preview": True, "baseUpdatedAt": item["updatedAt"], "changed": before != after,
            "diff": diff[:MAX_CHARS], "diffTruncated": len(diff) > MAX_CHARS}


def _create(access: Access, kind: str, title: str, content: str, folder_id: Any) -> dict[str, Any]:
    access.need("create", "создавать материалы")
    if kind not in access.kinds:
        raise ToolError(f"Этому ключу не открыты материалы вида «{KIND_NAMES[kind]}»")
    folder = access.target_folder(folder_id)
    token = store.EDIT_VIA.set(_via(access))
    try:
        item = _call(ws.create_item, ws.ItemCreate(kind=kind, title=title, content=content), access.me)["item"]
    finally:
        store.EDIT_VIA.reset(token)
    if folder:
        _call(ws_folders.place_item, item["id"], ws_folders.PlaceBody(folderId=folder), access.me)
    _notify_self(access, item["id"], kind, content=False)
    return {"id": item["id"], "kind": kind, "title": item["title"], "folderId": folder}


def _page(text: str, args: dict[str, Any]) -> dict[str, Any]:
    offset = max(0, int(args.get("offset") or 0))
    limit = max(1000, min(int(args.get("max_chars") or DEFAULT_CHARS), MAX_CHARS))
    part = text[offset:offset + limit]
    out: dict[str, Any] = {"content": part}
    if offset + limit < len(text):
        out.update(truncated=True, nextOffset=offset + limit, totalChars=len(text))
    return out


def _with_section_ids(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Стабильный id раздела: путь заголовков и номер среди одноимённых соседей.

    Повторяющиеся заголовки («Что», «Проверка») — обычное дело в сборнике жалоб: по одному title их не различить.
    id вида «Реестр / Жалобы / Что#1» не зависит от текста раздела и переживает правки внутри него.
    """
    stack: list[tuple[int, str]] = []
    counts: dict[tuple[tuple[str, ...], str], int] = {}
    out: list[dict[str, Any]] = []
    for entry in entries:
        level, title = entry["level"], entry["title"]
        while stack and stack[-1][0] >= level:
            stack.pop()
        parent = tuple(name.casefold() for _, name in stack)
        key = (parent, title.casefold())
        index = counts.get(key, 0)
        counts[key] = index + 1
        path = [name for _, name in stack] + [title]
        out.append({**entry, "path": path, "index": index, "id": " / ".join(path) + f"#{index}"})
        stack.append((level, title))
    return out


def _outline(markdown: str, served: str, plain: bool) -> list[dict[str, Any]]:
    """Оглавление: заголовки Markdown с номером знака в том тексте, который отдаётся агенту (offset для read_item)."""
    heads = [(len(m.group(1)), m.group(2).strip()) for m in re.finditer(r"(?m)^(#{1,6})[ \t]+(.*?)[ \t]*$", markdown)]
    out: list[dict[str, Any]] = []
    if not plain:
        for m in re.finditer(r"(?m)^(#{1,6})[ \t]+(.*?)[ \t]*$", served):
            out.append({"level": len(m.group(1)), "title": m.group(2).strip(), "offset": m.start()})
        return _with_section_ids(out)
    pos = 0
    for level, title in heads:  # в простом тексте заголовок — обычная строка: ищем по порядку
        at = served.find(title, pos)
        if at >= 0:
            out.append({"level": level, "title": title, "offset": at})
            pos = at + len(title)
    return _with_section_ids(out)


def _outline_rows(markdown: str, served: str, plain: bool) -> list[dict[str, Any]]:
    """Оглавление для режима «только структура»: к заголовкам добавлена длина раздела в знаках."""
    outline = _outline(markdown, served, plain)
    rows: list[dict[str, Any]] = []
    for index, head in enumerate(outline):
        end = next((h["offset"] for h in outline[index + 1:] if h["level"] <= head["level"]), len(served))
        rows.append({**head, "chars": max(0, end - head["offset"])})
    return rows


def _section_map(markdown: str) -> dict[str, str]:
    """Разделы по стабильному id: от заголовка до следующего того же или более высокого уровня."""
    outline = _outline(markdown, markdown, False)
    out: dict[str, str] = {}
    for index, head in enumerate(outline):
        end = next((h["offset"] for h in outline[index + 1:] if h["level"] <= head["level"]), len(markdown))
        # Хвостовой перевод строки перед следующим заголовком — не правка раздела: иначе добавление раздела
        # в конец «меняло» бы предыдущий и приписывало его автору новой вставки.
        out[head["id"]] = markdown[head["offset"]:end].rstrip()
    return out


def _section_authors(access: Access, item: dict[str, Any], markdown: str, outline: list[dict[str, Any]],
                     limit: int) -> tuple[dict[int, dict[str, Any]], dict[str, Any]]:
    """Кто и когда последним менял каждый раздел: сравниваем текущий текст с сохранёнными версиями.

    У версии savedBy — автор состояния до правки. Поэтому переход «состояние i → состояние i+1» сделан автором
    состояния i (его savedBy/дата). Идём от свежего к старому и подписываем раздел при первом отличии.
    Возвращаем ещё и честную оговорку: сколько версий проверено, упёрлись ли в limit и была ли ошибка чтения.
    """
    meta: dict[str, Any] = {"versionsChecked": 0, "versionsAvailable": 0, "complete": True, "truncated": False, "error": None}
    if not outline:
        return {}, meta
    try:
        listing = _call(ws.list_versions, item["id"], access.me)
    except ToolError as exc:
        meta.update(complete=False, error=str(exc))
        return {}, meta
    versions = listing.get("versions") or []
    meta["versionsAvailable"] = len(versions)
    meta["truncated"] = len(versions) > limit
    current = listing.get("current") or {}
    states: list[dict[str, Any]] = [{"text": markdown, "by": current.get("savedByName") or "",
                                     "at": current.get("updatedAt")}]
    loaded = 0
    for version in versions[:limit]:
        try:
            content = _version_content(access, item["id"], version["id"]).get("content") or ""
        except ToolError as exc:
            meta["error"] = str(exc)
            break
        loaded += len(content)
        states.append({"text": _text({"kind": item["kind"]}, content),
                       "by": version.get("savedByName") or "", "at": version.get("createdAt")})
        if loaded > MAX_HISTORY_CHARS:
            meta["truncated"] = True
            break
    meta["versionsChecked"] = len(states) - 1
    maps = [_section_map(state["text"]) for state in states]
    ids = [head["id"] for head in outline]
    authors: dict[int, dict[str, Any]] = {}
    for index in range(len(states) - 1):
        newer, older = maps[index], maps[index + 1]
        for position, section_id in enumerate(ids):
            if position in authors:
                continue
            if newer.get(section_id, "") != older.get(section_id, ""):
                authors[position] = {"by": states[index]["by"], "at": states[index]["at"]}
        if len(authors) >= len(ids):
            break
    meta["complete"] = meta["error"] is None and (len(authors) >= len(ids) or (len(versions) <= limit and not meta["truncated"]))
    return authors, meta


def _table_structure(content: str, args: dict[str, Any]) -> list[dict[str, Any]]:
    """Структура книги без строк: листы и их размеры — чтобы не тянуть ячейки, когда нужен только состав."""
    from openpyxl import load_workbook

    # read_only: для структуры не нужны ни формулы, ни стили — большая книга не разворачивается целиком.
    book = load_workbook(io.BytesIO(base64.b64decode(content)), read_only=True, data_only=False)
    selected = str(args.get("sheet") or "")
    if selected and selected not in book.sheetnames:
        raise ToolError(f"Нет листа «{selected}». Листы: {', '.join(book.sheetnames)}", "not_found")
    return [{"name": sheet.title, "rows": sheet.max_row or 0, "columns": sheet.max_column or 0}
            for sheet in ([book[selected]] if selected else book.worksheets)]


def _pick_section(outline: list[dict[str, Any]], wanted: str) -> dict[str, Any] | None:
    """Раздел по id, пути заголовков или названию. Одноимённые разделы без уточнения — ошибка, а не первый попавшийся."""
    raw = " ".join(str(wanted or "").split()).lstrip("# ").strip()
    if not raw:
        return None
    key = raw.casefold()
    exact_id = [h for h in outline if h["id"].casefold() == key]
    if len(exact_id) == 1:
        return exact_id[0]
    exact_path = [h for h in outline if " / ".join(h["path"]).casefold() == key]
    if len(exact_path) == 1:
        return exact_path[0]
    exact_title = [h for h in outline if h["title"].casefold() == key]
    if len(exact_title) == 1:
        return exact_title[0]
    if len(exact_title) > 1:
        ids = ", ".join(h["id"] for h in exact_title[:8])
        raise ToolError(f"Заголовку «{raw}» отвечает {len(exact_title)} разделов: {ids}. Передайте id или путь заголовков", "text_not_unique")
    contains = [h for h in outline if key in h["title"].casefold()]
    if len(contains) == 1:
        return contains[0]
    if len(contains) > 1:
        ids = ", ".join(h["id"] for h in contains[:8])
        raise ToolError(f"«{raw}» подходит к {len(contains)} разделам: {ids}. Уточните id", "text_not_unique")
    return None


def _read_text(out: dict[str, Any], served: str, markdown: str, plain: bool, args: dict[str, Any]) -> None:
    """Текст материала страницей. Большие материалы не перечитывают целиком: ответ несёт оглавление (outline) с offset,
    а section читает один раздел — от заголовка до следующего того же или более высокого уровня."""
    outline = _outline(markdown, served, plain)
    section = str(args.get("section") or "").strip()
    if section:
        pick = _pick_section(outline, section)
        if not pick:
            listed = ", ".join(f"{h['title']} ({h['id']})" for h in outline[:30]) or "заголовков нет"
            raise ToolError(f"Раздел «{section}» не найден. Разделы: {listed}", "not_found")
        end = next((h["offset"] for h in outline if h["offset"] > pick["offset"] and h["level"] <= pick["level"]), len(served))
        out.update(section=pick["title"], sectionId=pick["id"], sectionPath=pick["path"],
                   sectionOffset=pick["offset"], **_page(served[pick["offset"]:end], args))
        out["note"] = "offset и nextOffset считаются от начала раздела; sectionId не зависит от правок внутри раздела"
        return
    out.update(_page(served, args))
    if outline and (out.get("truncated") or len(served) > 8000 or len(outline) >= 6):
        out["outline"] = outline[:80]


def _note_tabs(content: str) -> list[dict[str, Any]]:
    """Границы вкладок как в noteTabs.ts: служебные строки остаются вне редактируемого текста."""
    markers = list(re.finditer(r"(?m)^<!-- shar-tab: (.*?) -->\n?", content))
    tabs = []
    start = 0
    title = "Основная"
    for marker in markers:
        if marker.start() == 0:
            title, start = marker.group(1), marker.end()
            continue
        end = marker.start() - (1 if content[marker.start() - 1:marker.start()] == "\n" else 0)
        tabs.append({"title": title, "start": start, "end": end})
        title, start = marker.group(1), marker.end()
    tabs.append({"title": title, "start": start, "end": len(content)})
    return tabs


def _note_tab(content: str, name: str) -> dict[str, Any]:
    matches = [tab for tab in _note_tabs(content) if tab["title"].casefold() == name.casefold()]
    if not matches:
        raise ToolError(f"Вкладка «{name}» не найдена. Доступны: {', '.join(t['title'] for t in _note_tabs(content))}", "not_found")
    if len(matches) > 1:
        raise ToolError(f"Название «{name}» повторяется: выберите уникальную вкладку", "text_not_unique")
    return matches[0]


def _table_rows(content: str, args: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Страница листа (или всей книги): строки режутся по max_rows и по бюджету знаков JSON, а не посреди данных.

    Листание двумерное: nextRange сначала ведёт по строкам, а когда строки кончились — к следующему блоку колонок
    (nextColumnRange/nextColumnOffset), так что таблица в сотни колонок читается целиком без ручного подбора букв.
    """
    from openpyxl import load_workbook
    from openpyxl.utils import get_column_letter, range_boundaries

    args = args or {}
    # Не read_only: нужны формулы и гиперссылки; data_only=True вернул бы только старый кеш результата формулы.
    book = load_workbook(io.BytesIO(base64.b64decode(content)), data_only=False)
    selected = str(args.get("sheet") or "")
    if selected and selected not in book.sheetnames:
        raise ToolError(f"Нет листа «{selected}». Листы: {', '.join(book.sheetnames)}", "not_found")
    sheets = [book[selected]] if selected else list(book.worksheets)
    requested = str(args.get("range") or "").strip().upper()
    if requested and not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?", requested):
        raise ToolError("range — диапазон латиницей, например A1:B20; лист укажите отдельно в sheet")
    if requested and len(sheets) > 1:
        sheets = sheets[:1]
    offset = max(0, int(args.get("offset") or 0))
    if offset and len(sheets) > 1:
        raise ToolError("offset работает для одного листа: укажите sheet")
    max_rows = max(1, min(int(args.get("max_rows") or MAX_TABLE_ROWS), MAX_TABLE_ROWS))
    max_cols = max(1, min(int(args.get("max_cols") or MAX_TABLE_COLS), MAX_TABLE_COLS))
    budget = max(1000, min(int(args.get("max_chars") or DEFAULT_TABLE_CHARS), MAX_CHARS))
    result = []
    used = 0
    for sheet in sheets:
        # iter_rows создаёт пустые ячейки до запрошенной границы, поэтому исходный размер запоминаем до чтения.
        total_rows, total_cols = sheet.max_row or 0, sheet.max_column or 0
        if requested:
            first_col, first_row, ask_last_col, ask_last_row = range_boundaries(requested)
            last_col = min(ask_last_col, first_col + max_cols - 1)
            window_last = min(ask_last_row, first_row + max_rows - 1)
        else:
            first_col = 1
            first_row = 1 + offset
            last_col = min(max_cols, max(1, total_cols))
            window_last = first_row + max_rows - 1
        rows: list[list[Any]] = []
        links: dict[str, str] = {}
        filled: dict[tuple[int, int], str] = {}
        scanned_last = first_row - 1  # последняя просмотренная строка окна (включая пустые, чтобы не застрять на них)
        stopped_row = 0  # строка, не влезшая в бюджет знаков: с неё начнётся следующая страница
        hard_last = min(window_last, total_rows) if total_rows else window_last
        if total_rows:
            for row_index, row in enumerate(sheet.iter_rows(min_row=first_row, max_row=hard_last, min_col=first_col, max_col=last_col),
                                           start=first_row):
                values = [_cell_value(cell.value) if cell.value is not None else "" for cell in row]
                row_links: dict[str, str] = {}
                for cell in row:
                    link = cell.hyperlink
                    if link is not None and (link.target or link.location):
                        row_links[cell.coordinate] = str(link.target or f"#{link.location}")
                    bg = xlsxstyle.fill_of(cell)
                    if bg:
                        filled[(row_index - 1, cell.column - 1)] = bg
                size = len(json.dumps(values, ensure_ascii=False, default=str)) + 2
                if rows and used + size > budget:
                    stopped_row = row_index
                    break
                rows.append(values)
                links.update(row_links)
                used += size
                scanned_last = row_index
        # Хвостовые пустые строки не показываем (в таблицах бывают оформленные пустые строки внизу), но из окна они ушли.
        while rows and not any(str(v).strip() for v in rows[-1]):
            rows.pop()
        if rows:
            cut_row = first_row + len(rows) - 1
            links = {ref: url for ref, url in links.items() if int(re.sub(r"\D", "", ref) or 0) <= cut_row}
        width = max((max((i + 1 for i, v in enumerate(r) if str(v).strip()), default=0) for r in rows), default=0)
        rows = [r[:width] for r in rows]
        next_first = stopped_row if stopped_row else scanned_last + 1
        has_more_rows = bool(total_rows) and next_first <= total_rows
        column_more = last_col < total_cols
        has_more = has_more_rows or column_more
        shown_last = max(scanned_last, first_row)
        if rows and not stopped_row:
            shown_last = max(scanned_last, first_row + len(rows) - 1)
        if total_rows:
            shown_last = min(shown_last, total_rows)
        if shown_last < first_row:
            shown_last = first_row
        entry: dict[str, Any] = {
            "name": sheet.title, "rows": rows, "rowsReturned": len(rows), "totalRows": total_rows, "totalColumns": total_cols,
            "hasMore": has_more, "truncated": has_more,
            "range": f"{get_column_letter(first_col)}{first_row}:{get_column_letter(last_col)}{shown_last}",
        }
        if has_more_rows:
            entry["nextOffset"] = next_first - 1
            entry["nextRow"] = next_first
            entry["nextRange"] = (f"{get_column_letter(first_col)}{next_first}:"
                                  f"{get_column_letter(last_col)}{min(next_first + max_rows - 1, total_rows)}")
        if column_more:
            entry["columnsHasMore"] = True
            entry["nextColumnOffset"] = last_col
            c1 = last_col + 1
            c2 = min(c1 + max_cols - 1, total_cols)
            column_range = f"{get_column_letter(c1)}1:{get_column_letter(c2)}{min(max_rows, total_rows or max_rows)}"
            entry["nextColumnRange"] = column_range
            if not has_more_rows:
                entry["nextRange"] = column_range
        if links:
            entry["links"] = links
        # Настоящая заливка ячеек (цвет фона) — компактно прямоугольниками, чтобы агент видел, что уже покрашено.
        visible_fills = {pos: bg for pos, bg in filled.items() if pos[0] + 1 <= shown_last}
        if visible_fills:
            rects, cut = xlsxstyle.fill_rects(visible_fills)
            if rects:
                entry["fills"] = rects
                if cut:
                    entry["fillsTruncated"] = True
        result.append(entry)
    return result


def _cell_value(value: Any) -> Any:
    return value if value is None or isinstance(value, (int, float, bool)) else str(value)


def _value_and_link(cell: dict[str, Any]) -> tuple[Any, str]:
    """Значение и ссылка ячейки из вызова. Ссылку можно дать полем link, объектом value: {text, hyperlink} или
    формулой =HYPERLINK("адрес"; "текст") — все три способа пишут настоящую ссылку ячейки."""
    value = cell.get("value")
    link = str(cell.get("link") or "").strip()
    if isinstance(value, dict):
        link = link or str(value.get("hyperlink") or value.get("link") or value.get("url") or "").strip()
        value = value.get("text", value.get("value"))
    if isinstance(value, str):
        match = _HYPERLINK_FORMULA.match(value.strip())
        if match:
            link = link or match.group(1)
            value = match.group(2) if match.group(2) is not None else match.group(1)
    return _cell_value(value), link


def _cell_bg(cell: dict[str, Any]) -> tuple[bool, str | None]:
    """Заливка ячейки из вызова агента (bg/fill/background) → (задана ли, #RRGGBB | None)."""
    try:
        return xlsxstyle.cell_bg(cell)
    except xlsxstyle.FillError as exc:
        raise ToolError(str(exc)) from None


def _fill_entries(operation: dict[str, Any]) -> list[tuple[str, str | None]]:
    """Диапазоны заливки операции update_table/create_table: fills=[{range, bg}] и/или range+bg."""
    try:
        return xlsxstyle.fill_entries(operation)
    except xlsxstyle.FillError as exc:
        raise ToolError(str(exc)) from None


def _apply_fills(sheet: Any, entries: list[tuple[str, str | None]]) -> int:
    """Покрасить диапазоны на листе openpyxl; вернуть число ячеек."""
    try:
        return xlsxstyle.apply_fills(sheet, entries)
    except xlsxstyle.FillError as exc:
        raise ToolError(str(exc)) from None


def _write_cell(sheet: Any, ref: str, cell: dict[str, Any]) -> None:
    """Записать значение (и ссылку) и/или заливку в ячейку листа openpyxl. Без value/link меняется только заливка."""
    target = sheet[ref]
    has_bg, bg = _cell_bg(cell)
    has_value = "value" in cell or bool(str(cell.get("link") or "").strip())
    if has_value:
        value, link = _value_and_link(cell)
        # Старая ссылка не должна пережить смену значения: в xlsx она хранится отдельно от текста ячейки, и без явного
        # сброса ячейка показывала новый текст, а вела по прежнему адресу.
        target.hyperlink = None
        target.value = value
        if link:
            target.hyperlink = link
            if target.value in (None, ""):
                target.value = link
    if has_bg:
        xlsxstyle.paint(target, bg)


def _last_data_row(sheet: Any) -> int:
    """Номер последней строки листа со значением (1…), 0 — пустой лист. max_row openpyxl считает и пустые
    оформленные строки — добавленные строки встали бы далеко внизу."""
    for row in range(sheet.max_row, 0, -1):
        if any(cell.value not in (None, "") for cell in sheet[row]):
            return row
    return 0


def _row_cells(row: Any) -> list[tuple[dict[str, Any] | None, Any]]:
    """Ячейки строки append_rows: обычное значение или объект {value, link, bg}."""
    if not isinstance(row, (list, tuple)):
        raise ToolError("Строка append_rows — список значений ячеек")
    out: list[tuple[dict[str, Any] | None, Any]] = []
    for raw in row:
        if xlsxstyle.category(raw) == "cell":
            out.append((raw, None))
        else:
            out.append((None, _cell_value(raw)))
    return out


def _append_rows_file(sheet: Any, rows: list[Any]) -> None:
    """Дописать строки в лист openpyxl после последней строки со значениями (а не после пустых оформленных)."""
    from openpyxl.utils import get_column_letter

    start = _last_data_row(sheet)
    for i, row in enumerate(rows):
        for c, (obj, value) in enumerate(_row_cells(row), start=1):
            ref = f"{get_column_letter(c)}{start + i + 1}"
            if obj is not None:
                _write_cell(sheet, ref, obj)
            else:
                sheet[ref] = value


def _new_table(sheets: list[dict[str, Any]]) -> str:
    from openpyxl import Workbook
    from openpyxl.utils import get_column_letter

    book = Workbook()
    book.remove(book.active)
    for index, sheet in enumerate(sheets or [{"name": "Лист1", "rows": []}]):
        if not isinstance(sheet, dict):
            raise ToolError("Каждый лист — объект {name, rows}")
        rows = sheet.get("rows") or []
        if not isinstance(rows, list):
            raise ToolError(f"Лист «{sheet.get('name') or index + 1}»: rows — список строк")
        if len(rows) > MAX_CREATE_ROWS:
            raise ToolError(f"Слишком много строк за раз: {len(rows)} (до {MAX_CREATE_ROWS}). Создайте таблицу с началом и добавляйте "
                            f"остальное через update_table append_rows")
        width = max((len(row) for row in rows if isinstance(row, (list, tuple))), default=0)
        if width > MAX_CREATE_COLS:
            raise ToolError(f"Слишком много колонок: {width} (до {MAX_CREATE_COLS})")
        target = book.create_sheet(title=(str(sheet.get("name") or f"Лист{index + 1}"))[:31])
        for r_index, row in enumerate(rows, start=1):
            if not isinstance(row, (list, tuple)):
                raise ToolError("Строка таблицы — список значений ячеек")
            for c_index, raw in enumerate(row, start=1):
                ref = f"{get_column_letter(c_index)}{r_index}"
                if xlsxstyle.category(raw) == "cell":
                    _write_cell(target, ref, raw)
                else:
                    target[ref] = _cell_value(raw)
        entries = _fill_entries({"fills": sheet.get("fills")}) if sheet.get("fills") is not None else []
        if entries:
            _apply_fills(target, entries)
    out = io.BytesIO()
    book.save(out)
    return base64.b64encode(out.getvalue()).decode("ascii")


# ── инструменты ─────────────────────────────────────────────────────────────

def _matched_in(row: dict[str, Any], query: str) -> list[str]:
    """Запасной расчёт, если сервер не прислал matchedIn: название и текст проверяем по словам запроса."""
    if row.get("matchedIn"):
        return list(row["matchedIn"])
    terms = store.search_terms(query)
    if not terms:
        return []
    title = (row.get("title") or "").lower()
    snippet = (row.get("snippet") or "").lower()
    marks: list[str] = []
    if all(term in title for term in terms):
        marks.append("title")
    if any(term in snippet for term in terms):
        marks.append("text")
    return marks


def list_items(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    kind = args.get("kind") or None
    if kind and kind not in store.KINDS:
        raise ToolError("kind: note, document, table или presentation")
    scope = str(args.get("scope") or "all")
    if scope not in ("all", "title", "text"):
        raise ToolError("scope: all — название и текст, title — только название, text — только текст")
    query = str(args.get("query") or "").strip()
    if scope != "all" and not query:
        raise ToolError("scope работает вместе с query")
    if kind and kind not in access.kinds:
        return {"items": [], "total": 0}
    items = _call(ws.list_items, kind, query, False, 1000, scope, access.me)["items"]
    items = [i for i in items if access.visible(i["kind"], i["ownerId"], i.get("folderId"), i["id"])]
    if args.get("folder_id"):
        items = [i for i in items if (i.get("folderId") or "") == str(args["folder_id"])]
    offset = max(0, int(args.get("offset") or 0))
    limit = max(1, min(int(args.get("limit") or 25), 200))
    page = [_brief(i, access) for i in items[offset:offset + limit]]
    if query:
        for row in page:
            if "matchedIn" in row:
                continue
            marks = _matched_in(row, query)
            if marks:
                row["matchedIn"] = marks
    if query and scope != "title" and args.get("matches", True):
        # Где именно нашлось: раздел и offset — читать нужный кусок по read_item (section / offset), а не материал целиком.
        for row in page[:MATCHED_ITEMS]:
            found = _matches(access, row["id"], query)
            if found:
                row["matches"] = found
    return {"items": page, "total": len(items)}


MATCHED_ITEMS = 8


def _matches(access: Access, item_id: str, query: str) -> list[dict[str, Any]]:
    """До трёх мест в материале, где встречаются слова запроса (с учётом форм слова): фрагмент, раздел, offset для read_item."""
    try:
        item = access.load(item_id)
    except ToolError:
        return []
    if item["kind"] not in ("note", "document"):
        return []
    text = _text(item)
    lower = text.lower()
    spots: list[tuple[int, int]] = []
    for term in [t for t in query.lower().split() if t][:6]:
        stem = term[:max(4, len(term) - 2)]  # «договоры» ищется и в «договору»
        at = lower.find(stem)
        while at >= 0 and len(spots) < 12:
            spots.append((at, len(stem)))
            at = lower.find(stem, at + len(stem))
    out: list[dict[str, Any]] = []
    outline = _outline(text, text, False)
    for at, size in sorted(spots):
        if any(abs(at - m["offset"]) < 160 for m in out):
            continue
        head = next((h["title"] for h in reversed(outline) if h["offset"] <= at), "")
        out.append({"offset": at, "section": head,
                    "text": ("…" if at > 60 else "") + " ".join(text[max(0, at - 60):at + size + 110].split()) + "…"})
        if len(out) >= 3:
            break
    return out


def list_folders(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    shown = [f for f in access.folders if access.folder_ok(f["id"])]
    ids = {f["id"] for f in shown}
    return {"folders": [{"id": f["id"], "title": f["title"], "parentId": f.get("parentId") if f.get("parentId") in ids else None,
                         "path": access.paths[f["id"]], "mine": f.get("role") == "owner",
                         "counts": {k: n for k, n in (f.get("counts") or {}).items() if k in access.kinds}} for f in shown],
            "restricted": access.allowed is not None}


def _structure(out: dict[str, Any], access: Access, item: dict[str, Any], markdown: str, served: str,
               plain: bool, args: dict[str, Any]) -> None:
    """Режим «только структура»: заголовки и длины разделов, без текста. Так 18 тысяч знаков не тянутся ради оглавления."""
    rows = _outline_rows(markdown, served, plain)
    out["outline"] = rows[:200]
    if len(rows) > 200:
        out["outlineTruncated"] = True
    out.update(mode="outline", totalChars=len(served),
               note="Только структура. Текст раздела — read_item с section; кусок — offset; вся страница — mode=content.")
    if args.get("with_history"):
        limit = max(1, min(int(args.get("history_versions") or 5), 20))
        authors, meta = _section_authors(access, item, markdown, rows, limit)
        for index, row in enumerate(out["outline"]):
            if index in authors:
                row.update(authors[index])
        out["history"] = meta
        out["historyNote"] = ("Автор и дата — последняя правка раздела в проверенных версиях. "
                              "complete=false — история длиннее или недоступна: не считайте пустые поля доказательством.")


def read_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item = access.load(args.get("id"))
    content = item.get("content") or ""
    mode = str(args.get("mode") or "content")
    if mode not in ("content", "outline"):
        raise ToolError("mode: content — текст, outline — только структура")
    out: dict[str, Any] = {"id": item["id"], "kind": item["kind"], "url": item_url(item["kind"], item["id"]),
                           "title": item["title"], "updatedAt": item["updatedAt"],
                           "folder": access.paths.get(item.get("folderId") or "", ""),
                           "canEdit": bool(item.get("canEdit")) and access.level >= LEVELS["edit"]}
    if item["kind"] == "note":
        tabs = _note_tabs(content)
        out["tabs"] = [{"title": tab["title"], "chars": tab["end"] - tab["start"]} for tab in tabs]
        served = content
        if args.get("tab"):
            tab = _note_tab(content, str(args["tab"]))
            served = content[tab["start"]:tab["end"]]
            out["tab"] = tab["title"]
        out["format"] = "markdown"
        if mode == "outline":
            _structure(out, access, item, content, served, False, args)
        else:
            _read_text(out, served, served, False, args)
    elif item["kind"] == "document":
        try:
            snapshot = json.loads(content)
        except ValueError:
            snapshot = docformat.empty_snapshot(item["title"])
        plain = args.get("format") == "text"
        markdown = docformat.snapshot_to_markdown(snapshot)
        text = docformat.snapshot_text(snapshot) if plain else markdown
        out["format"] = "text" if plain else "markdown"
        if mode == "outline":
            _structure(out, access, item, markdown, text, plain, args)
        else:
            _read_text(out, text, markdown, plain, args)
    elif item["kind"] == "table":
        try:
            if mode == "outline":
                sheets = _table_structure(content, args)
                out.update(format="sheets", sheets=sheets, sheetNames=[s["name"] for s in sheets], mode="outline",
                           note="Только листы и их размеры. Строки — read_item с sheet и range/offset.")
            else:
                sheets = _table_rows(content, args)
                out.update(format="sheets", sheets=sheets, sheetNames=[s["name"] for s in sheets])
        except ToolError:
            raise
        except Exception as exc:
            raise ToolError(f"Таблицу не удалось прочитать: {exc}") from exc
    else:
        text = store.text_of(item["kind"], content)
        if mode == "outline":
            out.update(format="text", mode="outline", totalChars=len(text), slides=store.slide_count(content),
                       note="Структура презентации: число слайдов. Текст — mode=content.")
        else:
            out.update(format="text", **_page(text, args))
    return out


def create_note(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    return _create(access, "note", str(args.get("title") or ""), str(args.get("markdown") or ""), args.get("folder_id"))


def update_note(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("edit", "править материалы")
    item = access.load(args.get("id"))
    if item["kind"] != "note":
        raise ToolError(f"Это {KIND_NAMES[item['kind']]}, а не заметка")
    text = str(args.get("markdown") or "")
    if (args.get("mode") or "replace") == "append":
        base = item.get("content") or ""
        text = f"{base.rstrip()}\n\n{text}" if base.strip() else text
    if args.get("dry_run"):
        return _preview(item, text)
    return {**_write(access, item, content=text, **({"title": str(args["title"])} if args.get("title") else {})), "ok": True}


def _replacements(args: dict[str, Any]) -> list[dict[str, Any]]:
    """Одна или несколько точечных замен; всю пачку применяем до единственной записи материала."""
    edits = args.get("replacements")
    if edits is None:
        edits = [args]
    if not isinstance(edits, list) or not 1 <= len(edits) <= 50:
        raise ToolError("replacements — список от 1 до 50 замен {old_text, new_text}")
    for edit in edits:
        if not isinstance(edit, dict) or not isinstance(edit.get("old_text"), str) or not edit["old_text"] or not isinstance(edit.get("new_text"), str):
            raise ToolError("У каждой замены нужны непустой old_text и строка new_text")
    return edits


def edit_note(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    from app.modules.mcp import textmatch

    access.need("edit", "править материалы")
    item = access.load(args.get("id"))
    if item["kind"] != "note":
        raise ToolError(f"Это {KIND_NAMES[item['kind']]}, а не заметка")
    content = item.get("content") or ""
    tab_name = str(args.get("tab") or "")
    tab = _note_tab(content, tab_name) if tab_name else None
    segment = content[tab["start"]:tab["end"]] if tab else content
    replaced = 0
    for edit in _replacements(args):
        old, new = edit["old_text"], edit["new_text"]
        if tab and re.search(r"(?m)^<!-- shar-tab:", new):
            raise ToolError("При правке одной вкладки нельзя добавлять служебный маркер другой вкладки")
        matches, _ = textmatch.spans(segment, old)
        count = len(matches)
        if not count:
            raise ToolError(f"Такого текста в заметке нет. {textmatch.explain_miss(segment, old)}", "text_not_found")
        if count > 1 and not edit.get("replace_all", args.get("replace_all")):
            raise ToolError(f"Текст встречается {count} раз: возьмите кусок длиннее или включите replace_all", "text_not_unique")
        all_matches = edit.get("replace_all", args.get("replace_all"))
        for start, end in reversed(matches if all_matches else matches[:1]):
            segment = segment[:start] + new + segment[end:]
        replaced += count if all_matches else 1
    if tab:
        content = content[:tab["start"]] + segment + content[tab["end"]:]
    else:
        content = segment
    if args.get("dry_run"):
        return {**_preview(item, content), "replaced": replaced}
    return {**_write(access, item, content=content), "replaced": replaced}


def create_document(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    title = str(args.get("title") or "")
    snapshot = docformat.markdown_to_snapshot(title, str(args.get("markdown") or ""))
    return _create(access, "document", title, json.dumps(snapshot, ensure_ascii=False), args.get("folder_id"))


def _document(access: Access, args: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    access.need("edit", "править материалы")
    item = access.load(args.get("id"))
    if item["kind"] != "document":
        raise ToolError(f"Это {KIND_NAMES[item['kind']]}, а не документ")
    try:
        return item, json.loads(item.get("content") or "")
    except ValueError:
        return item, docformat.empty_snapshot(item["title"])


SECTION_MODES = ("replace_section", "delete_section", "append_to_section", "insert_after_heading", "insert_before_heading")


def update_document(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item, snapshot = _document(access, args)
    markdown, mode = str(args.get("markdown") or ""), str(args.get("mode") or "append")
    try:
        if mode == "append":
            snapshot = docformat.append_markdown(snapshot, markdown)
        elif mode == "insert":
            snapshot = docformat.insert_markdown(snapshot, markdown, str(args.get("after_text") or ""))
        elif mode == "replace":
            snapshot = docformat.markdown_to_snapshot(item["title"], markdown)
        elif mode in SECTION_MODES:
            snapshot = docformat.edit_section(snapshot, mode, str(args.get("heading") or ""), markdown)
        else:
            raise ToolError("mode — append, insert, replace или по заголовку: " + ", ".join(SECTION_MODES))
    except docformat.TextNotFound as exc:
        raise ToolError(str(exc), "text_not_found") from exc
    content = json.dumps(snapshot, ensure_ascii=False)
    if args.get("dry_run"):
        return _preview(item, content)
    return {**_write(access, item, content=content), "ok": True, "mode": mode}


def _agent_label(access: Access) -> str:
    """Подпись зоны агента: имя ключа запуска («Claude», «GPT»…) без служебных хвостов."""
    name = str(access.ctx.key_name or "").split("(")[0].split("·")[0].strip()
    return name[:30] or "Агент"


def _show_work(access: Access, item: dict[str, Any], quotes: list[str], *, seconds: int = 8) -> None:
    """Подсветить у открывших документ, где агент только что правил (зона на несколько секунд). Не ломает правку."""
    try:
        from app.modules.workspace import zones

        for quote in [q for q in quotes if q and q.strip()][:3]:
            zones.claim(str(item["id"]), access.me.user_id, f"{_agent_label(access)} правит", quote, ttl=seconds)
    except Exception as exc:  # noqa: BLE001
        log.debug("zones: show work failed: %s", exc)


def document_focus(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    """Занять зону документа перед правкой: люди видят, где работает агент, и не могут печатать внутри неё."""
    from app.modules.workspace import zones

    item, snapshot = _document(access, args)
    if not item.get("canEdit"):
        raise ToolError("Этот материал вам открыт только для просмотра", "permission_denied")
    quote = " ".join(str(args.get("quote") or "").split())
    if not quote:
        raise ToolError("quote — кусок текста документа (абзац или несколько), который вы будете править")
    if quote not in " ".join(docformat.snapshot_text(snapshot).split()):
        raise ToolError("Такого текста в документе нет — возьмите его из read_item (format=text) дословно", "text_not_found")
    note = str(args.get("note") or "").strip()[:40]
    zone = zones.claim(str(item["id"]), access.me.user_id, f"{_agent_label(access)}{': ' + note if note else ''}", quote,
                       ttl=int(args.get("seconds") or zones.DEFAULT_TTL), zone_id=str(args.get("zone_id") or "") or None)
    return {"zone": {"id": zone["id"], "label": zone["label"], "until": zone["until"]},
            "note": "Зона занята: люди её видят и внутри неё не печатают. Правьте (edit_document), затем document_release. "
                    "Зона живёт seconds (по умолчанию 90 с) и продлевается повторным document_focus с тем же zone_id."}


def document_release(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    from app.modules.workspace import zones

    access.need("edit", "править материалы")
    item = access.load(args.get("id"))
    return {"released": zones.release(str(item["id"]), access.me.user_id, str(args.get("zone_id") or "") or None)}


def edit_document(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item, snapshot = _document(access, args)
    try:
        count = sum(docformat.replace_text(snapshot, edit["old_text"], edit["new_text"],
                                           replace_all=bool(edit.get("replace_all", args.get("replace_all"))))
                    for edit in _replacements(args))
    except docformat.TextNotFound as exc:
        raise ToolError(str(exc), "text_not_found") from exc
    content = json.dumps(snapshot, ensure_ascii=False)
    if args.get("dry_run"):
        return {**_preview(item, content), "replaced": count}
    written = _write(access, item, content=content)
    _show_work(access, item, [edit["new_text"] for edit in _replacements(args)])
    return {**written, "replaced": count}


def create_table(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    sheets = args.get("sheets") or [{"name": "Лист1", "rows": args.get("rows") or [], "fills": args.get("fills")}]
    if not isinstance(sheets, list):
        raise ToolError("sheets — список листов {name, rows, fills}")
    return _create(access, "table", str(args.get("title") or ""), _new_table(sheets), args.get("folder_id"))


def update_table(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    from openpyxl import load_workbook

    access.need("edit", "править материалы")
    item = access.load(args.get("id"))
    if item["kind"] != "table":
        raise ToolError(f"Это {KIND_NAMES[item['kind']]}, а не таблица")
    operations = args.get("operations")
    if operations is None:
        operations = [args]
    if not isinstance(operations, list) or not operations or len(operations) > MAX_TABLE_OPERATIONS:
        raise ToolError(f"operations — от 1 до {MAX_TABLE_OPERATIONS} операций {{sheet, cells, append_rows, delete_rows, fills, create_sheet}}")
    book = load_workbook(io.BytesIO(base64.b64decode(item.get("content") or "")))
    # Таблица открыта у кого-то — правим «на глазах» через совместную правку (agent_stream), без перезаписи файла.
    if not args.get("dry_run"):
        streamed = _stream_table(access, item, book, operations)
        if streamed is not None:
            return streamed
    results = []
    for operation in operations:
        if not isinstance(operation, dict):
            raise ToolError("Каждая операция таблицы — объект")
        cells, rows, drop = operation.get("cells") or [], operation.get("append_rows") or [], operation.get("delete_rows") or []
        entries = _fill_entries(operation)
        if not cells and not rows and not drop and not entries and not operation.get("create_sheet"):
            raise ToolError("Нечего менять: передайте cells, append_rows, delete_rows, fills (заливку) и/или create_sheet")
        if len(cells) > MAX_TABLE_CELLS or len(rows) > MAX_TABLE_APPEND_ROWS or len(drop) > MAX_TABLE_APPEND_ROWS:
            raise ToolError(f"В одной операции — не больше {MAX_TABLE_CELLS} ячеек и {MAX_TABLE_APPEND_ROWS} строк (разделите на несколько операций)")
        if not all(isinstance(n, int) and n >= 1 for n in drop):
            raise ToolError("delete_rows — номера строк листа, начиная с 1")
        name = operation.get("sheet")
        if name and name not in book.sheetnames:
            # Новый лист — только по явной просьбе, чтобы опечатка в имени не плодила пустые листы.
            if not operation.get("create_sheet"):
                raise ToolError(f"Нет листа «{name}». Листы: {', '.join(book.sheetnames)}. Чтобы создать — create_sheet: true", "not_found")
            book.create_sheet(str(name)[:31])
        sheet = book[name] if name else book.worksheets[0]
        refs = []
        styled = 0
        for cell in cells:
            ref = str((cell or {}).get("ref") or "").upper()
            if not _CELL.fullmatch(ref):
                raise ToolError(f"Неверный адрес ячейки «{ref}»: нужен вид B2 латиницей")
            has_bg, _bg = _cell_bg(cell)
            if has_bg:
                styled += 1
            _write_cell(sheet, ref, cell)
            refs.append(ref)
        _append_rows_file(sheet, rows)
        # Удаляем с конца, чтобы номера оставшихся строк не съезжали; номера — как в read_item (шапка = 1).
        for n in sorted(set(drop), reverse=True):
            sheet.delete_rows(n)
        # Заливка — после строк и удаления: диапазон ложится на итоговое место ячеек.
        styled += _apply_fills(sheet, entries) if entries else 0
        results.append({"sheet": sheet.title, "cells": len(cells), "cellRefs": refs,
                        "appendedRows": len(rows), "deletedRows": len(set(drop)), "filledCells": styled})
    out = io.BytesIO()
    book.save(out)
    content = base64.b64encode(_keep_editor_parts(item.get("content") or "", out.getvalue())).decode("ascii")
    if args.get("dry_run"):
        return {**_preview(item, content), "operations": results}
    return {**_write(access, item, content=content), **results[0], "operations": results}


# Части файла, которые пишет свой редактор таблиц и которых openpyxl не знает (теряет при сохранении): диаграммы,
# условное форматирование, заметки и прочее — xl/shar/extras.json; номера листов — docProps/custom.xml.
_EDITOR_PARTS = ("xl/shar/extras.json", "docProps/custom.xml")


def _keep_editor_parts(original_b64: str, saved: bytes) -> bytes:
    """Вернуть в файл, сохранённый openpyxl, части своего редактора из исходного (иначе после правки агента пропадали
    диаграммы и правила). Не вышло — файл как есть."""
    import zipfile

    try:
        src = zipfile.ZipFile(io.BytesIO(base64.b64decode(original_b64)))
        keep = {name: src.read(name) for name in _EDITOR_PARTS if name in src.namelist()}
        if not keep:
            return saved
        dst = zipfile.ZipFile(io.BytesIO(saved))
        missing = {name: data for name, data in keep.items() if name not in dst.namelist()}
        if not missing:
            return saved
        files = {name: dst.read(name) for name in dst.namelist()}
        types = files.get("[Content_Types].xml", b"").decode("utf-8")
        if "xl/shar/extras.json" in missing and 'Extension="json"' not in types:
            types = types.replace("</Types>", '<Default Extension="json" ContentType="application/json"/></Types>')
        if "docProps/custom.xml" in missing:
            if "/docProps/custom.xml" not in types:
                types = types.replace("</Types>", '<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>')
            rels = files.get("_rels/.rels", b"").decode("utf-8")
            if rels and "docProps/custom.xml" not in rels:
                files["_rels/.rels"] = rels.replace("</Relationships>", '<Relationship Id="rIdSharCustom" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/></Relationships>').encode("utf-8")
        files["[Content_Types].xml"] = types.encode("utf-8")
        files.update(missing)
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            for name, data in files.items():
                z.writestr(name, data)
        return out.getvalue()
    except Exception:
        return saved


def _stream_style(bg: str | None) -> dict[str, Any]:
    """Частичная правка оформления для журнала совместной правки: sm — слить с текущим стилем ячейки, а не заменить
    его целиком (так заливка не стирает шрифт, границы и формат числа)."""
    return {"s": {"bg": {"rgb": bg}}, "sm": 1}


def _stream_cell(cell: dict[str, Any], agent_stream: Any) -> dict[str, Any] | None:
    """Ячейка из вызова агента → запись для set-range-values (значение/ссылка и/или заливка)."""
    has_bg, bg = _cell_bg(cell)
    has_value = "value" in cell or bool(str(cell.get("link") or "").strip())
    payload: dict[str, Any] | None = None
    if has_value:
        value, link = _value_and_link(cell)
        payload = agent_stream.cell_payload(value, link)
        if payload is None:
            # Явно очищаем значение, но оставляем оформление (заливку): пустая запись не должна удалить ячейку целиком.
            payload = {"v": None, "f": None, "p": None}
    if has_bg:
        payload = {**(payload or {}), **_stream_style(bg)}
    return payload


def _merge_stream_payload(old: dict[str, Any] | None, new: dict[str, Any] | None) -> dict[str, Any] | None:
    """Слить две записи одной ячейки в одной операции: значение и частичный стиль не затирают друг друга."""
    if not old:
        return new
    if not new:
        return old
    style: dict[str, Any] | None = None
    if old.get("sm") and new.get("sm"):
        style = {**(old.get("s") or {}), **(new.get("s") or {})}
    elif new.get("sm"):
        style = new.get("s")
    elif old.get("sm"):
        style = old.get("s")
    merged = {k: v for k, v in old.items() if k not in ("s", "sm")}
    merged.update({k: v for k, v in new.items() if k not in ("s", "sm")})
    if style is not None:
        merged["s"] = style
        merged["sm"] = 1
    return merged


def _stream_table(access: Access, item: dict[str, Any], book: Any, operations: list[Any]) -> dict[str, Any] | None:
    """update_table для открытой таблицы: ячейки, новые строки и заливка — потоком через совместную правку (видно, как
    агент заполняет таблицу; правки людей не сбрасываются). None — путь не подходит (таблица закрыта, удаление строк
    или новый лист), тогда пишем файл как раньше."""
    from app.modules.workspace import agent_stream

    if not item.get("canEdit"):
        raise ToolError("Этот материал вам открыт только для просмотра", "permission_denied")
    head = agent_stream.live_head(str(item["id"]))
    if not head:
        return None
    for operation in operations:
        if not isinstance(operation, dict) or operation.get("delete_rows") or operation.get("create_sheet"):
            return None
        name = operation.get("sheet")
        if name and name not in book.sheetnames:
            return None
        entries = _fill_entries(operation)
        if not operation.get("cells") and not operation.get("append_rows") and not entries:
            raise ToolError("Нечего менять: передайте cells, append_rows, delete_rows, fills (заливку) и/или create_sheet")
        if len(operation.get("cells") or []) > MAX_TABLE_CELLS or len(operation.get("append_rows") or []) > MAX_TABLE_APPEND_ROWS:
            raise ToolError(f"В одной операции — не больше {MAX_TABLE_CELLS} ячеек и {MAX_TABLE_APPEND_ROWS} строк (разделите на несколько операций)")
        try:
            xlsxstyle.fill_count(entries)
        except xlsxstyle.FillError as exc:
            raise ToolError(str(exc)) from None
    ids = agent_stream.sheet_ids(item.get("content") or "", list(book.sheetnames))
    batches: list[tuple[str, list[tuple[int, int, Any]]]] = []
    results = []
    appended_at: dict[str, int] = {}
    for operation in operations:
        sheet = book[operation["sheet"]] if operation.get("sheet") else book.worksheets[0]
        writes: dict[tuple[int, int], dict[str, Any] | None] = {}
        refs = []
        styled = 0
        for cell in operation.get("cells") or []:
            ref = str((cell or {}).get("ref") or "").upper()
            if not _CELL.fullmatch(ref):
                raise ToolError(f"Неверный адрес ячейки «{ref}»: нужен вид B2 латиницей")
            has_bg, _bg = _cell_bg(cell)
            if has_bg:
                styled += 1
            r, c = agent_stream.parse_ref(ref)
            payload = _stream_cell(cell, agent_stream)
            if payload is not None:
                writes[(r, c)] = _merge_stream_payload(writes.get((r, c)), payload)
            refs.append(ref)
        rows = operation.get("append_rows") or []
        if rows:
            start = appended_at.get(sheet.title, _last_data_row(sheet))
            for i, row in enumerate(rows):
                for c, (obj, value) in enumerate(_row_cells(row)):
                    payload = _stream_cell(obj, agent_stream) if obj is not None else agent_stream.cell_payload(value)
                    if payload is not None:
                        writes[(start + i, c)] = _merge_stream_payload(writes.get((start + i, c)), payload)
            appended_at[sheet.title] = start + len(rows)
        entries = _fill_entries(operation)
        for ref, bg in entries:
            try:
                c1, r1, c2, r2 = xlsxstyle.range_bounds(ref)
            except xlsxstyle.FillError as exc:
                raise ToolError(str(exc)) from None
            style = _stream_style(bg)
            for rr in range(r1 - 1, r2):
                for cc in range(c1 - 1, c2):
                    writes[(rr, cc)] = _merge_stream_payload(writes.get((rr, cc)), style)
            styled += (c2 - c1 + 1) * (r2 - r1 + 1)
        batches.append((ids[sheet.title], [(r, c, writes[(r, c)]) for r, c in sorted(writes)]))
        results.append({"sheet": sheet.title, "cells": len(operation.get("cells") or []), "cellRefs": refs,
                        "appendedRows": len(rows), "deletedRows": 0, "filledCells": styled})
    # Версия «До правки агента» — как при записи файла (_write): серия правок одного агента — одна версия.
    via = _via(access)
    row = store.get_row(item["id"])
    if row and (row.get("updated_via") or "") != via:
        store.snapshot(row, access.me.user_id, force=True, label=f"До правки агента «{access.ctx.key_name}»", keep_object=True)
    last = agent_stream.stream(str(item["id"]), access.me.user_id, _agent_label(access), batches)
    if last is None:
        return None
    saved = agent_stream.wait_saved(str(item["id"]), last[0], last[1])
    return {"id": item["id"], "updatedAt": _stamp_of(saved) or item["updatedAt"], "live": True,
            "note": "Правка прошла у открывших таблицу на глазах (совместная правка); файл сохранит открытый редактор.",
            **results[0], "operations": results}


def _stamp_of(row: dict[str, Any] | None) -> str | None:
    value = (row or {}).get("updated_at")
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value else None)


def _threads(comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Плоский список комментариев — ветками: у каждой привязка, автор, решено ли и ответы."""
    replies: dict[str, list[dict[str, Any]]] = {}
    for c in comments:
        if c["parentId"]:
            replies.setdefault(c["parentId"], []).append({"id": c["id"], "author": c["authorName"], "text": c["body"], "createdAt": c["createdAt"]})
    return [{"id": c["id"], "anchor": c["anchor"], "author": c["authorName"], "text": c["body"], "resolved": c["resolved"],
             "createdAt": c["createdAt"], "replies": replies.get(c["id"], [])} for c in comments if not c["parentId"]]


def list_comments(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item = access.load(args.get("id"), content=False)
    threads = _threads(ws_comments.list_comments(item["id"]))
    if not args.get("include_resolved"):
        threads = [t for t in threads if not t["resolved"]]
    return {"id": item["id"], "threads": threads}


def _comment_call(fn: Callable[[], Any]) -> Any:
    try:
        return fn()
    except store.WorkspaceError as exc:
        raise ToolError(exc.message) from None


def add_comment(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("edit", "оставлять комментарии")
    item = access.load(args.get("id"), content=False)
    anchor: dict[str, Any] | None = None
    if item["kind"] == "table" and args.get("cell"):
        anchor = {"kind": "cell", "sheet": str(args.get("sheet") or ""), "cell": str(args["cell"])}
    elif args.get("quote"):
        anchor = {"kind": "text", "quote": str(args["quote"])}
    comment = _comment_call(lambda: ws_comments.add_comment(item["id"], access.me.user_id, str(args.get("text") or ""), anchor, args.get("thread_id")))
    ws_comments.announce(item["id"], "added", comment, by=f"агент «{access.ctx.key_name}»", by_id=access.me.user_id)
    return {"id": comment["id"], "threadId": comment["parentId"] or comment["id"]}


def resolve_comment(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("edit", "закрывать комментарии")
    item = access.load(args.get("id"), content=False)
    resolved = args.get("resolved", True) is not False
    comment = _comment_call(lambda: ws_comments.change_comment(item["id"], str(args.get("thread_id") or ""), access.me.user_id, resolved=resolved))
    ws_comments.announce(item["id"], "changed", comment, by=f"агент «{access.ctx.key_name}»", by_id=access.me.user_id)
    return {"threadId": comment["id"], "resolved": comment["resolved"]}


def resolve_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    """Открыть внутреннюю или публичную ссылку, не расширяя доступ ключа по публичному токену."""
    raw = str(args.get("url") or "").strip()
    parsed = urlparse(raw if "://" in raw else f"https://shar.local{raw if raw.startswith('/') else '/' + raw}")
    item_id = ""
    if parsed.path == "/office":
        query = parse_qs(parsed.query)
        item_id = str((query.get("id") or [""])[0])
    else:
        match = re.fullmatch(r"/[dtnp]/([A-Za-z0-9_-]{16,128})", parsed.path)
        if match:
            link = db.conn.fetch_one("SELECT item_id FROM workspace_item_links WHERE token = %s", (match.group(1),))
            item_id = str(link["item_id"]) if link else ""
    if not item_id:
        raise ToolError("Это не ссылка на материал Шара: нужны /office?kind=…&id=…, /d/… или /t/…", "not_found")
    return _brief(access.load(item_id, content=False), access)


def item_versions(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item = access.load(args.get("id"), content=False)
    return {"id": item["id"], **_call(ws.list_versions, item["id"], access.me)}


def changes_list(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    """Изменения видимых материалов и комментариев после заданного времени."""
    from datetime import timezone

    since = str(args.get("since") or "")
    try:
        start = datetime.fromisoformat(since.replace("Z", "+00:00"))
        if start.tzinfo is None:
            raise ValueError
    except ValueError:
        raise ToolError("since — время с часовым поясом, например 2026-11-02T12:00:00+03:00") from None
    limit = max(1, min(int(args.get("limit") or 50), 100))
    cursor = str(args.get("cursor") or "")
    after = (start, "", "")
    if cursor:
        try:
            stamp, kind, row_id = cursor.rsplit("|", 2)
            after = (datetime.fromisoformat(stamp), kind, row_id)
            if after[0].tzinfo is None or kind not in ("item", "comment", "notification") or after[0] < start or not row_id or len(row_id) > 128:
                raise ValueError
        except ValueError:
            raise ToolError("Неверный cursor: возьмите nextCursor из предыдущего ответа") from None
    until = datetime.now(timezone.utc)
    comments_sql = (
        " UNION ALL SELECT c.updated_at AS at, 'comment' AS kind, c.id::text AS event_id, c.item_id, "
        "left(c.body, 300) AS body, ''::text AS notice_type, ''::text AS task_id, ''::text AS calendar_id "
        "FROM workspace_item_comments c WHERE c.updated_at > %s AND c.updated_at <= %s"
        if store.table_ready("workspace_item_comments") else ""
    )
    notices_sql = (
        " UNION ALL SELECT n.created_at AS at, 'notification' AS kind, n.id AS event_id, NULL::bigint AS item_id, "
        "left(n.message, 300) AS body, n.type AS notice_type, COALESCE(n.todo_id, '') AS task_id, "
        "COALESCE(n.event_id, '') AS calendar_id FROM user_notifications n "
        "WHERE n.to_user_id = %s AND n.created_at > %s AND n.created_at <= %s"
        if store.table_ready("user_notifications") else ""
    )
    events: list[dict[str, Any]] = []
    scanned = 0
    # Сканируем и невидимые записи, но наружу отдаём только прошедшие Access.load.
    while len(events) < limit and scanned < 1000:
        sql = ("SELECT * FROM (SELECT i.updated_at AS at, 'item' AS kind, i.id::text AS event_id, i.id AS item_id, "
               "'' AS body, ''::text AS notice_type, ''::text AS task_id, ''::text AS calendar_id "
               "FROM workspace_items i WHERE i.updated_at > %s AND i.updated_at <= %s "
               + comments_sql + notices_sql + ") feed WHERE (at, kind, event_id) > (%s, %s, %s) "
               "ORDER BY at, kind, event_id LIMIT 100")
        params = (start, until, *((start, until) if comments_sql else ()),
                  *((access.me.user_id, start, until) if notices_sql else ()), *after)
        rows = db.conn.fetch_all(sql, params) or []
        if not rows:
            break
        for row in rows:
            scanned += 1
            after = (row["at"], row["kind"], str(row["event_id"]))
            if row["kind"] == "notification":
                events.append({"type": "notification", "at": row["at"].isoformat(), "id": row["event_id"],
                               "notificationType": row["notice_type"], "message": row["body"],
                               "taskId": row["task_id"] or None, "calendarEventId": row["calendar_id"] or None})
                if len(events) >= limit:
                    break
                continue
            try:
                item = access.load(str(row["item_id"]), content=False)
            except ToolError:
                continue
            event = {"type": "comment" if row["kind"] == "comment" else "item_changed",
                     "at": row["at"].isoformat(), "item": _brief(item, access)}
            if row["kind"] == "comment":
                event["commentId"] = str(row["event_id"])
                event["commentPreview"] = row["body"]
            else:
                event["hint"] = "Для подробностей: item_versions и diff_item"
            events.append(event)
            if len(events) >= limit:
                break
        if len(rows) < 100:
            break
    next_cursor = f"{after[0].isoformat()}|{after[1]}|{after[2]}" if scanned else None
    return {"events": events, "nextCursor": next_cursor, "hasMore": len(events) >= limit or scanned >= 1000,
            "serverTime": until.isoformat(), "note": "Лента включает материалы, комментарии и входящие уведомления человека; прочитанность не меняется."}


def _version_content(access: Access, item_id: str, version_id: Any) -> dict[str, Any]:
    return _call(ws.get_version, item_id, str(version_id or ""), access.me)["version"]


def diff_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    item = access.load(args.get("id"))
    version_id = args.get("version_id")
    if not version_id:
        versions = _call(ws.list_versions, item["id"], access.me)["versions"]
        if not versions:
            return {"id": item["id"], "updatedAt": item["updatedAt"], "changed": False, "diff": "", "message": "Сохранённых версий ещё нет"}
        version_id = versions[0]["id"]
    version = _version_content(access, item["id"], version_id)
    before = _text({"kind": item["kind"]}, version.get("content") or "")
    after = _text(item)
    diff = "\n".join(difflib.unified_diff(before.splitlines(), after.splitlines(), fromfile=f"Версия {version_id}", tofile="Сейчас", lineterm=""))
    return {"id": item["id"], "versionId": str(version_id), "versionCreatedAt": version["createdAt"],
            "updatedAt": item["updatedAt"], "changed": before != after, "diff": diff[:MAX_CHARS], "diffTruncated": len(diff) > MAX_CHARS}


def restore_item_version(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("edit", "восстанавливать версии")
    item = access.load(args.get("id"))
    version = _version_content(access, item["id"], args.get("version_id"))
    if args.get("dry_run"):
        return {**_preview(item, version.get("content") or ""), "versionId": version["id"]}
    if args.get("confirm") is not True:
        raise ToolError("Восстановление заменит текущее содержимое (оно сохранится версией «Перед восстановлением»). Сначала dry_run=true, затем confirm=true")
    token = store.EDIT_VIA.set(_via(access))
    try:
        saved = _call(ws.restore_version, item["id"], version["id"], access.me)["item"]
    finally:
        store.EDIT_VIA.reset(token)
    _notify_self(access, item["id"], item["kind"], content=True)
    return {"id": item["id"], "versionId": version["id"], "updatedAt": saved["updatedAt"], "restored": True}


def capabilities(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    now = datetime.now().astimezone()
    opened_tools = [t for t in TOOLS if _open(access.ctx, t)]
    open_names = {t["name"] for t in opened_tools}
    out: dict[str, Any] = {
        "scope": access.ctx.scope, "serverTime": now.isoformat(timespec="seconds"), "timeZone": now.tzname() or "local",
        "serverVersion": SERVER_VERSION, "checkedAt": now.isoformat(timespec="seconds"),
        "tools": [{"name": t["name"], "level": t["level"], "available": True, **({"app": t["app"]} if t.get("app") else {})}
                  for t in opened_tools],
        "features": [{**f, "available": True} for f in FEATURES if any(name in open_names for name in f["tools"])],
        "note": "Матрица построена этим вызовом: available=true — инструмент сейчас доступен ключу. "
                "checkedAt — дата проверки, serverVersion — версия MCP, features — что уже умеет «Офис» и чем это проверить: "
                "не жалуйтесь на закрытое, сначала сверьтесь.",
    }
    if args.get("id"):
        item = access.load(args["id"], content=False)
        out["item"] = {**_brief(item, access), "canRead": True}
    opened = []
    for item_id, editing in store.presence.open_items(access.me.user_id):
        try:
            opened.append({**_brief(access.load(item_id, content=False), access), "editing": editing})
        except ToolError:
            continue  # открыто у человека, но этому ключу недоступно — не показываем
    out["openNow"] = opened  # все материалы, открытые у человека сейчас (свежие первыми), а не только первый
    return out


_RU_ENDINGS = sorted(
    "ями ами иях ией ого его ому ему ыми ими ать ять ить еть ует уют ают ов ев ей ий ый ой ая яя ое ее ые ие ам ям ах ях ом ем "
    "ою ею ую юю ия ть ся а я ы и е у ю о ь й".split(), key=len, reverse=True)


def _stem(word: str) -> str:
    """Грубая основа русского слова без словаря: «таблица/таблицы/таблицу» → «таблиц». Чужие слова не трогает."""
    word = word.replace("ё", "е")
    if not re.fullmatch(r"[а-я]+", word):
        return word
    for ending in _RU_ENDINGS:
        if word.endswith(ending) and len(word) - len(ending) >= 3:
            return word[:-len(ending)]
    return word


def _same_stem(a: str, b: str) -> bool:
    short, long = sorted((a, b), key=len)
    return len(short) >= 4 and long.startswith(short) or a == b


def tool_search(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    query, level = str(args.get("query") or "").strip().casefold(), str(args.get("level") or "")
    words = query.split()
    aliases = {"permissions": "permission capabilities", "approval": "request_permission", "cells": "table range",
               "versions": "item_versions diff_item", "image": "image_attach"}
    stems = [_stem(word) for word in words]
    found = []
    for tool in TOOLS:
        if not _open(access.ctx, tool) or level and tool["level"] != level:
            continue
        haystack = f"{tool['name']} {tool['description']} {tool.get('app', '')}".casefold()
        hay_stems = {_stem(w) for w in re.findall(r"[\w]+", haystack)}
        score = sum(2 if word in tool["name"].casefold() else 1 for word in words if word in haystack)
        # словоформы: «таблицы» из запроса находит «таблицу» в описании, если слово целиком не совпало
        score += sum(1 for word, stem in zip(words, stems) if word not in haystack and any(_same_stem(stem, h) for h in hay_stems))
        score += sum(1 for word in words if any(alias in haystack for alias in aliases.get(word, "").split()))
        if words and not score:
            continue
        entry = {"name": tool["name"], "description": tool["description"], "level": tool["level"]}
        if tool.get("app"):
            entry["app"] = tool["app"]
        if args.get("include_schema"):
            entry["inputSchema"] = tool["inputSchema"]
        found.append((score, entry))
    found.sort(key=lambda pair: -pair[0])
    limit = 15 if words else 50
    return {"tools": [entry for _, entry in found[:limit]], "total": len(found), "truncated": len(found) > limit}


MAX_BATCH = 20


def batch(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    """Несколько вызовов инструментов за один раз — правки в разных материалах без лишних кругов. Каждый вызов проходит те же проверки
    прав и разрешений, что и отдельный; атомарности между материалами нет (внутри одного материала она есть у самих инструментов)."""
    calls = args.get("calls")
    if not isinstance(calls, list) or not calls or len(calls) > MAX_BATCH:
        raise ToolError(f"calls — от 1 до {MAX_BATCH} вызовов {{tool, arguments}}")
    stop = args.get("stop_on_error", True)
    dry = bool(args.get("dry_run"))
    results: list[dict[str, Any]] = []
    for n, call in enumerate(calls, 1):
        name = str((call or {}).get("tool") or "")
        tool = BY_NAME.get(name)
        if not tool or name == "batch":
            results.append({"n": n, "tool": name, "ok": False, "error": {"message": f"Инструмент «{name}» не найден или вложен в пакет", "code": "not_found"}})
        else:
            inner = dict((call or {}).get("arguments") or {})
            if dry and "dry_run" in (tool.get("inputSchema") or {}).get("properties", {}):
                inner["dry_run"] = True
            try:
                results.append({"n": n, "tool": name, "ok": True, "result": run(access.ctx, tool, inner)})
                continue
            except ToolError as exc:
                results.append({"n": n, "tool": name, "ok": False, "error": {"message": str(exc), "code": getattr(exc, "code", "")}})
        if stop:
            break
    return {"results": results, "done": sum(1 for r in results if r["ok"]), "stopped": len(results) < len(calls)}


def rename_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("edit", "править материалы")
    item = access.load(args.get("id"), content=False)
    title = str(args.get("title") or "").strip()
    if not title:
        raise ToolError("Нужно название")
    saved = _write(access, item, title=title)
    return {"id": item["id"], "title": title[:200], "updatedAt": saved["updatedAt"]}


def delete_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    """Удалить материал насовсем. Только владельцу, только с confirm=true: восстановить нельзя."""
    access.need("create", "удалять материалы")
    if args.get("confirm") is not True:
        raise ToolError("Материал уйдёт в корзину «Офиса» (вернуть его сможет человек), через 30 дней сотрётся: передайте confirm: true, когда уверены")
    item = access.load(args.get("id"), content=False)
    if str(item.get("ownerId")) != access.me.user_id:
        raise ToolError("Удалить можно только свой материал")
    _call(ws.delete_item, item["id"], access.me)
    return {"id": item["id"], "kind": item["kind"], "title": item["title"], "deleted": True}


def move_item(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("create", "раскладывать материалы по папкам")
    item = access.load(args.get("id"), content=False)
    folder = access.target_folder(args.get("folder_id"))
    _call(ws_folders.place_item, item["id"], ws_folders.PlaceBody(folderId=folder), access.me)
    return {"id": item["id"], "folderId": folder}


def create_folder(access: Access, args: dict[str, Any]) -> dict[str, Any]:
    access.need("create", "создавать папки")
    parent = access.target_folder(args.get("parent_id"))
    body = ws_folders.FolderBody(title=str(args.get("title") or "").strip() or "Новая папка", parentId=parent)
    folder = _call(ws_folders.create_folder, body, access.me)["folder"]
    return {"id": folder["id"], "title": folder["title"], "parentId": folder.get("parentId")}


_ID = {"type": "string", "description": "id материала (из list_items)"}
_FOLDER = {"type": "string", "description": "id папки (из list_folders). Если ключу открыты только выбранные папки — обязателен"}
_PAGE = {"section": {"type": "string", "description": "прочитать только раздел: id или путь из outline, либо название (заметка и документ)"},
         "offset": {"type": "integer", "minimum": 0, "description": "с какого символа (для длинных материалов, см. nextOffset)"},
         "max_chars": {"type": "integer", "minimum": 1000, "maximum": MAX_CHARS}}
_DRY_RUN = {"dry_run": {"type": "boolean", "default": False, "description": "true — только diff и базовая версия, ничего не записывать"}}
_TABLE_READ = {
    "sheet": {"type": "string", "description": "один лист книги"},
    "range": {"type": "string", "description": "диапазон латиницей, например A1:B20; продолжение — в nextRange"},
    "offset": {"type": "integer", "minimum": 0, "description": "для таблицы — сколько строк пропустить; укажите sheet"},
    "max_rows": {"type": "integer", "minimum": 1, "maximum": MAX_TABLE_ROWS, "default": MAX_TABLE_ROWS},
    "max_cols": {"type": "integer", "minimum": 1, "maximum": MAX_TABLE_COLS, "default": MAX_TABLE_COLS},
    "max_chars": {"type": "integer", "minimum": 1000, "maximum": MAX_CHARS,
                  "description": f"бюджет знаков JSON на страницу таблицы (по умолчанию {DEFAULT_TABLE_CHARS}); строки режутся по строкам, без обрыва"},
}
_READ_ITEM_DESC = (
    "Содержимое материала. mode=outline — только структура (заголовки и длины разделов) без текста: для длинного материала сначала он, потом section. "
    "Для заметки tab читает одну вкладку; для таблицы — sheet, range, offset, max_rows, max_cols, max_chars; mode=outline у таблицы — листы и размеры. "
    f"Страница текста — до {DEFAULT_CHARS} знаков (max_chars до {MAX_CHARS}); нужный раздел читайте по section или offset, дальше — по nextOffset. "
    "Для edit_document используйте format=text. С with_history=true у outline — автор и дата последней правки раздела (в пределах history_versions версий). "
    "У разделов есть стабильный id (путь заголовков и номер): section принимает id, путь или название, одноимённые без уточнения — ошибка. "
    f"Таблица: страница до {MAX_TABLE_ROWS} строк, {MAX_TABLE_COLS} колонок и {DEFAULT_TABLE_CHARS} знаков JSON. Если hasMore=true — это не конец: "
    "листайте по nextOffset/nextRange (строки), а после них по nextColumnRange (следующие колонки), пока hasMore не станет false. "
    "Строка в rows — значения ячеек подряд, формулы возвращаются строкой с =; первая строка листа — строка 1, как в Excel. "
    "Настоящая заливка ячеек (цвет фона) возвращается в fills — списком {range, bg}; пустые ячейки с заливкой тоже видны."
)
_BG_DESC = ("настоящая заливка ячейки (цвет фона): #RRGGBB (например #FFF2CC), #RGB, простое имя (yellow, green, красный) "
            "или none — снять заливку. Это не текст и не эмодзи, а заливка Excel")
_CELLS = {"type": "array", "items": {"type": "object", "properties": {
    "ref": {"type": "string", "description": "адрес латиницей, например B2"},
    "value": {"description": "новое значение; не указывайте вовсе, чтобы только покрасить ячейку и не менять текст"},
    "link": {"type": "string", "description": "адрес ссылки ячейки"},
    "bg": {"type": "string", "description": _BG_DESC}}, "required": ["ref"]}}
_FILLS = {"type": "array", "items": {"type": "object", "properties": {
    "range": {"type": "string", "description": "диапазон латиницей: A1:D1, столбец A1:A100 или одна ячейка B2"},
    "bg": {"type": "string", "description": _BG_DESC}}, "required": ["range", "bg"]}}
_TABLE_OPERATION = {"type": "object", "properties": {
    "sheet": {"type": "string"}, "cells": _CELLS,
    "append_rows": {"type": "array", "items": {"type": "array", "items": {}}},
    "fills": _FILLS,
    "range": {"type": "string", "description": "диапазон для заливки вместе с bg (например A1:D1 и bg #FFF2CC)"},
    "bg": {"type": "string", "description": _BG_DESC},
    "delete_rows": {"type": "array", "items": {"type": "integer", "minimum": 1}},
    "create_sheet": {"type": "boolean"}}}

TOOLS: list[dict[str, Any]] = [
    {"name": "list_items", "handler": list_items, "level": "read",
     "description": "Материалы «Офиса», открытые этому ключу: заметки, документы, таблицы, презентации. Поиск по названию и тексту (слова в любых формах), scope сужает до названия или до текста. "
                    "В matchedIn — где нашлось; у найденных заметок и документов в matches — фрагмент, раздел и offset; читайте нужное место по read_item (section или offset), не весь материал.",
     "inputSchema": {"type": "object", "properties": {
         "kind": {"type": "string", "enum": list(store.KINDS)},
         "query": {"type": "string", "description": "слова из названия или текста"},
         "scope": {"type": "string", "enum": ["all", "title", "text"], "default": "all",
                   "description": "all — название и текст; title — только название; text — только текст"},
         "folder_id": {"type": "string", "description": "только материалы этой папки"},
         "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 25}, "offset": {"type": "integer", "minimum": 0}}}},
    {"name": "list_folders", "handler": list_folders, "level": "read",
     "description": "Папки, открытые этому ключу, с путём и числом материалов каждого вида.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "read_item", "handler": read_item, "level": "read",
     "description": _READ_ITEM_DESC,
     "inputSchema": {"type": "object", "properties": {"id": _ID, "format": {"type": "string", "enum": ["markdown", "text"]},
                                                     "mode": {"type": "string", "enum": ["content", "outline"], "default": "content",
                                                              "description": "content — текст страницей; outline — только заголовки без текста"},
                                                     "with_history": {"type": "boolean", "default": False,
                                                                      "description": "у mode=outline: подписать разделы автором и датой последней правки"},
                                                     "history_versions": {"type": "integer", "minimum": 1, "maximum": 20, "default": 5},
                                                     "tab": {"type": "string", "description": "название вкладки заметки"},
                                                     **_PAGE, **_TABLE_READ}, "required": ["id"]}},
    {"name": "resolve_item", "handler": resolve_item, "level": "read",
     "description": "Найти материал по внутренней ссылке /office?kind=…&id=… или публичной /d/…, /t/…. Права ключа не расширяются.",
     "inputSchema": {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"]}},
    {"name": "item_versions", "handler": item_versions, "level": "read",
     "description": "Версии материала: история сохранений, id, время, автор, метка; можно ли восстановить.",
     "inputSchema": {"type": "object", "properties": {"id": _ID}, "required": ["id"]}},
    {"name": "changes_list", "handler": changes_list, "level": "read",
     "description": "Входящая лента после since: доступные материалы, комментарии, уведомления задач и календаря. Верните nextCursor при следующем вызове; детали материала — diff_item.",
     "inputSchema": {"type": "object", "properties": {"since": {"type": "string", "description": "ISO-время с часовым поясом"},
                                                     "cursor": {"type": "string"}, "limit": {"type": "integer", "minimum": 1, "maximum": 100}},
                     "required": ["since"]}},
    {"name": "diff_item", "handler": diff_item, "level": "read",
     "description": "Unified diff текущего содержимого с версией version_id или с последней сохранённой версией.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "version_id": {"type": "string"}}, "required": ["id"]}},
    {"name": "capabilities", "handler": capabilities, "level": "read",
     "description": "Актуальные права ключа, серверное время и компактный список доступных инструментов; с id — права на материал.",
     "inputSchema": {"type": "object", "properties": {"id": _ID}}},
    {"name": "tool_search", "handler": tool_search, "level": "read",
     "description": "Компактный поиск доступных инструментов по назначению и уровню. Схемы параметров — только с include_schema=true.",
     "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}, "level": {"type": "string", "enum": list(LEVELS)},
                                                     "include_schema": {"type": "boolean", "default": False}}}},
    {"name": "edit_note", "handler": edit_note, "level": "edit",
     "description": "Точечная правка заметки: old_text/new_text или replacements — до 50 замен атомарно. tab ограничивает поиск одной вкладкой и сохраняет служебную разметку. Текст берите из read_item.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "old_text": {"type": "string"}, "new_text": {"type": "string"},
                                                     "tab": {"type": "string", "description": "название вкладки из read_item"},
                                                     "replacements": {"type": "array", "maxItems": 50, "items": {"type": "object", "properties": {"old_text": {"type": "string"}, "new_text": {"type": "string"}, "replace_all": {"type": "boolean"}}, "required": ["old_text", "new_text"]}},
                                                     "replace_all": {"type": "boolean", "default": False}, **_DRY_RUN}, "required": ["id"]}},
    {"name": "update_note", "handler": update_note, "level": "edit",
     "description": "Переписать заметку целиком (mode=replace; строки вкладок `<!-- shar-tab: … -->` сохраняйте) или дописать в конец (mode=append).",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "markdown": {"type": "string"}, "mode": {"type": "string", "enum": ["replace", "append"], "default": "replace"},
                                                     "title": {"type": "string", "description": "новое название (необязательно)"}, **_DRY_RUN}, "required": ["id", "markdown"]}},
    {"name": "edit_document", "handler": edit_document, "level": "edit",
     "description": "Точечная правка документа с сохранением оформления: old_text/new_text или replacements — до 50 замен строк атомарно. "
                    "Текст — точный, без разметки Markdown (read_item с format=text); каждая замена внутри одного абзаца.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "old_text": {"type": "string"}, "new_text": {"type": "string"},
                                                     "replacements": {"type": "array", "maxItems": 50, "items": {"type": "object", "properties": {"old_text": {"type": "string"}, "new_text": {"type": "string"}, "replace_all": {"type": "boolean"}}, "required": ["old_text", "new_text"]}},
                                                     "replace_all": {"type": "boolean", "default": False}, **_DRY_RUN}, "required": ["id"]}},
    {"name": "document_focus", "handler": document_focus, "level": "edit",
     "description": "Занять зону документа, прежде чем долго править её: у людей, открывших документ, этот текст подсвечивается с вашей подписью "
                    "и внутри него они не печатают — так вы и человек работаете в одном документе без конфликтов. quote — дословный кусок текста "
                    "(read_item format=text), note — коротко, что делаете. Зона живёт seconds (90 по умолчанию), продлевается повторным вызовом "
                    "с zone_id; закончили — document_release.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "quote": {"type": "string"}, "note": {"type": "string"},
                                                     "seconds": {"type": "integer", "minimum": 5, "maximum": 600}, "zone_id": {"type": "string"}},
                     "required": ["id", "quote"]}},
    {"name": "document_release", "handler": document_release, "level": "edit",
     "description": "Отпустить зону документа (zone_id) или все свои зоны в нём — люди снова могут править это место.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "zone_id": {"type": "string"}}, "required": ["id"]}},
    {"name": "update_document", "handler": update_document, "level": "edit",
     "description": "Структурная правка документа. По заголовку, без точного текста: replace_section (заменить содержимое раздела, заголовок остаётся), "
                    "delete_section, append_to_section (в конец раздела), insert_after_heading, insert_before_heading — раздел назван в heading (заголовки — в outline у read_item). "
                    "Иначе: append (в конец), insert (после абзаца с after_text), replace (пересобрать документ, оформление пропадёт). "
                    "Раздел с таблицей или картинкой целиком не заменяется — правьте текст точечно (edit_document) или вставляйте под заголовком.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "markdown": {"type": "string", "description": "новый текст; для delete_section не нужен"},
                                                     "mode": {"type": "string", "enum": ["append", "insert", "replace", *SECTION_MODES], "default": "append"},
                                                     "heading": {"type": "string", "description": "заголовок раздела для режимов по заголовку (целиком или его часть, если однозначно)"},
                                                     "after_text": {"type": "string", "description": "для insert — уникальный фрагмент одного абзаца из format=text"},
                                                     **_DRY_RUN}, "required": ["id"]}},
    {"name": "update_table", "handler": update_table, "level": "edit",
     "description": "Изменить ячейки, строки, оформление и листы. operations — несколько листов и пачек атомарно одной записью "
                    f"(до {MAX_TABLE_OPERATIONS} операций; в операции — до {MAX_TABLE_CELLS} ячеек и {MAX_TABLE_APPEND_ROWS} строк, так что большие таблицы "
                    "заполняются крупными пачками). value заменяет прежнюю ссылку; формулы передаются строками с =. "
                    "Настоящая заливка (цвет фона): у ячейки bg (value можно не указывать — тогда меняется только заливка), у диапазона — fills:[{range, bg}] или range+bg в операции; цвет #RRGGBB или имя, none снимает заливку. "
                    "В append_rows можно обычные значения или объекты {value, link, bg}. Если таблица открыта у людей, ячейки, новые строки и заливка появляются у них на глазах (совместная правка, ответ live: true), их правки не сбрасываются; удаление строк и новый лист перезаписывают файл.",
     "inputSchema": {"type": "object", "properties": {
         "id": _ID, "sheet": {"type": "string"}, "cells": _CELLS,
         "append_rows": {"type": "array", "items": {"type": "array", "items": {}}},
         "fills": _FILLS,
         "range": {"type": "string", "description": "диапазон для заливки вместе с bg (например A1:D1 и bg #FFF2CC)"},
         "bg": {"type": "string", "description": _BG_DESC},
         "delete_rows": {"type": "array", "items": {"type": "integer", "minimum": 1}},
         "create_sheet": {"type": "boolean"},
         "operations": {"type": "array", "maxItems": MAX_TABLE_OPERATIONS, "items": _TABLE_OPERATION}, **_DRY_RUN}, "required": ["id"]}},
    {"name": "restore_item_version", "handler": restore_item_version, "level": "edit",
     "description": "Вернуть сохранённую версию. Сначала dry_run=true для diff; для записи обязателен confirm=true. Текущее состояние тоже сохраняется.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "version_id": {"type": "string"}, "confirm": {"type": "boolean"}, **_DRY_RUN},
                     "required": ["id", "version_id"]}},
    {"name": "list_comments", "handler": list_comments, "level": "read",
     "description": "Комментарии документа или таблицы ветками: к чему привязаны (anchor: text — цитата, cell — лист и ячейка), автор, ответы, решено ли. "
                    "По умолчанию только открытые ветки; include_resolved=true — и закрытые.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "include_resolved": {"type": "boolean"}}, "required": ["id"]}},
    {"name": "add_comment", "handler": add_comment, "level": "edit",
     "description": "Оставить комментарий. Новая ветка: у документа — quote (точная цитата из текста), у таблицы — cell (например B3) и sheet (название листа). "
                    "Ответ в существующую ветку — thread_id (id из list_comments). Содержимое материала не меняется.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "text": {"type": "string"}, "quote": {"type": "string"}, "cell": {"type": "string"},
                                                       "sheet": {"type": "string"}, "thread_id": {"type": "string"}}, "required": ["id", "text"]}},
    {"name": "resolve_comment", "handler": resolve_comment, "level": "edit",
     "description": "Закрыть ветку комментариев («решено») или открыть снова (resolved=false).",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "thread_id": {"type": "string"}, "resolved": {"type": "boolean"}}, "required": ["id", "thread_id"]}},
    {"name": "batch", "handler": batch, "level": "read",
     "description": "Несколько вызовов инструментов одним запросом (до 20): правки в разных материалах, чтение нескольких разделов. calls: [{tool, arguments}]. "
                    "Права и разрешения проверяются у каждого вызова отдельно; по умолчанию остановка на первой ошибке (stop_on_error). "
                    "dry_run: true — предпросмотр у всех правок сразу.",
     "inputSchema": {"type": "object", "properties": {"calls": {"type": "array", "minItems": 1, "maxItems": 20, "items": {"type": "object", "properties": {
         "tool": {"type": "string"}, "arguments": {"type": "object"}}, "required": ["tool"]}},
         "stop_on_error": {"type": "boolean", "default": True}, **_DRY_RUN}, "required": ["calls"]}},
    {"name": "rename_item", "handler": rename_item, "level": "edit", "description": "Переименовать материал.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "title": {"type": "string"}}, "required": ["id", "title"]}},
    {"name": "create_note", "handler": create_note, "level": "create",
     "description": "Создать заметку из Markdown. Вкладки — строкой `<!-- shar-tab: Название -->` перед текстом вкладки.",
     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "markdown": {"type": "string"}, "folder_id": _FOLDER},
                     "required": ["title", "markdown"]}},
    {"name": "create_document", "handler": create_document, "level": "create",
     "description": "Создать документ (листы A4) из Markdown: заголовки #–###, **жирный**, *курсив*, `код`, ссылки, списки.",
     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "markdown": {"type": "string"}, "folder_id": _FOLDER},
                     "required": ["title", "markdown"]}},
    {"name": "create_table", "handler": create_table, "level": "create",
     "description": f"Создать таблицу: rows — строки ячеек одного листа или sheets — несколько листов {{name, rows, fills}}. Первая строка обычно — заголовки. "
                    "Ячейка строки — обычное значение или объект {value, link, bg}; заливка листа — fills:[{range, bg}] (цвет #RRGGBB или имя; none — без заливки). "
                    f"За раз — до {MAX_CREATE_ROWS} строк и {MAX_CREATE_COLS} колонок на лист; больше — частями через update_table append_rows.",
     "inputSchema": {"type": "object", "properties": {
         "title": {"type": "string"}, "folder_id": _FOLDER,
         "rows": {"type": "array", "items": {"type": "array", "items": {}}},
         "fills": _FILLS,
         "sheets": {"type": "array", "items": {"type": "object", "properties": {"name": {"type": "string"}, "rows": {"type": "array", "items": {"type": "array", "items": {}}}, "fills": _FILLS}}}},
         "required": ["title"]}},
    {"name": "delete_item", "handler": delete_item, "level": "create",
     "description": "Удалить СВОЙ материал: он уходит в корзину «Офиса» на 30 дней (вернуть может человек), потом стирается вместе с версиями. Нужен confirm: true. Чужие материалы удалять нельзя.",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "confirm": {"type": "boolean", "description": "true — подтверждаю удаление"}}, "required": ["id", "confirm"]}},
    {"name": "move_item", "handler": move_item, "level": "create",
     "description": "Положить материал в папку или вынуть из папок (folder_id не указан — если ключу открыт весь «Офис»).",
     "inputSchema": {"type": "object", "properties": {"id": _ID, "folder_id": _FOLDER}, "required": ["id"]}},
    {"name": "create_folder", "handler": create_folder, "level": "create",
     "description": "Создать свою папку (parent_id — внутри другой папки; если ключу открыты только выбранные папки — обязателен).",
     "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "parent_id": {"type": "string"}}, "required": ["title"]}},
]

from app.modules.mcp import apps as _apps  # noqa: E402 — им нужен ToolError выше
from app.modules.mcp import files as _files  # noqa: E402
from app.modules.mcp import sharing as _sharing  # noqa: E402

from app.modules.computer import router as _computer  # noqa: E402

TOOLS += _apps.TOOLS + _files.TOOLS + _sharing.TOOLS + _computer.TOOLS
BY_NAME = {t["name"]: t for t in TOOLS}
# Служебные инструменты, полезные любому ключу; остальные без app — инструменты «Офиса».
GENERIC_TOOLS = {"capabilities", "tool_search", "batch"}
OFFICE_TOOLS = {t["name"] for t in TOOLS if not t.get("app")} - GENERIC_TOOLS

# Матрица возможностей для capabilities: не «какие инструменты есть», а «что уже умеет Офис и чем это проверить».
# since/date — версия и дата появления; check — вызов, который доказывает возможность. Список живёт в коде, чтобы
# документация и ответ агента не расходились.
FEATURES: list[dict[str, Any]] = [
    {"id": "outline", "title": "Структура без текста", "tools": ["read_item"], "since": "1.2.0", "date": "2026-12-09",
     "check": 'read_item {"id": "…", "mode": "outline"}'},
    {"id": "search_scope", "title": "Поиск только по названию или только по тексту", "tools": ["list_items"],
     "since": "1.2.0", "date": "2026-12-09", "check": 'list_items {"query": "…", "scope": "title"}'},
    {"id": "section_authors", "title": "Автор и дата последней правки раздела", "tools": ["read_item"],
     "since": "1.2.0", "date": "2026-12-09",
     "check": 'read_item {"id": "…", "mode": "outline", "with_history": true}'},
    {"id": "live_matrix", "title": "Живая матрица возможностей с датой проверки", "tools": ["capabilities"],
     "since": "1.2.0", "date": "2026-12-09", "check": "capabilities"},
    {"id": "versions_restore", "title": "История версий, diff и откат", "tools": ["item_versions", "diff_item", "restore_item_version"],
     "since": "1.0", "date": "2026-11-02", "check": "item_versions → diff_item → restore_item_version"},
    {"id": "dry_run", "title": "Предпросмотр правки без записи", "tools": ["edit_note", "update_note", "edit_document", "update_document", "update_table", "restore_item_version"],
     "since": "1.0", "date": "2026-11-02", "check": 'edit_note {"id": "…", "old_text": "…", "new_text": "…", "dry_run": true}'},
    {"id": "table_ranges", "title": "Диапазоны и страницы таблиц", "tools": ["read_item"], "since": "1.0", "date": "2026-11-02",
     "check": 'read_item {"id": "…", "sheet": "Лист1", "range": "A1:B20"}'},
    {"id": "big_tables", "title": "Большие таблицы и файлы: тысячи строк без обрезки, листание по строкам, колонкам и знакам",
     "tools": ["read_item", "update_table", "create_table", "file_read", "file_edit"], "since": "1.3.0", "date": "2026-12-21",
     "check": 'read_item {"id": "…", "sheet": "Лист1", "max_rows": 5000, "max_chars": 100000} → hasMore/nextRange/nextColumnRange'},
    {"id": "batch", "title": "Пакет вызовов и пакетные разрешения", "tools": ["batch", "request_permission"], "since": "1.0", "date": "2026-11-02",
     "check": 'batch {"calls": [{"tool": "…", "arguments": {…}}]}'},
    {"id": "doc_heading", "title": "Правка документа по заголовку", "tools": ["update_document"], "since": "1.0", "date": "2026-11-06",
     "check": 'update_document {"id": "…", "mode": "replace_section", "heading": "…", "markdown": "…"}'},
    {"id": "search_matches", "title": "Поиск с местом совпадения", "tools": ["list_items"], "since": "1.0", "date": "2026-11-06",
     "check": 'list_items {"query": "…", "matches": true}'},
    {"id": "changes_list", "title": "Лента изменений с курсором", "tools": ["changes_list"], "since": "1.0", "date": "2026-11-02",
     "check": 'changes_list {"since": "2026-01-01T00:00:00+03:00"}'},
    {"id": "tool_wordforms", "title": "Поиск инструментов по словоформам", "tools": ["tool_search"], "since": "1.0", "date": "2026-11-02",
     "check": 'tool_search {"query": "права доступа материал"}'},
    {"id": "open_now", "title": "Материалы, открытые у человека сейчас", "tools": ["capabilities"], "since": "1.0", "date": "2026-11-02",
     "check": "capabilities → openNow"},
    {"id": "table_ops", "title": "Несколько листов одной записью", "tools": ["update_table"], "since": "1.0", "date": "2026-11-02",
     "check": 'update_table {"id": "…", "operations": [{"sheet": "…", "cells": […]}]}'},
    {"id": "table_fill", "title": "Настоящая заливка ячеек цветом (фон) и чтение заливки", "tools": ["create_table", "update_table", "read_item"],
     "since": "1.4.0", "date": "2026-12-24",
     "check": 'update_table {"id": "…", "fills": [{"range": "A1:C1", "bg": "#FFF2CC"}]} → read_item: fills'},
    {"id": "task_automation", "title": "Повторяющиеся задачи и поручение задачи агенту (расписание, запуск, отчёты)",
     "tools": ["task_create", "task_update", "task_agent_set", "task_agent_read", "task_agent_run"], "since": "1.4.1", "date": "2026-12-24",
     "check": 'task_create {"title": "…", "repeat": "daily", "repeat_time": "09:00", "agent": {"provider": "deepseek"}} → task_agent_read'},
    {"id": "comments", "title": "Комментарии и ветки", "tools": ["list_comments", "add_comment", "resolve_comment"], "since": "1.0", "date": "2026-11-02",
     "check": "list_comments → add_comment → resolve_comment"},
]


def _open(ctx: KeyContext, tool: dict[str, Any]) -> bool:
    """Инструмент «Офиса» — по уровню доступа и видам; календарь, задачи, файлы и прочее — ещё и по списку apps ключа."""
    # Управление компьютером человека (computer_*) — только запускам «Ядра» (ключ с job), не личным ключам внешних программ.
    if tool.get("core") and not ctx.scope.get("job"):
        return False
    # Ключ без «офисных» видов (только задачи или календарь) не должен видеть инструменты «Офиса» и его папки.
    if tool["name"] in OFFICE_TOOLS and not ctx.scope.get("kinds"):
        return False
    return LEVELS[tool["level"]] <= LEVELS[ctx.scope["access"]] and (not tool.get("app") or tool["app"] in ctx.scope.get("apps", []))


def describe(ctx: KeyContext) -> list[dict[str, Any]]:
    """Список инструментов для tools/list — только те, что этому ключу можно: агент не тратит попытки на запретное."""
    return [{"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"],
             "annotations": {"readOnlyHint": t["level"] == "read", "destructiveHint": t["name"].endswith("_delete") or t["name"] == "delete_item",
                             "idempotentHint": t["level"] == "read"}}
            for t in TOOLS if _open(ctx, t)]


def summary(ctx: KeyContext) -> str:
    """Что открыто ключу — словами, для агента (instructions при initialize)."""
    scope = ctx.scope
    access = {"read": "только чтение", "edit": "чтение и правка существующего", "create": "чтение, правка, создание и раскладка по папкам"}[scope["access"]]
    kinds = ", ".join(KIND_NAMES[k] for k in scope["kinds"])
    where = "весь «Офис»" if scope["folders"] is None else "только выбранные папки и вложенные в них (list_folders)"
    whose = "свои материалы и те, которыми поделились" if scope["shared"] else "только свои материалы"
    apps = ", ".join(_apps.APP_NAMES[a] for a in scope.get("apps", []) if a in _apps.APP_NAMES)
    parts = [f"Доступ ключа «{ctx.key_name}»: {access}."]
    parts.append(f"«Офис»: {kinds}; где: {where}; {whose}." if kinds else "«Офис» не открыт.")
    if apps:
        parts.append(f"Ещё: {apps}.")
    return " ".join(parts)


def run(ctx: KeyContext, tool: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    if not _open(ctx, tool):
        raise ToolError(f"Этому ключу инструмент {tool['name']} не открыт", "permission_denied")
    if ctx.scope.get("job"):  # запуск «Ядра»: режим разрешений человека держит сервер (core_agents/permissions.py)
        from app.modules.core_agents import permissions

        why = permissions.reason(ctx.scope.get("mode") or permissions.DEFAULT, tool, args, ctx.me.user_id)
        if why and not args.get("dry_run") and not permissions.consume(args.get("approval_id"), ctx.me.user_id, tool["name"]):
            raise ToolError(f"Нужно разрешение человека ({why}). Вызовите request_permission(tool=\"{tool['name']}\", summary=что именно и с чем "
                            "сделаете — одной фразой), коротко скажите, что ждёте, и закончите ответ. Если человек разрешит, придёт "
                            "approval_id — повторите вызов с ним.", "permission_required")
    return tool["handler"](Access(ctx), args)
