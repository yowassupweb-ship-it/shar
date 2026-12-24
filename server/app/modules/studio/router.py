"""Студия картинок: рисование, галерея, референсы и то, чему агент учится на оценках.

Раздел открыт тем, у кого включено «Ядро» (как и сам чат с агентами): отдельной выдачи прав нет — «идёт из коробки».
Рисует агент «Ядра» по подписке человека — GPT встроенным image_gen: только он делает настоящие картинки, остальные
агенты пишут SVG или код, а студии нужна картинка, а не векторная заглушка. Запуск идёт в чат «Ядра» «Студия»
(там видно, как агент работает), готовая картинка возвращается сюда
(finished). Всё, что агент нарисовал и в обычном чате, тоже попадает в галерею — и наоборот: агент видит референсы
человека и его оценки. Своего генератора у Шара нет (прежний Gemini по ключу удалён 18.11.2026).

  галерея     каждая нарисованная картинка: запрос, формат, референсы, из чего сделана (родитель), оценка (👍 / 👎 с
              причиной), избранное, заметка, метки;
  референсы   загруженные примеры — стиль, персонаж, предмет, логотип, фон: к запросу прикладываются сами;
  обучение    оценки превращаются в «что нравится / чего избегать» (insights): их видит человек в студии, они идут
              агентам в начало каждого запуска (prompt_block) и в профиль человека (memory.profile_note) — агент,
              который рисует в чате, учитывает вкус, а не начинает с нуля.

  GET    /api/studio                      галерея, референсы, выводы, агенты, которые могут рисовать, идущие запуски
  POST   /api/studio/generate             {prompt, agent, aspect, refs[], parentId?, useStyle?} → {runId}; картинка — событием studio_ready
  PATCH  /api/studio/images/{id}          {rating?, reason?, favorite?, note?, tags?, name?}
  DELETE /api/studio/images/{id}
  POST   /api/studio/refs                 {name, kind, note, key | imageId, tags}
  PATCH  /api/studio/refs/{id}            {name?, kind?, note?, tags?}
  DELETE /api/studio/refs/{id}
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import uuid
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.core import schema
from app.core.db import db
from app.core.db.connection import PSYCOPG_VERSION, Json, RealDictCursor
from app.core.ratelimit import limiter
from app.core.security import Identity, current_identity

router = APIRouter()
log = logging.getLogger("shar.studio")

KINDS = {"style": "Стиль", "character": "Персонаж", "product": "Предмет", "logo": "Логотип", "scene": "Место и фон", "other": "Другое"}
MAX_REFS_PER_RUN = 6
MAX_REF_IMAGES = 6
MAX_REF_IMAGES_PER_RUN = 12
GALLERY_LIMIT = 300

schema.register("studio", """
CREATE TABLE IF NOT EXISTS studio_images (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    aspect TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'studio',
    name TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    upload_key TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT 'image/png',
    size INTEGER NOT NULL DEFAULT 0,
    refs TEXT[] NOT NULL DEFAULT '{}',
    parent_id TEXT,
    rating SMALLINT NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    favorite BOOLEAN NOT NULL DEFAULT false,
    note TEXT NOT NULL DEFAULT '',
    tags TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE studio_images ADD COLUMN IF NOT EXISTS marks JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_studio_images_user ON studio_images (user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS studio_refs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'style',
    note TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    upload_key TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT 'image/png',
    size INTEGER NOT NULL DEFAULT 0,
    tags TEXT[] NOT NULL DEFAULT '{}',
    uses INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_studio_refs_user ON studio_refs (user_id, created_at DESC);
ALTER TABLE studio_refs ADD COLUMN IF NOT EXISTS images JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS studio_boards (
    user_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
""")


class StudioError(RuntimeError):
    """Ошибка для человека и агента — текстом."""


def ready() -> bool:
    """Таблиц может не быть: на проде схема догоняется отдельным шагом. Без них студия просто молчит."""
    try:
        from app.modules.workspace import store as ws_store

        return ws_store.table_ready("studio_images") and ws_store.table_ready("studio_refs") and ws_store.column_ready("studio_images", "marks")
    except Exception:  # noqa: BLE001
        return False


def allowed(me: Identity) -> bool:
    from app.modules.core_chat.router import allowed as core_allowed

    return core_allowed(me)


def _guard(me: Identity) -> None:
    if not allowed(me):
        raise HTTPException(status_code=403, detail="Студия открыта тем, у кого включено «Ядро» — его включает администратор")
    if not ready():
        raise HTTPException(status_code=503, detail="Студия ещё не готова: администратору нужно обновить схему базы")


# ── доска студии: узлы, связи, вид ───────────────────────────────────────────
# Доска — свободное поле, поэтому её раскладка живёт отдельно от запусков:
# запуски и картинки остаются в своих таблицах, а здесь только координаты и
# состав узлов. Схема может догнаться позже — без таблицы доска просто не
# сохраняется на сервере, и клиент работает с локальной копией.

MAX_BOARD_NODES = 200
MAX_BOARD_EDGES = 400
MAX_BOARD_BYTES = 512 * 1024
MAX_BOARDS = 50
MAX_BOARDS_BYTES = 4 * 1024 * 1024
DEFAULT_BOARD_TITLE = "Моя доска"
BOARD_KINDS = {"prompt", "image", "model", "note", "file", "task", "folder"}
BOARD_PREVIEW_W = {"prompt": 320, "image": 300, "model": 460, "note": 260, "file": 280, "task": 280, "folder": 240}
BOARD_PREVIEW_H = {"prompt": 230, "image": 200, "model": 430, "note": 170, "file": 120, "task": 120, "folder": 100}


def board_ready() -> bool:
    try:
        from app.modules.workspace import store as ws_store

        return ws_store.table_ready("studio_boards")
    except Exception:  # noqa: BLE001
        return False


def clean_board(raw: Any) -> dict:
    """Доска из запроса → безопасный вид: только известные поля, лимиты и числа."""
    if not isinstance(raw, dict):
        raise HTTPException(status_code=400, detail="Доска должна быть объектом")
    nodes = []
    seen = set()
    for item in raw.get("nodes") if isinstance(raw.get("nodes"), list) else []:
        if not isinstance(item, dict):
            continue
        node_id = str(item.get("id") or "")[:64]
        kind = str(item.get("kind") or "")
        if not node_id or node_id in seen or kind not in BOARD_KINDS:
            continue
        seen.add(node_id)
        try:
            x, y = float(item.get("x") or 0), float(item.get("y") or 0)
        except (TypeError, ValueError):
            x = y = 0.0
        node: dict[str, Any] = {"id": node_id, "kind": kind,
                                "x": max(-50000, min(50000, round(x, 1))), "y": max(-50000, min(50000, round(y, 1)))}
        if kind == "prompt":
            node["text"] = str(item.get("text") or "")[:4000]
            node["title"] = str(item.get("title") or "")[:120]
            values = item.get("values") if isinstance(item.get("values"), dict) else {}
            node["values"] = {str(k)[:60]: str(v)[:500] for k, v in list(values.items())[:20]}
        elif kind == "note":
            node["noteId"] = str(item.get("noteId") or "")[:64]
            node["title"] = str(item.get("title") or "")[:160]
            node["snippet"] = str(item.get("snippet") or "")[:400]
            node["updatedAt"] = str(item.get("updatedAt") or "")[:40]
        elif kind == "file":
            node["fileId"] = str(item.get("fileId") or "")[:64]
            node["name"] = str(item.get("name") or "")[:200]
            node["url"] = str(item.get("url") or "")[:800]
            node["fileType"] = str(item.get("fileType") or "")[:40]
            node["mime"] = str(item.get("mime") or "")[:120]
        elif kind == "task":
            node["taskId"] = str(item.get("taskId") or "")[:64]
            node["title"] = str(item.get("title") or "")[:240]
            node["status"] = str(item.get("status") or "")[:30]
            node["priority"] = str(item.get("priority") or "")[:20]
            node["listId"] = str(item.get("listId") or "")[:64]
        elif kind == "folder":
            node["folderKind"] = "tasks" if item.get("folderKind") == "tasks" else "files"
            node["folderId"] = str(item.get("folderId") or "")[:64]
            node["name"] = str(item.get("name") or "")[:200]
            try:
                node["count"] = int(item.get("count") or 0)
            except (TypeError, ValueError):
                node["count"] = 0
        elif kind == "image":
            node["imageId"] = str(item.get("imageId") or "")[:64]
            node["label"] = str(item.get("label") or "")[:160]
        else:
            node["prompt"] = str(item.get("prompt") or "")[:4000]
            node["runId"] = str(item.get("runId") or "")[:80]
            run_ids = item.get("runIds") if isinstance(item.get("runIds"), list) else []
            node["runIds"] = [str(r)[:80] for r in run_ids if r][-60:] or ([node["runId"]] if node["runId"] else [])
            active = str(item.get("activeRunId") or "")[:80]
            node["activeRunId"] = active if active in node["runIds"] else (node["runIds"][-1] if node["runIds"] else "")
            node["editParentId"] = str(item.get("editParentId") or "")[:64]
            node["model"] = str(item.get("model") or "")[:80]
            node["agent"] = str(item.get("agent") or "")[:40]
            node["effort"] = str(item.get("effort") or "")[:10]
            node["aspect"] = str(item.get("aspect") or "")[:8]
            node["useStyle"] = bool(item.get("useStyle"))
            node["title"] = str(item.get("title") or "")[:120]
            comments = item.get("runComments") if isinstance(item.get("runComments"), dict) else {}
            node["runComments"] = {str(k)[:80]: str(v)[:300] for k, v in list(comments.items())[-60:]}
            node["refs"] = [str(r)[:64] for r in (item.get("refs") if isinstance(item.get("refs"), list) else [])][:6]
        nodes.append(node)
        if len(nodes) > MAX_BOARD_NODES:
            raise HTTPException(status_code=413, detail=f"На доске помещается до {MAX_BOARD_NODES} блоков")
    edges = []
    seen_edges = set()
    for item in raw.get("edges") if isinstance(raw.get("edges"), list) else []:
        if not isinstance(item, dict):
            continue
        source, target = str(item.get("from") or "")[:64], str(item.get("to") or "")[:64]
        if source not in seen or target not in seen or source == target:
            continue
        key = f"{source}>{target}"
        if key in seen_edges:
            continue
        seen_edges.add(key)
        edge_kind = str(item.get("kind") or "")[:20]
        edges.append({"id": str(item.get("id") or key)[:80], "from": source, "to": target, "kind": edge_kind,
                      "toPort": "prompt" if edge_kind == "prompt" else "image"})
        if len(edges) > MAX_BOARD_EDGES:
            raise HTTPException(status_code=413, detail=f"На доске помещается до {MAX_BOARD_EDGES} связей")
    view = raw.get("view") if isinstance(raw.get("view"), dict) else {}
    try:
        vx, vy, zoom = float(view.get("x") or 0), float(view.get("y") or 0), float(view.get("zoom") or 1)
    except (TypeError, ValueError):
        vx, vy, zoom = 0.0, 0.0, 1.0
    board = {"nodes": nodes, "edges": edges,
             "view": {"x": max(-20000, min(20000, round(vx, 1))), "y": max(-20000, min(20000, round(vy, 1))),
                      "zoom": max(0.25, min(2, round(zoom, 3)))}}
    if len(json.dumps(board, ensure_ascii=False).encode("utf-8")) > MAX_BOARD_BYTES:
        raise HTTPException(status_code=413, detail="Доска слишком большая — удалите лишние узлы")
    return board


# ── несколько досок ──────────────────────────────────────────────────────────
# В таблице studio_boards по-прежнему одна строка на человека; внутри неё —
# список досок {v: 2, activeId, docs}. Так список досок появляется без новой
# таблицы, а старая одиночная раскладка заворачивается в «Мою доску» при
# первом чтении. Каждая доска проверяется тем же clean_board, что и раньше.

def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _empty_board() -> dict:
    return {"nodes": [], "edges": [], "view": {"x": 0, "y": 0, "zoom": 1}}


def _clean_title(value: Any, fallback: str = "Доска") -> str:
    title = " ".join(str(value or "").split())[:120]
    return title or fallback


def _new_doc(title: str, board: dict, stamp: str | None = None) -> dict:
    when = stamp or _now_iso()
    return {"id": f"b-{uuid.uuid4().hex[:12]}", "title": _clean_title(title, DEFAULT_BOARD_TITLE),
            "board": board, "createdAt": when, "updatedAt": when}


def _unique_title(docs: list[dict], base: str) -> str:
    taken = {str(doc.get("title") or "") for doc in docs}
    if base not in taken:
        return base
    n = 2
    while True:
        suffix = f" ({n})"
        candidate = base[:120 - len(suffix)] + suffix
        if candidate not in taken:
            return candidate
        n += 1


def _normalize_state(data: Any, updated_at: Any = None) -> dict:
    """Старая одиночная доска или новый список → одно состояние v2."""
    stamp = updated_at.isoformat() if hasattr(updated_at, "isoformat") else (str(updated_at) if updated_at else _now_iso())
    if isinstance(data, dict) and data.get("v") == 2 and isinstance(data.get("docs"), list):
        docs: list[dict] = []
        seen: set[str] = set()
        for raw in data["docs"][:MAX_BOARDS]:
            if not isinstance(raw, dict):
                continue
            board_id = str(raw.get("id") or "")[:64] or f"b-{uuid.uuid4().hex[:12]}"
            if board_id in seen:
                continue
            seen.add(board_id)
            board = raw.get("board")
            docs.append({
                "id": board_id,
                "title": _clean_title(raw.get("title"), "Доска"),
                "board": board if isinstance(board, dict) else _empty_board(),
                "createdAt": str(raw.get("createdAt", stamp))[:40],
                "updatedAt": str(raw.get("updatedAt", stamp))[:40],
            })
        if not docs:
            docs = [_new_doc(DEFAULT_BOARD_TITLE, _empty_board(), stamp)]
        active = str(data.get("activeId") or "")
        if active not in {doc["id"] for doc in docs}:
            active = docs[0]["id"]
        primary = str(data.get("primaryId") or "")
        if primary not in {doc["id"] for doc in docs}:
            primary = docs[0]["id"]
        return {"v": 2, "activeId": active, "primaryId": primary, "docs": docs}
    if isinstance(data, dict) and isinstance(data.get("nodes"), list):
        doc = _new_doc(DEFAULT_BOARD_TITLE, data, stamp)
        return {"v": 2, "activeId": doc["id"], "primaryId": doc["id"], "docs": [doc]}
    doc = _new_doc(DEFAULT_BOARD_TITLE, _empty_board(), stamp)
    return {"v": 2, "activeId": doc["id"], "primaryId": doc["id"], "docs": [doc]}


def _state_from_row(user_id: str, row: dict | None) -> dict:
    data = row.get("data") if row else None
    state = _normalize_state(data, row.get("updated_at") if row else None)
    if not isinstance(data, dict) or data.get("v") != 2 or not data.get("docs"):
        # Чтение не создаёт строку и не мигрирует старую доску. Два окна до
        # первой записи должны получить одинаковый id и одинаковую ревизию.
        doc = state["docs"][0]
        doc["id"] = state["primaryId"] = state["activeId"] = "b-" + uuid.uuid5(
            uuid.NAMESPACE_URL, f"shar:studio:{user_id}").hex[:16]
        if not row:
            doc["createdAt"] = doc["updatedAt"] = ""
    return state


def _read_state(me: Identity) -> dict:
    row = db.conn.fetch_one("SELECT data, updated_at FROM studio_boards WHERE user_id = %s", (me.user_id,))
    return _state_from_row(me.user_id, row)


@contextmanager
def _edit_state(me: Identity):
    """Все доски лежат в одной строке. Берём блокировку до чтения, включая первую запись."""
    conn = db.conn._get_thread_conn()
    # psycopg2 >= 2.9 открывает транзакцию в with conn даже при autocommit.
    with (conn.transaction() if PSYCOPG_VERSION == 3 else conn):
        with (conn.cursor() if PSYCOPG_VERSION == 3 else conn.cursor(cursor_factory=RealDictCursor)) as cur:
            cur.execute("SELECT data, updated_at FROM studio_boards WHERE user_id = %s FOR UPDATE", (me.user_id,))
            row = cur.fetchone()
            if row is None:
                cur.execute("INSERT INTO studio_boards (user_id, data, updated_at) VALUES (%s, %s, now()) "
                            "ON CONFLICT (user_id) DO NOTHING", (me.user_id, Json(_state_from_row(me.user_id, None))))
                cur.execute("SELECT data, updated_at FROM studio_boards WHERE user_id = %s FOR UPDATE", (me.user_id,))
                row = cur.fetchone()
            state = _state_from_row(me.user_id, row)
            yield state
            for doc in state["docs"]:
                if not doc["createdAt"]:
                    doc["createdAt"] = doc["updatedAt"] or _now_iso()
            if len(json.dumps(state, ensure_ascii=False).encode("utf-8")) > MAX_BOARDS_BYTES:
                raise HTTPException(status_code=413, detail="Досок слишком много — удалите старые")
            cur.execute("UPDATE studio_boards SET data = %s, updated_at = now() WHERE user_id = %s",
                        (Json(state), me.user_id))


def _find_doc(state: dict, board_id: str) -> dict:
    for doc in state["docs"]:
        if doc["id"] == board_id:
            return doc
    raise HTTPException(status_code=404, detail="Доска не найдена")


def _doc_meta(doc: dict) -> dict:
    board = doc.get("board") if isinstance(doc.get("board"), dict) else {}
    nodes = [n for n in (board.get("nodes") or []) if isinstance(n, dict)]
    # Мини-раскладка для карточки в списке досок: без картинок и текста,
    # только прямоугольники узлов — как превью файла в Фигме.
    preview = []
    for node in nodes[:30]:
        kind = str(node.get("kind") or "")
        preview.append({"x": float(node.get("x") or 0), "y": float(node.get("y") or 0),
                        "w": BOARD_PREVIEW_W.get(kind, 260), "h": BOARD_PREVIEW_H.get(kind, 140), "k": kind})
    return {"id": doc["id"], "title": doc["title"], "createdAt": doc["createdAt"], "updatedAt": doc["updatedAt"],
            "nodeCount": len(nodes), "preview": preview}


# ── представление ────────────────────────────────────────────────────────────

def _image_view(r: dict) -> dict:
    return {
        "id": r["id"], "prompt": r["prompt"], "aspect": r["aspect"], "model": r["model"], "source": r["source"], "name": r["name"],
        "url": r["url"], "refs": list(r["refs"] or []), "parentId": r["parent_id"], "rating": int(r["rating"] or 0),
        "reason": r["reason"], "favorite": bool(r["favorite"]), "note": r["note"], "tags": list(r["tags"] or []),
        "marks": r.get("marks") or [], "createdAt": r["created_at"].isoformat(),
    }


def _ref_images_raw(r: dict) -> list[dict]:
    """Все картинки референса; старая запись без images — одна обложка."""
    raw = r.get("images")
    if isinstance(raw, list) and raw:
        out = []
        for item in raw:
            if isinstance(item, dict) and item.get("url"):
                out.append({"url": str(item["url"]), "key": str(item.get("key") or ""),
                            "mime": str(item.get("mime") or "image/png"), "size": int(item.get("size") or 0)})
        if out:
            return out
    return [{"url": r["url"], "key": r.get("upload_key") or "", "mime": r.get("mime") or "image/png",
             "size": int(r.get("size") or 0)}]


def _ref_view(r: dict) -> dict:
    images = [{k: img[k] for k in ("url", "mime", "size")} for img in _ref_images_raw(r)]
    return {"id": r["id"], "name": r["name"], "kind": r["kind"], "kindLabel": KINDS.get(r["kind"], "Другое"), "note": r["note"],
            "url": images[0]["url"], "images": images, "tags": list(r["tags"] or []), "uses": int(r["uses"] or 0),
            "createdAt": r["created_at"].isoformat()}


def list_refs(user_id: str, ids: Optional[list[str]] = None) -> list[dict]:
    if ids is not None:
        rows = db.conn.fetch_all("SELECT * FROM studio_refs WHERE user_id = %s AND id = ANY(%s)", (user_id, ids)) or []
        order = {i: n for n, i in enumerate(ids)}
        rows = sorted(rows, key=lambda r: order.get(r["id"], 99))
    else:
        rows = db.conn.fetch_all("SELECT * FROM studio_refs WHERE user_id = %s ORDER BY created_at DESC LIMIT 200", (user_id,)) or []
    return [_ref_view(dict(r)) for r in rows]


def list_images(user_id: str, *, query: str = "", favorites: bool = False, limit: int = GALLERY_LIMIT) -> list[dict]:
    where, params = ["user_id = %s"], [user_id]
    if favorites:
        where.append("(favorite OR rating > 0)")
    for word in [w for w in re.findall(r"\w+", query.lower()) if len(w) > 2][:5]:
        where.append("lower(prompt || ' ' || name || ' ' || note || ' ' || array_to_string(tags, ' ')) LIKE %s")
        params.append(f"%{word}%")
    rows = db.conn.fetch_all(f"SELECT * FROM studio_images WHERE {' AND '.join(where)} ORDER BY created_at DESC LIMIT %s",
                             (*params, max(1, min(limit, 500)))) or []
    return [_image_view(dict(r)) for r in rows]


# ── метки на фото: мост «человек → агент» ────────────────────────────────────
# Человек (или агент) отмечает на фото места: точка или область и пояснение — «убрать», «светлее», «не то лицо». Координаты —
# доли ширины и высоты (0…1) от левого верхнего угла: не зависят от того, в каком размере показано фото. Метки хранятся у
# картинки; правка этой картинки получает их текстом (координаты в процентах) и схемой — копией фото с пронумерованными
# маркерами, — а агент читает их в studio_gallery и может править ровно отмеченное.

MAX_MARKS = 20


def clean_marks(raw: Any) -> list[dict]:
    """Метки из запроса → безопасный вид: до MAX_MARKS, координаты 0…1, пояснение до 300 знаков, номера по порядку."""
    out: list[dict] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        try:
            x, y = float(item.get("x")), float(item.get("y"))
        except (TypeError, ValueError):
            continue
        if not (0 <= x <= 1 and 0 <= y <= 1):
            continue
        mark: dict[str, Any] = {"n": len(out) + 1, "x": round(x, 4), "y": round(y, 4), "note": " ".join(str(item.get("note") or "").split())[:300]}
        try:
            w, h = float(item.get("w") or 0), float(item.get("h") or 0)
        except (TypeError, ValueError):
            w = h = 0.0
        if w > 0.005 and h > 0.005:  # область: правый нижний угол не дальше края фото
            mark.update(w=round(min(w, 1 - x), 4), h=round(min(h, 1 - y), 4))
        out.append(mark)
        if len(out) >= MAX_MARKS:
            break
    return out


def marks_text(marks: list[dict]) -> str:
    """Метки словами для модели и агента: координаты в процентах от левого верхнего угла."""
    lines = []
    for m in marks or []:
        pct = lambda v: f"{round(float(v) * 100)}%"  # noqa: E731
        where = (f"область от ({pct(m['x'])}, {pct(m['y'])}) размером {pct(m['w'])}×{pct(m['h'])}" if m.get("w") else f"точка ({pct(m['x'])}, {pct(m['y'])})")
        lines.append(f"{m['n']}) {where}: {m.get('note') or 'обратить внимание'}")
    if not lines:
        return ""
    return ("Правки по меткам на исходном фото (координаты — доли ширины и высоты от левого верхнего угла): " + "; ".join(lines)
            + ". Меняй только отмеченное, остальное сохрани как есть.")


def annotated_png(data: bytes, marks: list[dict]) -> Optional[bytes]:
    """Копия фото с пронумерованными маркерами — модель видит, о каком месте речь. Не получилось — None (правим по тексту)."""
    try:
        import io

        from PIL import Image, ImageDraw

        img = Image.open(io.BytesIO(data)).convert("RGB")
        img.thumbnail((1600, 1600))
        w, h = img.size
        draw = ImageDraw.Draw(img, "RGBA")
        unit = max(10, min(w, h) // 36)
        for m in marks:
            cx, cy = m["x"] * w, m["y"] * h
            if m.get("w"):
                box = (cx, cy, (m["x"] + m["w"]) * w, (m["y"] + m["h"]) * h)
                draw.rectangle(box, outline=(255, 59, 48, 255), width=max(2, unit // 5), fill=(255, 59, 48, 40))
                cx, cy = box[0] + unit * 0.6, box[1] + unit * 0.6
            draw.ellipse((cx - unit, cy - unit, cx + unit, cy + unit), fill=(255, 59, 48, 255), outline=(255, 255, 255, 255), width=2)
            label = str(m["n"])
            draw.text((cx - unit * 0.35 * len(label), cy - unit * 0.55), label, fill=(255, 255, 255, 255))
        out = io.BytesIO()
        img.save(out, "PNG")
        return out.getvalue()
    except Exception as exc:  # noqa: BLE001
        log.debug("studio: схема меток не нарисована: %s", exc)
        return None


# ── запись картинок ──────────────────────────────────────────────────────────

def record_image(user_id: str, file: dict, *, prompt: str = "", aspect: str = "", source: str = "studio", refs: Optional[list[str]] = None,
                 parent_id: Optional[str] = None) -> Optional[dict]:
    """Картинка — в галерею: из студии, из чата с агентом или от встроенного генератора GPT.
    Не падает: галерея не должна ломать рисование."""
    try:
        if not ready():
            return None
        image_id = uuid.uuid4().hex
        row = db.conn.fetch_one(
            "INSERT INTO studio_images (id, user_id, prompt, aspect, model, source, name, url, upload_key, mime, size, refs, parent_id) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *",
            (image_id, user_id, str(prompt or "")[:4000], aspect if aspect else "", str(file.get("model") or "")[:80], source,
             str(file.get("name") or "")[:200], file["url"], str(file.get("key") or ""), str(file.get("type") or "image/png"),
             int(file.get("size") or 0), list(refs or []), parent_id))
        return _image_view(dict(row)) if row else None
    except Exception as exc:  # noqa: BLE001
        log.warning("studio: не записал картинку в галерею: %s", exc)
        return None


# ── обучение на оценках ──────────────────────────────────────────────────────

def _snip(text: str, n: int = 160) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= n else text[:n].rsplit(" ", 1)[0] + "…"


def insights(user_id: str) -> dict:
    """Что известно о вкусе человека по его оценкам: удачные запросы, чего избегать, любимый формат и референсы."""
    if not ready():
        return {"liked": [], "avoid": [], "aspect": "", "favoriteRefs": [], "rated": 0}
    liked = db.conn.fetch_all(
        "SELECT prompt, aspect, refs, note FROM studio_images WHERE user_id = %s AND (rating > 0 OR favorite) AND prompt <> '' "
        "ORDER BY created_at DESC LIMIT 40", (user_id,)) or []
    avoid = db.conn.fetch_all(
        "SELECT prompt, reason, note FROM studio_images WHERE user_id = %s AND rating < 0 ORDER BY created_at DESC LIMIT 20", (user_id,)) or []
    rated = db.conn.fetch_one("SELECT count(*)::int AS n FROM studio_images WHERE user_id = %s AND (rating <> 0 OR favorite)", (user_id,)) or {}
    aspects = Counter(r["aspect"] for r in liked if r["aspect"])
    ref_ids = Counter(i for r in liked for i in (r["refs"] or []))
    fav_refs = []
    if ref_ids:
        names = {r["id"]: r["name"] for r in list_refs(user_id, [i for i, _ in ref_ids.most_common(5)])}
        fav_refs = [names[i] for i, _ in ref_ids.most_common(5) if i in names]
    return {
        "liked": [{"prompt": _snip(r["prompt"]), "aspect": r["aspect"], "note": _snip(r["note"], 100)} for r in liked[:8]],
        "avoid": [{"prompt": _snip(r["prompt"], 100), "reason": _snip(r["reason"] or r["note"], 160)} for r in avoid[:8] if (r["reason"] or r["note"])],
        "aspect": aspects.most_common(1)[0][0] if aspects else "",
        "favoriteRefs": fav_refs, "rated": int(rated.get("n") or 0),
    }


def style_text(user_id: str) -> str:
    """Те же выводы — коротким текстом: добавляется к запросу («учитывать мои предпочтения») и идёт агентам."""
    got = insights(user_id)
    lines = []
    if got["aspect"]:
        lines.append(f"Обычно нравится формат {got['aspect']}.")
    if got["liked"]:
        lines.append("Нравилось: " + "; ".join(f"«{x['prompt']}»" for x in got["liked"][:3]) + ".")
    if got["avoid"]:
        lines.append("Не нравилось: " + "; ".join(f"{x['reason']}" for x in got["avoid"][:4] if x["reason"]) + ".")
    return " ".join(lines)


def prompt_block(user_id: str) -> str:
    """Блок в начале каждого запуска агента: референсы и вкус человека в картинках (пусто — блока нет)."""
    try:
        if not ready():
            return ""
        refs = list_refs(user_id)[:8]
        got = insights(user_id)
        if not refs and not got["rated"]:
            return ""
        parts = ["## Картинки (студия человека)"]
        if refs:
            parts.append("Референсы человека (смотреть по адресу из studio_refs): "
                         + "; ".join(f"{r['id']} — {r['name']} ({r['kindLabel'].lower()})" for r in refs) + ". Все — studio_refs.")
        if got["aspect"]:
            parts.append(f"Любимый формат: {got['aspect']}.")
        if got["liked"]:
            parts.append("Ему нравилось (по оценкам): " + " | ".join(x["prompt"] for x in got["liked"][:3]))
        if got["avoid"]:
            parts.append("Не нравилось, избегайте: " + " | ".join(x["reason"] for x in got["avoid"][:4]))
        parts.append("Оценки человека — studio_gallery; пишите запросы с учётом этого.")
        return "\n".join(parts)
    except Exception:  # noqa: BLE001 — подсказка не должна ронять запуск агента
        return ""


def _learn(user_id: str, image: dict, rating: int, reason: str) -> None:
    """Оценка → строка в профиле человека («Картинки»): агент увидит её в начале каждого запуска и без студии.
    Повторы memory.profile_note не дублирует; без причины 👎 в профиль не пишем — шум, а не знание."""
    try:
        from app.modules.core_agents import memory

        prompt = _snip(image["prompt"], 140)
        if rating > 0 and prompt:
            memory.profile_note(user_id, "Картинки", f"Понравилось: «{prompt}»" + (f" ({image['aspect']})" if image["aspect"] else ""), "студия")
        elif rating < 0 and reason.strip():
            memory.profile_note(user_id, "Картинки", f"Не нравится: {_snip(reason, 160)} (запрос: «{_snip(image['prompt'], 90)}»)", "студия")
    except Exception as exc:  # noqa: BLE001
        log.debug("studio: профиль не обновлён: %s", exc)


# ── рисование ────────────────────────────────────────────────────────────────

STUDIO_THREAD = "Студия: картинки"
RUN_TTL_MIN = 60


def _studio_thread_title(prompt: str) -> str:
    """Название чата цепочки: начало запроса, чтобы в «Ядре» было видно, про что она."""
    text = " ".join(str(prompt or "").split())[:60].strip()
    return f"Студия: {text}" if text else STUDIO_THREAD


def _unique_thread_title(user_id: str, base: str) -> str:
    rows = db.conn.fetch_all(
        "SELECT title FROM core_threads WHERE user_id = %s AND (title = %s OR title LIKE %s)",
        (user_id, base, base + " (%"),
    ) or []
    taken = {str(r["title"] or "") for r in rows}
    if base not in taken:
        return base
    n = 2
    while f"{base} ({n})" in taken:
        n += 1
    return f"{base} ({n})"


def _studio_thread(user_id: str, provider: str, *, thread_id: str | None = None, prompt: str = "") -> dict:
    """Чат одной цепочки: у каждой связки «промпт → модель» своя память и своя переписка.

    thread_id приходит от клиента, когда это следующий вариант уже начатой цепочки;
    для новой связки создаём отдельный чат с названием по первому запросу.
    """
    if thread_id:
        row = db.conn.fetch_one("SELECT * FROM core_threads WHERE id = %s AND user_id = %s", (thread_id, user_id))
        # Старый общий чат «Студия: картинки» больше не продолжаем: у каждой
        # цепочки должен быть свой чат, иначе память разных задач смешивается.
        if row and str(row.get("title") or "") != STUDIO_THREAD:
            return dict(row)
    title = _unique_thread_title(user_id, _studio_thread_title(prompt))
    return dict(db.conn.fetch_one("INSERT INTO core_threads (id, user_id, title, peer) VALUES (%s, %s, %s, %s) RETURNING *",
                                  (uuid.uuid4().hex[:24], user_id, title, provider)))


# Студия рисует картинки, а не векторные заглушки: GPT — встроенным image_gen, Ideogram — своим API по ключу.
# Claude, Kimi и DeepSeek пишут SVG или код — в выборе студии их не предлагаем, иначе человек получит «заглушку».
IMAGE_PROVIDERS = ("codex", "ideogram")


def image_agents(user_id: str) -> list[dict]:
    """Кто из подключённых агентов человека нарисует настоящую картинку: GPT и Ideogram."""
    from app.modules.core_agents import store

    out = []
    for a in store.ready_agents(user_id, include_image=True):
        if a["provider"] not in IMAGE_PROVIDERS:
            continue
        api_image = a["provider"] == "ideogram"
        out.append({"id": a["provider"], "label": a["label"], "model": a["model"], "models": a.get("models") or [],
                    "nodeOnline": True if api_image else a["nodeOnline"],
                    "how": "API Ideogram" if api_image else "генератор изображений"})
    return sorted(out, key=lambda x: IMAGE_PROVIDERS.index(x["id"]))


def make(user_id: str, prompt: str, *, agent: str = "", aspect: str = "", ref_ids: Optional[list[str]] = None,
         image_ref_ids: Optional[list[str]] = None, parent_id: Optional[str] = None,
         use_style: bool = False, effort: str = "", thread_id: Optional[str] = None) -> dict:
    """Поручить картинку агенту «Ядра». Ответ сразу — {runId}; картинка придёт, когда агент закончит (finished → studio_ready)."""
    from app.modules.core_agents import dispatch, images
    from app.modules.core_chat.router import _announce, _touch, present_message
    from app.modules.files.uploads import save_upload_bytes

    prompt = str(prompt or "").strip()
    if not prompt:
        raise StudioError("Опишите, что нарисовать")
    effort = effort if effort in ("low", "medium", "high") else ""
    choices = image_agents(user_id)
    provider, _, wanted_model = (agent or "").partition(":")
    chosen = next((a for a in choices if a["id"] == provider), None) or (choices[0] if choices else None)
    if chosen is None:
        raise StudioError("Рисует агент «Ядра» по подписке: подключите GPT или Ideogram в настройках «Ядра»")
    # Модель пришла из того же списка, что в «Ядре» («codex:gpt-6-luna»). Чужое имя не пропускаем: откатываемся
    # на модель аккаунта — иначе нода запустит CLI с несуществующей моделью и картинка не выйдет.
    known_models = [m["id"] for m in chosen.get("models") or [] if m.get("id")]
    model = wanted_model if wanted_model in known_models else chosen["model"]
    refs = list_refs(user_id, list(dict.fromkeys(ref_ids or []))[:MAX_REFS_PER_RUN]) if ref_ids else []
    image_refs = []
    if image_ref_ids:
        wanted = [i for i in dict.fromkeys(image_ref_ids or []) if i]
        if wanted:
            rows = db.conn.fetch_all("SELECT * FROM studio_images WHERE user_id = %s AND id = ANY(%s)", (user_id, wanted[:MAX_REFS_PER_RUN])) or []
            order = {i: n for n, i in enumerate(wanted)}
            image_refs = sorted((dict(r) for r in rows), key=lambda r: order.get(str(r["id"]), 99))
    parent = None
    if parent_id:
        parent = db.conn.fetch_one("SELECT * FROM studio_images WHERE id = %s AND user_id = %s", (parent_id, user_id))
        if not parent:
            raise StudioError("Исходная картинка не найдена")

    attachments: list[dict] = []
    lines = [f"Нарисуйте картинку для «Студии» Шара по запросу человека: {prompt}"]
    if aspect:
        lines.append(f"Соотношение сторон: {aspect}.")
    if parent:
        attachments.append({"name": f"исходник-{parent['id'][:6]}", "url": parent["url"], "type": parent.get("mime") or "image/png"})
        lines.append("Это правка готовой картинки: исходник приложен — меняйте только то, о чём просят, остальное сохраните.")
        marks = list(parent.get("marks") or [])
        if marks:
            lines.append(marks_text(marks))
            try:
                mime, data = images._source(parent["url"])  # noqa: SLF001 — тот же загрузчик исходников
                drawn = annotated_png(data, marks)
                if drawn:
                    saved = save_upload_bytes("метки.png", drawn, "image/png", user_id)
                    attachments.append({"name": "метки", "url": saved["url"], "type": "image/png"})
                    lines.append("Приложенная схема «метки» — копия исходника с пронумерованными маркерами: только чтобы показать места, в результат маркеры не переносите.")
            except images.ImageError:
                pass
    if refs:
        added = 0
        for ref in refs:
            ref_images = _ref_images_raw(ref)
            for index, img in enumerate(ref_images):
                if added >= MAX_REF_IMAGES_PER_RUN:
                    break
                suffix = f" · {index + 1}" if len(ref_images) > 1 else ""
                attachments.append({"name": f"{ref['name'] or 'референс'}{suffix}", "url": img["url"],
                                    "type": img.get("mime") or "image/png"})
                added += 1
            if added >= MAX_REF_IMAGES_PER_RUN:
                break
        lines.append("Референсы человека приложены — учитывайте: " + "; ".join(f"«{r['name']}» — {r['kindLabel'].lower()}{(': ' + r['note']) if r.get('note') else ''}" for r in refs) + ".")
    if image_refs:
        attachments += [{"name": r.get("name") or "изображение", "url": r["url"], "type": r.get("mime") or "image/png"} for r in image_refs]
        lines.append("Изображения с доски приложены как входные: " + "; ".join(f"«{r.get('name') or str(r['id'])[:8]}»" for r in image_refs)
                     + ". Используйте их как образец/материал, но не копируйте один в один.")
    if use_style:
        style = style_text(user_id)
        if style:
            lines.append(f"Учитывайте вкус человека. {style}")
    lines.append("Сделайте ровно одну картинку встроенным генератором изображений и отдайте её человеку как файл. "
                 "Вопросов не задавайте, ответьте одной строкой, что нарисовали.")

    thread = _studio_thread(user_id, chosen["id"], thread_id=thread_id, prompt=prompt)
    user = db.get_user_by_id(user_id) or {}
    run_id = f"studio-{uuid.uuid4().hex[:20]}"
    refs_snapshot = [{"id": r["id"], "name": r["name"], "url": r["url"], "kindLabel": r["kindLabel"]} for r in refs]
    refs_snapshot += [{"id": str(r["id"]), "name": str(r.get("name") or "Изображение"), "url": r["url"], "kindLabel": "Изображение"} for r in image_refs]
    props = {"studioRun": {"prompt": prompt, "aspect": aspect, "refs": [*[r["id"] for r in refs], *[str(r["id"]) for r in image_refs]],
                           "refsSnapshot": refs_snapshot, "parentId": parent_id or None, "agent": chosen["id"],
                           "agentLabel": chosen["label"], "model": model, "effort": effort, "useStyle": bool(use_style),
                           "threadId": thread["id"]},
             "agentNote": "\n\n".join(lines), "attachments": attachments}
    created = db.conn.fetch_one(
        """INSERT INTO core_messages (id, thread_id, user_id, role, actor, body, props, status)
           VALUES (%s, %s, %s, 'user', %s, %s, %s, 'done') RETURNING *""",
        (run_id, thread["id"], user_id, user.get("name") or user.get("username") or "Студия", f"🎨 {prompt}"[:4000], Json(props)))
    _touch(thread["id"])
    message = present_message(created)
    _announce(user_id, message, thread["id"])
    if chosen["id"] == "ideogram":
        # Ideogram рисует по своему API, без ноды и CLI: отвечаем сразу, а картинка приходит в фоне.
        from app.modules.core_chat.router import post_agent_message

        reply = post_agent_message(
            user_id, thread["id"], chosen["label"], status="working",
            props={"provider": "ideogram", "model": model, "effort": effort or "medium", "phase": "рисует Ideogram…", "steps": []})
        agent_message_id = str(reply.get("id") or "")
        if agent_message_id:
            db.conn.execute_query(
                "UPDATE core_messages SET props = jsonb_set(props, '{studioRun,agentMessageId}', to_jsonb(%s::text), true) WHERE id = %s",
                (agent_message_id, run_id))
        source_items: list[dict] = []
        seen_sources: set[str] = set()

        def add_source(url: str, name: str) -> None:
            if not url or url in seen_sources or len(source_items) >= 5:
                return
            seen_sources.add(url)
            source_items.append({"url": url, "name": name})

        if parent:
            add_source(str(parent["url"]), f"исходник-{str(parent['id'])[:6]}")
        for ref in refs:
            for index, img in enumerate(_ref_images_raw(ref)):
                add_source(str(img["url"]), f"{ref.get('name') or 'референс'} {index + 1}".strip())
        for r in image_refs:
            add_source(str(r["url"]), str(r.get("name") or "изображение"))
        _launch_ideogram({
            "user_id": user_id, "run_id": run_id, "agent_message_id": agent_message_id,
            "prompt": prompt, "aspect": aspect, "model": model, "effort": effort,
            "has_parent": bool(parent), "sources": source_items,
        })
        return {"runId": run_id, "agent": chosen["label"], "model": model, "effort": effort,
                "agentMessageId": agent_message_id, "threadId": thread["id"]}
    reply = dispatch.dispatch(user_id, thread, message, wanted=f"{chosen['id']}:{model}" if model else chosen["id"], effort=effort)
    if reply is None:
        raise StudioError("Не получилось запустить агента: проверьте подключение в настройках «Ядра»")
    if reply.get("status") == "failed":
        _mark_done(run_id, error=str(reply.get("body") or "Агент не запустился"))
        raise StudioError(str(reply.get("body") or "Агент не запустился"))
    agent_message_id = str(reply.get("id") or "")
    if agent_message_id:
        db.conn.execute_query(
            "UPDATE core_messages SET props = jsonb_set(props, '{studioRun,agentMessageId}', to_jsonb(%s::text), true) WHERE id = %s",
            (agent_message_id, run_id))
    return {"runId": run_id, "agent": chosen["label"], "model": model, "effort": effort,
            "agentMessageId": agent_message_id, "threadId": thread["id"]}


def _launch_ideogram(params: dict) -> None:
    """Запускает рисование Ideogram в фоне: запрос к API может идти десятки секунд, ответ эндпоинта уже ушёл."""
    threading.Thread(target=_ideogram_run, kwargs=params, daemon=True,
                     name=f"ideogram-{params.get('run_id', '')}"[-24:]).start()


def _ideogram_run(*, user_id: str, run_id: str, agent_message_id: str, prompt: str, aspect: str = "",
                  model: str = "", effort: str = "", has_parent: bool = False,
                  sources: Optional[list[dict]] = None) -> None:
    """Рисует Ideogram по ключу человека, кладёт картинку в облако и завершает запуск «Студии»."""
    from app.modules.core_agents import ideogram as ideo
    from app.modules.core_agents import images, store
    from app.modules.core_chat.router import update_agent_message

    started = time.monotonic()
    chosen_model = model or ideo.DEFAULT_MODEL
    try:
        key = store.unseal(store.account(user_id, "ideogram").get("secret_enc") or "")
        if not key:
            raise ideo.IdeogramError("Ключ Ideogram не подключён — вставьте его в Настройки → Ядро", 400)
        prepared: list[tuple[str, bytes, str]] = []
        for item in (sources or [])[:5]:
            try:
                mime, data = images._source(str(item.get("url") or ""))
            except images.ImageError as exc:
                raise ideo.IdeogramError(f"Не удалось прочитать исходное изображение: {exc}", 400) from exc
            prepared.append((str(item.get("name") or "изображение"), data, mime))
        raw = ideo.generate(key, chosen_model, prompt, aspect=aspect, effort=effort,
                            sources=prepared, has_parent=has_parent)
        images.attach_bytes(agent_message_id, user_id, raw, name=f"ideogram-{run_id[-8:]}",
                            default_name="картинка-ideogram", model=chosen_model)
        body = "Нарисовала Ideogram."
        update_agent_message(
            agent_message_id, body=body, status="done",
            props={"provider": "ideogram", "model": chosen_model, "phase": "", "steps": [],
                   "work": {"duration_ms": int((time.monotonic() - started) * 1000)}})
        finished({"user_id": user_id, "message_id": agent_message_id, "payload": {"userMessageId": run_id}}, "done", body)
    except Exception as exc:  # noqa: BLE001 — ошибка рисования должна дойти до человека, а не потеряться в потоке
        message = str(exc).strip()[:800] or "Ideogram не смог нарисовать картинку"
        if not isinstance(exc, (ideo.IdeogramError, images.ImageError)):
            log.exception("ideogram run %s failed: %s", run_id, exc)
        try:
            update_agent_message(
                agent_message_id, body=message, status="failed",
                props={"provider": "ideogram", "model": chosen_model, "failed": True, "phase": "", "steps": [],
                       "work": {"duration_ms": int((time.monotonic() - started) * 1000)}})
            finished({"user_id": user_id, "message_id": agent_message_id, "payload": {"userMessageId": run_id}}, "failed", message)
        except Exception:  # noqa: BLE001
            log.exception("ideogram failure bookkeeping failed: %s", run_id)


def _mark_done(run_id: str, *, error: str = "", image_id: str = "") -> None:
    db.conn.execute_query(
        "UPDATE core_messages SET props = jsonb_set(props, '{studioRun,doneAt}', to_jsonb(now()::text)) "
        "|| jsonb_build_object('studioResult', jsonb_build_object('error', %s::text, 'imageId', %s::text)) WHERE id = %s",
        (error[:500], image_id, run_id))


def pending_runs(user_id: str) -> list[dict]:
    """Запуски студии, которые ещё рисуются (за последний час) — чтобы после перезагрузки страницы не терялся «рисует…»."""
    rows = db.conn.fetch_all(
        "SELECT id, props, created_at FROM core_messages WHERE user_id = %s AND role = 'user' AND props ? 'studioRun' "
        "AND NOT (props->'studioRun' ? 'doneAt') AND created_at > now() - make_interval(mins => %s) ORDER BY created_at DESC LIMIT 10",
        (user_id, RUN_TTL_MIN)) or []
    return [{"runId": r["id"], "prompt": (r["props"].get("studioRun") or {}).get("prompt") or "", "agent": (r["props"].get("studioRun") or {}).get("agent") or "",
             "startedAt": r["created_at"].isoformat() if r.get("created_at") else None} for r in rows]


# ── история запусков: каждый запуск — блок «запрос → работа агента → результат» ──
# Студия показывает не только картинку, но и весь ход: что просили, какая модель и
# нагрузка, какие референсы и метки, что агент думал и делал. Источник — сообщения
# чата «Студия: картинки»: user-сообщение с props.studioRun и ответ агента.

RUN_HISTORY_LIMIT = 50


def _clip(value: Any, limit: int) -> str:
    return str(value or "")[:limit]


def _agent_view(row: dict) -> dict:
    props = row.get("props") or {}
    steps = []
    for step in (props.get("steps") or [])[-40:]:
        if not isinstance(step, dict):
            continue
        steps.append({k: (_clip(v, 3000) if isinstance(v, str) else v) for k, v in step.items()
                      if k in ("kind", "name", "hint", "input", "output", "is_error", "ms", "text")})
    return {
        "id": row["id"], "body": _clip(row.get("body"), 20000), "status": row.get("status") or "done",
        "reasoning": [_clip(x, 4000) for x in (props.get("reasoning") or [])][-20:],
        "steps": steps, "work": props.get("work") or {}, "phase": _clip(props.get("phase"), 300),
        "failed": bool(props.get("failed")), "model": _clip(props.get("model"), 80), "effort": _clip(props.get("effort"), 20),
    }


def _run_status(run: dict, result: dict, image: Optional[dict], agent: Optional[dict]) -> str:
    if image:
        return "done"
    if result.get("error") or (agent or {}).get("status") in ("failed", "cancelled"):
        return "failed"
    if run.get("doneAt"):
        return "failed"
    return "working"


def list_runs(user_id: str, *, limit: int = RUN_HISTORY_LIMIT) -> list[dict]:
    """Последние запуски студии: запрос, настройки, ход агента, результат. Новые — первыми."""
    if not ready():
        return []
    rows = db.conn.fetch_all(
        "SELECT id, thread_id, body, props, status, created_at FROM core_messages "
        "WHERE user_id = %s AND role = 'user' AND props ? 'studioRun' ORDER BY created_at DESC LIMIT %s",
        (user_id, max(1, min(limit, 100)))) or []
    if not rows:
        return []

    runs = [dict(r) for r in rows]
    agent_ids = []
    for row in runs:
        run = (row.get("props") or {}).get("studioRun") or {}
        if run.get("agentMessageId"):
            agent_ids.append(str(run["agentMessageId"]))
    agents: dict[str, dict] = {}
    if agent_ids:
        for got in db.conn.fetch_all(
                "SELECT id, body, props, status, created_at FROM core_messages WHERE id = ANY(%s)", (agent_ids,)) or []:
            agents[str(got["id"])] = dict(got)

    image_ids = []
    for row in runs:
        result = (row.get("props") or {}).get("studioResult") or {}
        if result.get("imageId"):
            image_ids.append(str(result["imageId"]))
    images: dict[str, dict] = {}
    if image_ids:
        for got in db.conn.fetch_all(
                "SELECT * FROM studio_images WHERE user_id = %s AND id = ANY(%s)", (user_id, image_ids)) or []:
            images[str(got["id"])] = _image_view(dict(got))

    out = []
    for row in runs:
        props = row.get("props") or {}
        run = props.get("studioRun") or {}
        result = props.get("studioResult") or {}
        agent_row = agents.get(str(run.get("agentMessageId") or ""))
        if agent_row is None:
            # Старые запуски (до agentMessageId): ответ агента — следующее сообщение в том же чате.
            agent_row = db.conn.fetch_one(
                "SELECT id, body, props, status, created_at FROM core_messages "
                "WHERE thread_id = %s AND role = 'agent' AND created_at >= %s ORDER BY created_at ASC LIMIT 1",
                (row["thread_id"], row["created_at"]))
            agent_row = dict(agent_row) if agent_row else None
        agent = _agent_view(agent_row) if agent_row else None
        image = images.get(str(result.get("imageId") or "")) if result.get("imageId") else None
        refs = run.get("refsSnapshot")
        if not isinstance(refs, list):
            refs = list_refs(user_id, list(run.get("refs") or [])) if run.get("refs") else []
        error = _clip(result.get("error"), 800)
        if not error and agent and agent["status"] in ("failed", "cancelled"):
            error = agent["body"] or "Агент завершился с ошибкой"
        out.append({
            "id": row["id"], "threadId": row["thread_id"], "prompt": _clip(run.get("prompt") or row.get("body"), 4000),
            "aspect": _clip(run.get("aspect"), 8), "agent": _clip(run.get("agent"), 40),
            "agentLabel": _clip(run.get("agentLabel") or run.get("agent"), 80),
            "model": _clip(run.get("model"), 80), "effort": _clip(run.get("effort"), 20),
            "useStyle": bool(run.get("useStyle")), "parentId": run.get("parentId") or None,
            "refs": [{"id": str(r.get("id") or ""), "name": _clip(r.get("name"), 120), "url": _clip(r.get("url"), 800),
                      "kindLabel": _clip(r.get("kindLabel"), 40)} for r in refs if isinstance(r, dict)],
            "agentMessageId": agent["id"] if agent else str(run.get("agentMessageId") or ""),
            "agentMessage": agent, "image": image, "error": error,
            "status": _run_status(run, result, image, agent),
            "createdAt": row["created_at"].isoformat() if row.get("created_at") else None,
            "doneAt": run.get("doneAt") or None,
        })
    return out


def finished(job: dict, kind: str, body: str) -> None:
    """Ответ агента закончился (core_agents/node.py). Если это запуск студии — картинку в галерею, человеку событие studio_ready."""
    from app.core.realtime import sse_manager

    payload = job.get("payload") or {}
    run_id = str(payload.get("userMessageId") or "")
    if not run_id.startswith("studio-") or not ready():
        return
    user_msg = db.conn.fetch_one("SELECT props FROM core_messages WHERE id = %s", (run_id,))
    run = ((user_msg or {}).get("props") or {}).get("studioRun")
    if not run or run.get("doneAt"):
        return
    user_id = job["user_id"]
    agent_msg = db.conn.fetch_one("SELECT props FROM core_messages WHERE id = %s", (job.get("message_id"),))
    files = [f for f in ((agent_msg or {}).get("props") or {}).get("attachments") or [] if str(f.get("type") or "").startswith("image/") and f.get("url")]
    saved = None
    for f in files[-1:]:  # просили одну — берём последнюю (агенты иногда сначала отдают черновик)
        existing = db.conn.fetch_one("SELECT id FROM studio_images WHERE user_id = %s AND url = %s", (user_id, f["url"]))
        if existing:  # растровую картинку агента галерея уже записала как «из чата» — переписываем в запуск студии
            row = db.conn.fetch_one(
                "UPDATE studio_images SET source = 'studio', prompt = %s, aspect = %s, refs = %s, parent_id = %s, model = %s WHERE id = %s RETURNING *",
                (run.get("prompt") or "", run.get("aspect") or "", list(run.get("refs") or []), run.get("parentId"),
                 run.get("model") or run.get("agent") or "", existing["id"]))
            saved = _image_view(dict(row)) if row else None
        else:
            saved = record_image(user_id, {**f, "model": run.get("model") or run.get("agent") or ""}, prompt=run.get("prompt") or "", aspect=run.get("aspect") or "",
                                 refs=list(run.get("refs") or []), parent_id=run.get("parentId"))
    if saved and run.get("refs"):
        db.conn.execute_query("UPDATE studio_refs SET uses = uses + 1 WHERE user_id = %s AND id = ANY(%s)", (user_id, list(run["refs"])))
    error = "" if saved else (body.strip()[:400] if kind == "failed" and body else "Агент закончил, но картинку не отдал. Откройте чат «Студия: картинки» в «Ядре» — там видно почему.")
    _mark_done(run_id, error=error, image_id=(saved or {}).get("id") or "")
    sse_manager.push(user_id, {"type": "studio_ready", "runId": run_id, "image": saved, "error": error, "note": body.strip()[:300] if saved else ""})


# ── маршруты ─────────────────────────────────────────────────────────────────

class GenerateBody(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    agent: str = Field(default="", max_length=80)
    aspect: str = Field(default="", max_length=8)
    refs: list[str] = Field(default_factory=list, max_length=MAX_REFS_PER_RUN)
    imageRefs: list[str] = Field(default_factory=list, max_length=MAX_REFS_PER_RUN)
    parentId: Optional[str] = Field(default=None, max_length=64)
    useStyle: bool = False
    effort: str = Field(default="", max_length=10)
    threadId: Optional[str] = Field(default=None, max_length=64)


class ImagePatch(BaseModel):
    rating: Optional[int] = Field(default=None, ge=-1, le=1)
    reason: Optional[str] = Field(default=None, max_length=400)
    favorite: Optional[bool] = None
    note: Optional[str] = Field(default=None, max_length=600)
    tags: Optional[list[str]] = Field(default=None, max_length=10)
    name: Optional[str] = Field(default=None, max_length=200)
    marks: Optional[list[dict]] = Field(default=None, max_length=MAX_MARKS)


class UploadBody(BaseModel):
    key: str = Field(max_length=200)
    name: str = Field(default="", max_length=200)


class RefBody(BaseModel):
    name: str = Field(default="", max_length=120)
    kind: str = Field(default="style", max_length=20)
    note: str = Field(default="", max_length=600)
    key: Optional[str] = Field(default=None, max_length=200)
    keys: list[str] = Field(default_factory=list, max_length=MAX_REF_IMAGES)
    imageId: Optional[str] = Field(default=None, max_length=64)
    tags: list[str] = Field(default_factory=list, max_length=10)


class RefImageBody(BaseModel):
    key: Optional[str] = Field(default=None, max_length=200)
    imageId: Optional[str] = Field(default=None, max_length=64)


class RefPatch(BaseModel):
    name: Optional[str] = Field(default=None, max_length=120)
    kind: Optional[str] = Field(default=None, max_length=20)
    note: Optional[str] = Field(default=None, max_length=600)
    tags: Optional[list[str]] = Field(default=None, max_length=10)


class BoardBody(BaseModel):
    board: dict = Field(default_factory=dict)


class BoardCreateBody(BaseModel):
    title: str = Field(default="", max_length=120)
    board: Optional[dict] = None


class BoardSaveBody(BaseModel):
    expectedUpdatedAt: Optional[str] = Field(default=None, max_length=40)
    board: dict = Field(default_factory=dict)
    title: Optional[str] = Field(default=None, max_length=120)


class BoardRenameBody(BaseModel):
    title: str = Field(default="", max_length=120)


def _tags(items: list[str]) -> list[str]:
    return [t.strip().lower()[:30] for t in items if str(t).strip()][:10]


@router.get("/api/studio")
def get_studio(me: Identity = Depends(current_identity)):
    _guard(me)
    from app.modules.core_agents import images

    agents = image_agents(me.user_id)
    thread = db.conn.fetch_one(
        "SELECT thread_id FROM core_messages WHERE user_id = %s AND role = 'user' AND props ? 'studioRun' "
        "ORDER BY created_at DESC LIMIT 1", (me.user_id,))
    return {"images": list_images(me.user_id), "refs": list_refs(me.user_id), "insights": insights(me.user_id),
            "agents": agents, "pending": pending_runs(me.user_id), "hasKey": bool(agents), "runs": list_runs(me.user_id),
            "threadId": str(thread["thread_id"]) if thread else "", "kinds": KINDS, "aspects": sorted(images.ASPECTS), "model": ""}


@router.get("/api/studio/board")
def get_board(me: Identity = Depends(current_identity)):
    """Раскладка активной доски: старый адрес, чтобы не ломать уже открытые клиенты."""
    _guard(me)
    if not board_ready():
        return {"board": None, "stored": False}
    state = _read_state(me)
    doc = next((d for d in state["docs"] if d["id"] == state["activeId"]), state["docs"][0])
    return {"board": doc["board"], "stored": True, "updatedAt": doc["updatedAt"],
            "boardId": doc["id"], "title": doc["title"]}


@router.put("/api/studio/board")
def put_board(body: BoardBody, me: Identity = Depends(current_identity)):
    """Сохранить активную доску (старый адрес; новые клиенты пишут в конкретную)."""
    _guard(me)
    board = clean_board(body.board)
    if not board_ready():
        return {"ok": True, "stored": False}
    with _edit_state(me) as state:
        doc = next((d for d in state["docs"] if d["id"] == state["activeId"]), state["docs"][0])
        doc["board"] = board
        doc["updatedAt"] = _now_iso()
    return {"ok": True, "stored": True, "boardId": doc["id"]}


@router.get("/api/studio/boards")
def get_boards(me: Identity = Depends(current_identity)):
    """Список досок: название, размер и когда последний раз менялась."""
    _guard(me)
    if not board_ready():
        return {"boards": [], "activeId": "", "stored": False}
    state = _read_state(me)
    boards = sorted((_doc_meta(doc) for doc in state["docs"]), key=lambda b: b["updatedAt"], reverse=True)
    return {"boards": boards, "activeId": state["activeId"], "primaryId": state["primaryId"], "stored": True}


@router.post("/api/studio/boards", status_code=201)
def create_board(body: BoardCreateBody, me: Identity = Depends(current_identity)):
    """Новая доска; можно сразу передать раскладку — так делает «Дублировать»."""
    _guard(me)
    if not board_ready():
        raise HTTPException(status_code=503, detail="Доски ещё не готовы: администратору нужно обновить схему базы")
    board = clean_board(body.board) if body.board is not None else _empty_board()
    with _edit_state(me) as state:
        if len(state["docs"]) >= MAX_BOARDS:
            raise HTTPException(status_code=400, detail=f"Больше {MAX_BOARDS} досок не помещается — удалите старые")
        doc = _new_doc(_unique_title(state["docs"], _clean_title(body.title, "Новая доска")), board)
        state["docs"].insert(0, doc)
        state["activeId"] = doc["id"]
    return {"id": doc["id"], "title": doc["title"], "board": doc["board"],
            "createdAt": doc["createdAt"], "updatedAt": doc["updatedAt"]}


@router.get("/api/studio/boards/{board_id}")
def get_board_doc(board_id: str, me: Identity = Depends(current_identity)):
    _guard(me)
    if not board_ready():
        raise HTTPException(status_code=503, detail="Доски ещё не готовы")
    state = _read_state(me)
    doc = _find_doc(state, board_id)
    return {"id": doc["id"], "title": doc["title"], "board": doc["board"],
            "createdAt": doc["createdAt"], "updatedAt": doc["updatedAt"]}


@router.put("/api/studio/boards/{board_id}")
def save_board_doc(board_id: str, body: BoardSaveBody, me: Identity = Depends(current_identity)):
    _guard(me)
    if not board_ready():
        raise HTTPException(status_code=503, detail="Доски ещё не готовы")
    board = clean_board(body.board)
    with _edit_state(me) as state:
        doc = _find_doc(state, board_id)
        if body.expectedUpdatedAt is not None and doc["updatedAt"] != body.expectedUpdatedAt:
            raise HTTPException(status_code=409, detail="В другом окне уже сохранена новая версия доски")
        doc["board"] = board
        if body.title is not None:
            doc["title"] = _clean_title(body.title, doc["title"])
        doc["updatedAt"] = _now_iso()
        state["activeId"] = board_id
    return {"ok": True, "title": doc["title"], "updatedAt": doc["updatedAt"]}


@router.patch("/api/studio/boards/{board_id}")
def rename_board(board_id: str, body: BoardRenameBody, me: Identity = Depends(current_identity)):
    _guard(me)
    if not board_ready():
        raise HTTPException(status_code=503, detail="Доски ещё не готовы")
    with _edit_state(me) as state:
        doc = _find_doc(state, board_id)
        doc["title"] = _clean_title(body.title, doc["title"])
    return _doc_meta(doc)


@router.delete("/api/studio/boards/{board_id}")
def delete_board(board_id: str, me: Identity = Depends(current_identity)):
    _guard(me)
    if not board_ready():
        raise HTTPException(status_code=503, detail="Доски ещё не готовы")
    with _edit_state(me) as state:
        _find_doc(state, board_id)
        if len(state["docs"]) <= 1:
            raise HTTPException(status_code=400, detail="Нельзя удалить последнюю доску")
        state["docs"] = [doc for doc in state["docs"] if doc["id"] != board_id]
        if state["primaryId"] == board_id:
            state["primaryId"] = state["docs"][0]["id"]
        if state["activeId"] == board_id:
            state["activeId"] = state["docs"][0]["id"]
    return {"ok": True, "activeId": state["activeId"]}


@router.get("/api/studio/runs")
def get_runs(me: Identity = Depends(current_identity)):
    """История запусков студии для ленты и живой сверки после пропущенного события."""
    _guard(me)
    thread = db.conn.fetch_one(
        "SELECT thread_id FROM core_messages WHERE user_id = %s AND role = 'user' AND props ? 'studioRun' "
        "ORDER BY created_at DESC LIMIT 1", (me.user_id,))
    return {"runs": list_runs(me.user_id), "threadId": str(thread["thread_id"]) if thread else ""}


@router.post("/api/studio/generate")
async def generate(body: GenerateBody, me: Identity = Depends(current_identity)):
    _guard(me)
    if not limiter.allow(f"studio:{me.user_id}", 20, 60):
        raise HTTPException(status_code=429, detail="Слишком часто — подождите минуту")
    try:
        return await run_in_threadpool(make, me.user_id, body.prompt, agent=body.agent, aspect=body.aspect, ref_ids=body.refs,
                                       image_ref_ids=body.imageRefs, parent_id=body.parentId, use_style=body.useStyle,
                                       effort=body.effort, thread_id=body.threadId)
    except StudioError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from None


def _own_image(image_id: str, me: Identity) -> dict:
    row = db.conn.fetch_one("SELECT * FROM studio_images WHERE id = %s AND user_id = %s", (image_id, me.user_id))
    if not row:
        raise HTTPException(status_code=404, detail="Картинка не найдена")
    return dict(row)


@router.patch("/api/studio/images/{image_id}")
def patch_image(image_id: str, body: ImagePatch, me: Identity = Depends(current_identity)):
    _guard(me)
    row = _own_image(image_id, me)
    sets, params = [], []
    if body.rating is not None:
        sets.append("rating = %s")
        params.append(body.rating)
        if body.rating >= 0 and body.reason is None:
            sets.append("reason = ''")
    if body.reason is not None:
        sets.append("reason = %s")
        params.append(body.reason.strip())
    for field, value in (("favorite", body.favorite), ("note", body.note.strip() if body.note is not None else None),
                         ("name", body.name.strip() if body.name is not None else None)):
        if value is not None:
            sets.append(f"{field} = %s")
            params.append(value)
    if body.tags is not None:
        sets.append("tags = %s")
        params.append(_tags(body.tags))
    if body.marks is not None:
        from app.core.db.connection import PSYCOPG_VERSION, Json, RealDictCursor

        sets.append("marks = %s")
        params.append(Json(clean_marks(body.marks)))
    if not sets:
        return {"image": _image_view(row)}
    updated = db.conn.fetch_one(f"UPDATE studio_images SET {', '.join(sets)} WHERE id = %s RETURNING *", (*params, image_id))
    if body.rating is not None and (body.rating != int(row["rating"] or 0) or (body.reason or "").strip() != (row["reason"] or "")):
        _learn(me.user_id, _image_view(dict(updated)), body.rating, (body.reason or "").strip())
    elif body.favorite and not row["favorite"]:
        _learn(me.user_id, _image_view(dict(updated)), 1, "")
    return {"image": _image_view(dict(updated)), "insights": insights(me.user_id)}


@router.post("/api/studio/uploads", status_code=201)
def upload_photo(body: UploadBody, me: Identity = Depends(current_identity)):
    """Своё фото для правки: загруженный файл (/api/upload) становится картинкой галереи — её можно разметить и править.
    Так редактируют готовое фото, а не рисуют «со слов»."""
    _guard(me)
    upload = _upload_name(body.key)
    ext = upload.rsplit(".", 1)[-1].lower() if "." in upload else ""
    if ext not in ("png", "jpg", "jpeg", "webp", "gif"):
        raise HTTPException(status_code=400, detail="Нужна картинка: PNG, JPEG, WebP или GIF")
    mime = {"jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif"}.get(ext, "image/png")
    saved = record_image(me.user_id, {"name": body.name or upload, "url": f"/api/uploads/{upload}", "key": f"uploads/{upload}", "type": mime, "model": ""},
                         prompt="", source="upload")
    if not saved:
        raise HTTPException(status_code=500, detail="Не удалось добавить фото")
    return {"image": saved}


@router.delete("/api/studio/images/{image_id}")
def delete_image(image_id: str, me: Identity = Depends(current_identity)):
    _guard(me)
    _own_image(image_id, me)
    db.conn.execute_query("DELETE FROM studio_images WHERE id = %s AND user_id = %s", (image_id, me.user_id))
    return {"ok": True}


def _upload_name(key: str) -> str:
    from pathlib import Path

    from app.core.storage import is_upload_name

    name = Path(key or "").name
    if not is_upload_name(name):
        raise HTTPException(status_code=400, detail="Файл не из загрузок Шара")
    return name


def _ref_images_ready() -> bool:
    try:
        from app.modules.workspace import store as ws_store

        return ws_store.column_ready("studio_refs", "images")
    except Exception:  # noqa: BLE001
        return False


def _ref_image_from_key(key: str) -> dict:
    upload = _upload_name(key)
    return {"url": f"/api/uploads/{upload}", "key": f"uploads/{upload}", "mime": "image/png", "size": 0}


def _ref_image_from_image(image: dict) -> dict:
    return {"url": image["url"], "key": image.get("upload_key") or "", "mime": image.get("mime") or "image/png",
            "size": int(image.get("size") or 0)}


@router.post("/api/studio/refs", status_code=201)
def add_ref(body: RefBody, me: Identity = Depends(current_identity)):
    _guard(me)
    kind = body.kind if body.kind in KINDS else "other"
    images: list[dict] = []
    name = body.name.strip()
    if body.keys:
        for key in list(dict.fromkeys(body.keys))[:MAX_REF_IMAGES]:
            images.append(_ref_image_from_key(key))
        name = name or "Референс"
    elif body.imageId:
        image = _own_image(body.imageId, me)
        images = [_ref_image_from_image(image)]
        name = name or _snip(image["prompt"], 60) or "Референс"
    elif body.key:
        images = [_ref_image_from_key(body.key)]
        name = name or "Референс"
    else:
        raise HTTPException(status_code=400, detail="Нужна картинка: загрузите файл или возьмите из галереи")
    ready = _ref_images_ready()
    if len(images) > 1 and not ready:
        raise HTTPException(status_code=503, detail="Несколько картинок в референсе появятся после обновления схемы")
    if db.conn.fetch_one("SELECT count(*)::int AS n FROM studio_refs WHERE user_id = %s", (me.user_id,))["n"] >= 200:
        raise HTTPException(status_code=409, detail="Референсов слишком много — удалите ненужные")
    cover = images[0]
    params = (uuid.uuid4().hex, me.user_id, name[:120], kind, body.note.strip(), cover["url"], cover["key"],
              cover["mime"], int(cover["size"] or 0), _tags(body.tags))
    if ready:
        row = db.conn.fetch_one(
            "INSERT INTO studio_refs (id, user_id, name, kind, note, url, upload_key, mime, size, tags, images) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *", (*params, Json(images)))
    else:
        row = db.conn.fetch_one(
            "INSERT INTO studio_refs (id, user_id, name, kind, note, url, upload_key, mime, size, tags) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *", params)
    return {"ref": _ref_view(dict(row))}


@router.post("/api/studio/refs/{ref_id}/images", status_code=201)
def add_ref_image(ref_id: str, body: RefImageBody, me: Identity = Depends(current_identity)):
    _guard(me)
    if not _ref_images_ready():
        raise HTTPException(status_code=503, detail="Несколько картинок в референсе появятся после обновления схемы")
    row = db.conn.fetch_one("SELECT * FROM studio_refs WHERE id = %s AND user_id = %s", (ref_id, me.user_id))
    if not row:
        raise HTTPException(status_code=404, detail="Референс не найден")
    if body.imageId:
        image = _ref_image_from_image(_own_image(body.imageId, me))
    elif body.key:
        image = _ref_image_from_key(body.key)
    else:
        raise HTTPException(status_code=400, detail="Нужна картинка")
    images = _ref_images_raw(dict(row))
    if len(images) >= MAX_REF_IMAGES:
        raise HTTPException(status_code=400, detail=f"В референсе не больше {MAX_REF_IMAGES} картинок")
    images.append(image)
    updated = db.conn.fetch_one("UPDATE studio_refs SET images = %s WHERE id = %s AND user_id = %s RETURNING *",
                                (Json(images), ref_id, me.user_id))
    return {"ref": _ref_view(dict(updated))}


@router.delete("/api/studio/refs/{ref_id}/images/{index}")
def delete_ref_image(ref_id: str, index: int, me: Identity = Depends(current_identity)):
    _guard(me)
    if not _ref_images_ready():
        raise HTTPException(status_code=503, detail="Несколько картинок в референсе появятся после обновления схемы")
    row = db.conn.fetch_one("SELECT * FROM studio_refs WHERE id = %s AND user_id = %s", (ref_id, me.user_id))
    if not row:
        raise HTTPException(status_code=404, detail="Референс не найден")
    images = _ref_images_raw(dict(row))
    if index < 0 or index >= len(images):
        raise HTTPException(status_code=404, detail="Картинка не найдена")
    if len(images) <= 1:
        raise HTTPException(status_code=400, detail="У референса должна остаться хотя бы одна картинка")
    images.pop(index)
    cover = images[0]
    updated = db.conn.fetch_one(
        "UPDATE studio_refs SET images = %s, url = %s, upload_key = %s, mime = %s, size = %s "
        "WHERE id = %s AND user_id = %s RETURNING *",
        (Json(images), cover["url"], cover["key"], cover["mime"], int(cover["size"] or 0), ref_id, me.user_id))
    return {"ref": _ref_view(dict(updated))}


@router.patch("/api/studio/refs/{ref_id}")
def patch_ref(ref_id: str, body: RefPatch, me: Identity = Depends(current_identity)):
    _guard(me)
    sets, params = [], []
    for field, value in (("name", body.name.strip() if body.name is not None else None), ("note", body.note.strip() if body.note is not None else None),
                         ("kind", (body.kind if body.kind in KINDS else "other") if body.kind is not None else None)):
        if value is not None:
            sets.append(f"{field} = %s")
            params.append(value)
    if body.tags is not None:
        sets.append("tags = %s")
        params.append(_tags(body.tags))
    if not sets:
        raise HTTPException(status_code=400, detail="Нечего менять")
    row = db.conn.fetch_one(f"UPDATE studio_refs SET {', '.join(sets)} WHERE id = %s AND user_id = %s RETURNING *", (*params, ref_id, me.user_id))
    if not row:
        raise HTTPException(status_code=404, detail="Референс не найден")
    return {"ref": _ref_view(dict(row))}


@router.delete("/api/studio/refs/{ref_id}")
def delete_ref(ref_id: str, me: Identity = Depends(current_identity)):
    _guard(me)
    if not db.conn.fetch_one("DELETE FROM studio_refs WHERE id = %s AND user_id = %s RETURNING id", (ref_id, me.user_id)):
        raise HTTPException(status_code=404, detail="Референс не найден")
    return {"ok": True}
