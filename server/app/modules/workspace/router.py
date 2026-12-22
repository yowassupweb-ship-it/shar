"""Заметки, документы, таблицы и презентации: список, правка, доступ, ссылки.

  GET    /api/workspace/items?kind=&q=&templates=      список (без содержимого)
  POST   /api/workspace/items                          создать {kind, title?, content?, meta?, templateId?}
  GET    /api/workspace/items/{id}                     целиком
  PATCH  /api/workspace/items/{id}                     {title?, content?, meta?, pinned?, isTemplate?, accessLevel?, accessMode?, baseUpdatedAt?, live?}
  GET    /api/workspace/items/{id}/live?epoch=&since=  правки совместной правки после версии since (live.py)
  DELETE /api/workspace/items/{id}                     в корзину: автор, владелец папки, право «перемещение» на папку
  GET    /api/workspace/trash                          корзина: удалённое мной, моё и из моих папок (TRASH_DAYS дней)
  POST   /api/workspace/trash/{id}/restore             вернуть на прежнее место
  DELETE /api/workspace/trash/{id}                     стереть навсегда: автор или владелец папки
  GET    /api/workspace/items/{id}/shares              кому выдано: поимённо и отделам
  PUT    /api/workspace/items/{id}/shares              {userId | departmentId, role: "view"|"edit"|null}
                                                       (право «перемещение» — только у папок: folders.py)
  GET    /api/workspace/items/{id}/links               ссылки без входа
  POST   /api/workspace/items/{id}/links               {mode, regenerate?}
  DELETE /api/workspace/items/{id}/links/{mode}        отозвать

  POST   /api/workspace/items/{id}/presence            {state: join|beat|leave, editing}: кто сейчас в материале
  GET    /api/workspace/items/{id}/versions            история версий
  GET    /api/workspace/items/{id}/versions/{vid}      содержимое версии
  POST   /api/workspace/items/{id}/versions            {label?}: сохранить версию сейчас
  POST   /api/workspace/items/{id}/versions/{vid}/restore   вернуть версию (текущее состояние тоже остаётся в истории)

  GET|PATCH /api/share/workspace/{token}               то же по ссылке, без входа (public.py)
"""

from __future__ import annotations

from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.core.db import db
from app.core.security import Identity, current_identity
from app.modules.workspace import comments as cm
from app.modules.workspace import live, notify as share_notify, store, table_repair
from app.modules.workspace.store import WorkspaceError, ACCESS_LEVELS, ACCESS_MODES, KINDS

router = APIRouter()


def _raise(exc: WorkspaceError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=exc.message)


class ItemCreate(BaseModel):
    kind: Literal["note", "table", "document", "presentation"]
    title: str = ""
    content: str = ""
    meta: Optional[dict[str, Any]] = None
    templateId: Optional[str] = None


class LiveMark(BaseModel):
    epoch: str
    rev: int


class ItemPatch(BaseModel):
    title: Optional[str] = None
    content: Optional[str] = None
    meta: Optional[dict[str, Any]] = None
    pinned: Optional[bool] = None
    isTemplate: Optional[bool] = None
    accessLevel: Optional[str] = None
    accessMode: Optional[str] = None
    shareAllowed: Optional[bool] = None
    baseUpdatedAt: Optional[str] = None
    # Сохранение от живого редактора (документ, таблица): содержимое соответствует версии rev журнала правок.
    live: Optional[LiveMark] = None


class ShareBody(BaseModel):
    userId: Optional[str] = None
    departmentId: Optional[str] = None
    role: Optional[Literal["view", "edit"]] = None
    # Новый интерфейс сам не пишет личное сообщение (это делает сервер). Старые клиенты
    # присылают запрос без флага и после ответа шлют сообщение сами — им не дублируем.
    deliverDm: bool = False


class PresenceBody(BaseModel):
    state: Literal["join", "beat", "leave"] = "beat"
    editing: bool = False


class VersionBody(BaseModel):
    label: str = ""


class LinkBody(BaseModel):
    mode: Literal["view", "edit"]
    regenerate: bool = False


@router.get("/api/workspace/items")
def list_items(kind: Optional[str] = None, q: str = "", templates: bool = False, limit: int = 300,
               scope: Literal["all", "title", "text"] = "all", me: Identity = Depends(current_identity)):
    if kind is not None and kind not in KINDS:
        raise HTTPException(status_code=400, detail="Неизвестный вид материала")
    store.purge_trash()  # не чаще раза в 10 минут: стирает пролежавшее в корзине дольше срока
    where = [store.visible_sql("i")]
    params: list[Any] = store.visible_params(me.user_id)
    if kind:
        where.append("i.kind = %s")
        params.append(kind)
    if templates:
        where.append("i.is_template")
    # Поиск: все слова в любом порядке и форме, совпадение в названии выше, кусок текста — у совпадения (store.search_sql).
    match, match_params, rank, rank_params, hit, hit_params, flags, flags_params = store.search_sql(q, scope=scope)
    if match:
        where.append(match)
        params += match_params
    depts = params[2]  # visible_params уже посчитал отделы смотрящего…
    shared_ids = params[3]  # …и открытые ему чужие папки
    folder_roles = store.shared_folder_roles(me.user_id, depts) if shared_ids else {}
    params.append(max(1, min(limit, 1000)))
    # Ручной порядок вне папок — когда его таблица уже есть в базе (на проде схему применяют вручную).
    root_order = store.table_ready("workspace_item_root_order")
    root_select = "ro.position AS root_position" if root_order else "NULL::float AS root_position"
    root_join = "LEFT JOIN workspace_item_root_order ro ON ro.item_id = i.id AND ro.user_id = %s " if root_order else ""
    # Новое (мне открыли доступ, а я ещё не открывал) — первым, выше закреплённого.
    order = f"{rank} DESC, i.updated_at DESC" if match else "is_new DESC, i.pinned DESC, i.updated_at DESC"
    rows = db.conn.fetch_all(
        f"SELECT {store.LIST_COLUMNS}, {store.is_new_sql('i')} AS is_new, {hit} AS hit, {flags}, "
        # Своя раскладка; нет её — место в открытой мне папке владельца (общая раскладка у всех, кому открыта).
        "COALESCE(f.folder_id, CASE WHEN ofo.folder_id = ANY(%s) THEN ofo.folder_id END)::text AS folder_id, "
        "CASE WHEN f.folder_id IS NOT NULL THEN f.position ELSE ofo.position END AS folder_position, "
        f"ofo.folder_id AS owner_folder_id, ofo.folder_owner AS owner_folder_owner, {root_select} "
        f"FROM workspace_items i LEFT JOIN workspace_item_folder f ON f.item_id = i.id AND f.user_id = %s "
        f"{store.owner_place_join('i')}{root_join}"
        f"WHERE {' AND '.join(where)} ORDER BY {order} LIMIT %s",
        tuple(store.is_new_params(me.user_id, depts) + hit_params + flags_params + [shared_ids, me.user_id]
              + ([me.user_id] if root_order else []) + params[:-1] + (rank_params if match else []) + params[-1:]),
    ) or []
    owner_ids = sorted({str(r["owner_id"]) for r in rows})
    owners = {str(u["id"]): u for u in (db.conn.fetch_all("SELECT id, name, username FROM users WHERE id = ANY(%s)", (owner_ids,)) or [])} if owner_ids else {}
    # Кто сейчас в материале — аватарки на строке списка (себя не показываем).
    present_now = store.viewers_many([str(r["id"]) for r in rows], exclude=me.user_id)
    # Чужие материалы: кто и как ими поделился — одним запросом на список, а не по два на строку.
    roles = store.share_roles([r["id"] for r in rows if str(r["owner_id"]) != me.user_id], me.user_id, depts)
    # Комментарии на строке: значок с числом открытых веток, яркий — если на какую-то ещё не ответили.
    from app.modules.workspace import comments as ws_comments

    talk = ws_comments.summary_many([r["id"] for r in rows if r.get("kind") in ("document", "spreadsheet", "presentation")])
    return {"items": [{**store.present(row, me.user_id, depts=depts, owners=owners, folder_roles=folder_roles, roles=roles.get(str(row["id"]))),
                       "viewers": present_now.get(str(row["id"]), []),
                       **({"comments": talk[str(row["id"])]} if str(row["id"]) in talk else {}),
                       **({"matchedIn": [name for name, column in (("title", "title_hit"), ("text", "text_hit")) if row.get(column)]}
                          if match else {}),
                       **({"snippet": store.search_snippet(row.get("hit"), row.get("snippet") or "")} if match and row.get("hit") else {})}
                      for row in rows]}


class PresenceListBody(BaseModel):
    ids: list[str] = Field(max_length=1000)


@router.get("/api/workspace/notes/recent")
def recent_notes(q: str = "", limit: int = 200, me: Identity = Depends(current_identity)):
    """Заметки Шара для выбора на доске студии: сначала недавно открытые, с поиском."""
    where = [store.visible_sql("i"), "i.kind = 'note'"]
    params: list[Any] = [me.user_id, *store.visible_params(me.user_id)]
    if q.strip():
        where.append("(i.title ILIKE %s OR i.content ILIKE %s)")
        needle = f"%{q.strip()[:80]}%"
        params += [needle, needle]
    rows = db.conn.fetch_all(
        f"""SELECT i.id::text AS id, i.title, i.updated_at::text AS updated_at,
                   v.seen_at::text AS seen_at, left(coalesce(i.content, ''), 280) AS snippet
            FROM workspace_items i
            LEFT JOIN workspace_item_seen v ON v.item_id = i.id AND v.user_id = %s
            WHERE {' AND '.join(where)}
            ORDER BY COALESCE(v.seen_at, i.updated_at) DESC
            LIMIT %s""",
        (*params, max(1, min(limit, 300))),
    ) or []
    return {"notes": [{"id": r["id"], "title": (r["title"] or "").strip() or "Без заголовка",
                       "snippet": " ".join((r.get("snippet") or "").split())[:220],
                       "updatedAt": r.get("updated_at"), "seenAt": r.get("seen_at")} for r in rows]}


@router.post("/api/workspace/presence")
def presence_for_list(body: PresenceListBody, me: Identity = Depends(current_identity)):
    """Кто сейчас в материалах списка — для периодического обновления аватарок (присутствие истекает без события)."""
    ids = [i for i in body.ids if str(i).isdigit()]
    if not ids:
        return {"viewers": {}}
    visible = db.conn.fetch_all(
        f"SELECT i.id::text AS id FROM workspace_items i WHERE i.id = ANY(%s) AND {store.visible_sql('i')}",
        (list(map(int, ids)), *store.visible_params(me.user_id)),
    ) or []
    return {"viewers": store.viewers_many([r["id"] for r in visible], exclude=me.user_id)}


@router.post("/api/workspace/items", status_code=201)
def create_item(body: ItemCreate, me: Identity = Depends(current_identity)):
    content = body.content
    title = body.title.strip()[:200]
    meta = store.clean_meta(body.kind, body.meta)
    if body.templateId:
        # Новая презентация из шаблона: берёт его содержимое, название и размер колоды.
        source = store.get_visible(body.templateId, me.user_id) if store.get_row(body.templateId) else None
        if source is None or source["kind"] != body.kind:
            raise HTTPException(status_code=404, detail="Шаблон не найден")
        content = content or source["content"]
        title = title or source["title"]
    try:
        store.validate_content(body.kind, content)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    title = store.unique_title(body.kind, title, me.user_id)  # «Новая таблица (1)» вместо второй «Новой таблицы»
    return {"item": _insert(body.kind, title, content, meta, me.user_id)}


def _insert(kind: str, title: str, content: str, meta: dict, owner_id: str) -> dict:
    """Записать новый материал (содержимое — в базу или S3) и отдать его как в списке, с содержимым."""
    row = db.conn.fetch_one(
        """INSERT INTO workspace_items (kind, title, text_content, meta, owner_id)
           VALUES (%s, %s, %s, %s, %s) RETURNING id""",
        (kind, title, store.text_of(kind, content), store.as_json(meta), owner_id),
    )
    item_id = int(row["id"])
    try:
        sets, values, new_key = store.content_sets(item_id, content)
        if store.via_ready() and store.EDIT_VIA.get():
            sets, values = [*sets, "updated_via = %s"], [*values, store.EDIT_VIA.get()]
        db.conn.execute_query(f"UPDATE workspace_items SET {', '.join(sets)} WHERE id = %s", tuple(values + [item_id]))
    except WorkspaceError as exc:
        db.conn.execute_query("DELETE FROM workspace_items WHERE id = %s", (item_id,))
        raise _raise(exc) from exc
    return store.present(store.get_row(str(item_id)), owner_id, with_content=True)


@router.post("/api/workspace/items/{item_id}/copy", status_code=201)
def copy_item(item_id: str, me: Identity = Depends(current_identity)):
    """«Создать копию»: своя копия всего, что видно человеку, — то же содержимое и оформление, имя «… (копия)»
    (занято — с номером). Копия — его собственная; в папку оригинала её кладёт клиент (если туда можно класть)."""
    try:
        row = store.get_visible(item_id, me.user_id)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    kind = row["kind"]
    base = (row.get("title") or "").strip() or store.DEFAULT_TITLES.get(kind, "")
    title = store.unique_title(kind, f"{base} (копия)" if base else "", me.user_id)
    return {"item": _insert(kind, title, row.get("content") or "", store.clean_meta(kind, row.get("meta") or {}), me.user_id)}


@router.get("/api/workspace/items/{item_id}")
def get_item(item_id: str, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id)
        # «Последнее открытие» нужно и для своих заметок: по нему Студия показывает
        # недавние заметки в выборе на доске. На бейдж «Новое» это не влияет.
        store.mark_seen(item_id, me.user_id)
        item = store.present(row, me.user_id, with_content=True)
        joined = live.join(row)
        if joined is not None:
            item["live"] = joined
            live.subscribe(item_id, me.user_id)
        return {"item": item}
    except WorkspaceError as exc:
        raise _raise(exc) from exc


@router.get("/api/workspace/items/{item_id}/live")
def live_ops(item_id: str, epoch: str, since: int, me: Identity = Depends(current_identity)):
    """Догнать журнал совместной правки: правки после версии since (переподключение, свёрнутое окно)."""
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    if row["kind"] not in live.LIVE_KINDS:
        raise HTTPException(status_code=400, detail="Совместная правка — только для документов, таблиц и заметок")
    live.subscribe(item_id, me.user_id)
    return live.catch_up(item_id, epoch, since)


@router.patch("/api/workspace/items/{item_id}")
def patch_item(item_id: str, body: ItemPatch, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        perms = store.permissions(row, me.user_id)
        fields = body.model_dump(exclude_unset=True)
        mark = body.live if "content" in fields and fields["content"] is not None and row["kind"] in live.LIVE_KINDS else None
        fields.pop("live", None)
        if mark is not None:
            live.check_save(item_id, mark.epoch, mark.rev)
        owner_only = {"pinned", "isTemplate", "accessLevel", "accessMode", "shareAllowed"} & fields.keys()
        if owner_only and not perms["isOwner"]:
            raise WorkspaceError(403, "Это может менять только владелец")
        if not perms["canEdit"]:
            raise WorkspaceError(403, "Материал открыт только для просмотра")
        sets: list[str] = []
        params: list[Any] = []
        if "title" in fields and fields["title"] is not None:
            sets.append("title = %s")
            params.append(fields["title"].strip()[:200])
        new_key = ""
        if "content" in fields and fields["content"] is not None:
            store.validate_content(row["kind"], fields["content"])
            if mark is not None and row["kind"] == "table":
                # Текст «с оформлением» клиент (и старые Шар OS) в xlsx не писал — вписываем его из журнала правок.
                fields["content"] = table_repair.repair_saved_table(item_id, fields["content"], mark.epoch, mark.rev)
            content_parts, content_values, new_key = store.content_sets(int(item_id), fields["content"])
            sets += content_parts + ["text_content = %s"]
            params += content_values + [store.text_of(row["kind"], fields["content"])]
            sets.append("updated_by = %s")
            params.append(me.user_id)
            if store.via_ready():
                sets.append("updated_via = %s")
                params.append(store.EDIT_VIA.get())
        if "meta" in fields and fields["meta"] is not None:
            sets.append("meta = %s")
            params.append(store.as_json({**(row["meta"] or {}), **store.clean_meta(row["kind"], fields["meta"])}))
        elif mark is not None:
            sets.append("meta = COALESCE(meta, '{}'::jsonb) || %s")
            params.append(store.as_json({"live": {"epoch": mark.epoch, "rev": mark.rev}}))
        if "pinned" in fields and fields["pinned"] is not None:
            sets.append("pinned = %s")
            params.append(fields["pinned"])
        if "isTemplate" in fields and fields["isTemplate"] is not None:
            sets.append("is_template = %s")
            params.append(fields["isTemplate"])
        if "accessLevel" in fields and fields["accessLevel"] is not None:
            if fields["accessLevel"] not in ACCESS_LEVELS:
                raise WorkspaceError(400, "Неизвестный уровень доступа")
            sets.append("access_level = %s")
            params.append(fields["accessLevel"])
            if fields["accessLevel"] == "all":
                # Открыли всем — для остальных это «новое» с этого момента, а не с даты создания.
                sets.append("shared_all_at = CASE WHEN access_level = 'all' THEN shared_all_at ELSE now() END")
        if "shareAllowed" in fields and fields["shareAllowed"] is not None:
            sets.append("share_allowed = %s")
            params.append(bool(fields["shareAllowed"]))
        if "accessMode" in fields and fields["accessMode"] is not None:
            if fields["accessMode"] not in ACCESS_MODES:
                raise WorkspaceError(400, "Неизвестный режим доступа")
            sets.append("access_mode = %s")
            params.append(fields["accessMode"])
        if not sets:
            return {"item": store.present(row, me.user_id)}
        # Метка времени двигается только от правки текста: закрепление, доступ и метка заметки её не трогают,
        # иначе чужая смена доступа ломала бы сохранение того, кто печатает (baseUpdatedAt).
        if "content" in fields or "title" in fields:
            sets.append("updated_at = now()")
        sql = f"UPDATE workspace_items SET {', '.join(sets)} WHERE id = %s"
        params.append(int(item_id))
        # Живой редактор: правки коллег уже в его содержимом (журнал live.py), конфликтовать нечему — записываем,
        # если в базе не лежит та же или более новая версия. Остальные: пока человек печатал, материал мог записать
        # другой (по ссылке, коллега): тогда 409, решает человек.
        if mark is not None:
            sql += " AND " + live.save_condition()
            params += [mark.epoch, mark.rev]
        elif body.baseUpdatedAt and ("content" in fields):
            sql += " AND updated_at::text = %s"
            params.append(body.baseUpdatedAt)
        updated = db.conn.fetch_one(sql + " RETURNING id", tuple(params))
        taken = False
        if updated and "content" in fields:
            taken = store.snapshot(row, me.user_id, together=mark is not None)  # прежнее содержимое — в историю версий
        if new_key:
            store.finish_content(new_key, "" if taken else (row.get("content_key") or ""), saved=bool(updated))
        if not updated and mark is not None:
            # Эту версию (или новее) уже сохранил коллега — у всех одно и то же содержимое.
            return {"item": store.present(store.get_row(item_id, full=False), me.user_id), "live": "already"}
        if not updated:
            raise WorkspaceError(409, "Материал изменили, пока вы правили")
        if mark is not None:
            live.announce_saved(item_id, mark.epoch, mark.rev)
        elif "content" in fields and row["kind"] in live.LIVE_KINDS:
            live.reset(item_id)
        if ("content" in fields and mark is None) or "title" in fields:
            fresh_row = store.get_row(item_id, full=False)
            store.push_to_viewers(item_id, {"type": "workspace_changed", "reason": "content", "itemId": item_id, "kind": row["kind"], "updatedAt": fresh_row["updated_at"],
                                            "by": me.display_name, "byId": me.user_id}, exclude=me.user_id)
        if {"accessLevel", "accessMode"} & fields.keys():
            live.forget_access(item_id)
        if {"accessLevel", "accessMode", "title"} & fields.keys():
            fresh = store.get_row(item_id, full=False)
            reason = "shared" if fresh["access_level"] == "all" and "accessLevel" in fields else "changed"
            everyone = store.audience(fresh) | (store.audience({**fresh, "access_level": "all"}) if fresh["access_level"] != "all" and "accessLevel" in fields else set())
            store.announce(everyone, fresh, reason, actor=me.user_id, exclude=me.user_id)
            if ("accessLevel" in fields and row.get("access_level") != "all" and fresh["access_level"] == "all"
                    and not fresh.get("is_template")):
                all_users = {str(u["id"]) for u in (db.get_users() or []) if isinstance(u, dict) and u.get("id") and not u.get("is_disabled")}
                share_notify.notify_share(fresh, all_users, actor=me.user_id, role=fresh.get("access_mode") or "view", dm=True)
        return {"item": store.present(store.get_row(item_id, full=False), me.user_id)}
    except WorkspaceError as exc:
        raise _raise(exc) from exc


@router.delete("/api/workspace/items/{item_id}")
def delete_item(item_id: str, me: Identity = Depends(current_identity)):
    """В корзину: у всех пропадает, TRASH_DAYS дней можно вернуть. Без шага схемы корзины — стирается сразу (только автор)."""
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        if not store.permissions(row, me.user_id).get("canDelete"):
            raise WorkspaceError(403, "Удалить может автор, владелец папки или тот, у кого на папку право «Перемещение и редактирование»"
                                 if store.trash_ready() else "Удалить может только владелец")
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    who = store.audience(row)
    if store.trash_ready():
        place = store.owner_place(item_id) or {}
        db.conn.execute_query("UPDATE workspace_items SET deleted_at = now(), deleted_by = %s, deleted_folder_owner = %s WHERE id = %s",
                              (me.user_id, place.get("folder_owner"), int(item_id)))
        live.forget_access(item_id)
        store.purge_trash()
    else:
        db.conn.execute_query("DELETE FROM workspace_items WHERE id = %s", (int(item_id),))
        store.drop_objects(int(item_id))
    store.announce(who, row, "changed", actor=me.user_id, exclude=me.user_id)
    return {"ok": True, "trash": store.trash_ready()}


def _trashed(item_id: str, me: Identity) -> dict[str, Any]:
    """Материал из корзины, который человеку виден там: удалил он, материал его или лежал в его папке."""
    if not store.trash_ready():
        raise HTTPException(status_code=503, detail="Корзина ещё не включена на сервере")
    row = store.get_row(item_id, content=False)
    if not row or not row.get("deleted_at") or me.user_id not in {str(row["owner_id"]), str(row.get("deleted_by") or ""), str(row.get("deleted_folder_owner") or "")}:
        raise HTTPException(status_code=404, detail="В корзине такого нет")
    return row


@router.get("/api/workspace/trash")
def list_trash(me: Identity = Depends(current_identity)):
    if not store.trash_ready():
        return {"items": [], "days": store.TRASH_DAYS, "ready": False}
    store.purge_trash()
    rows = db.conn.fetch_all(
        f"""SELECT {store.LIST_COLUMNS}, deleted_at::text AS deleted_at, deleted_by, deleted_folder_owner,
               (deleted_at + make_interval(days => %s))::text AS purge_at
           FROM workspace_items i WHERE deleted_at IS NOT NULL AND (owner_id = %s OR deleted_by = %s OR deleted_folder_owner = %s)
           ORDER BY deleted_at DESC LIMIT 500""",
        (store.TRASH_DAYS, me.user_id, me.user_id, me.user_id),
    ) or []
    people = sorted({str(r["owner_id"]) for r in rows} | {str(r["deleted_by"]) for r in rows if r.get("deleted_by")})
    names = {str(u["id"]): u.get("name") or u.get("username") or "" for u in (db.conn.fetch_all(
        "SELECT id, name, username FROM users WHERE id = ANY(%s)", (people,)) or [])} if people else {}
    return {"days": store.TRASH_DAYS, "ready": True, "items": [{
        "id": r["id"], "kind": r["kind"], "title": r["title"], "snippet": r.get("snippet") or "",
        "ownerId": str(r["owner_id"]), "ownerName": names.get(str(r["owner_id"]), ""), "isOwner": str(r["owner_id"]) == me.user_id,
        "deletedAt": r["deleted_at"], "deletedBy": str(r.get("deleted_by") or ""), "deletedByName": names.get(str(r.get("deleted_by") or ""), ""),
        "purgeAt": r["purge_at"],
        "canPurge": me.user_id in {str(r["owner_id"]), str(r.get("deleted_folder_owner") or "")},
    } for r in rows]}


@router.post("/api/workspace/trash/{item_id}/restore")
def restore_from_trash(item_id: str, me: Identity = Depends(current_identity)):
    """Вернуть: материал снова виден всем, кому был открыт, — в той же папке (если её не удалили), с историей версий."""
    row = _trashed(item_id, me)
    db.conn.execute_query("UPDATE workspace_items SET deleted_at = NULL, deleted_by = NULL, deleted_folder_owner = NULL WHERE id = %s", (int(item_id),))
    live.forget_access(item_id)
    fresh = store.get_row(item_id, full=False) or row
    store.announce(store.audience(fresh), fresh, "changed", actor=me.user_id, exclude=me.user_id)
    return {"ok": True}


@router.delete("/api/workspace/trash/{item_id}")
def purge_from_trash(item_id: str, me: Identity = Depends(current_identity)):
    """Стереть навсегда, не дожидаясь срока: автор материала или владелец папки, где он лежал."""
    row = _trashed(item_id, me)
    if me.user_id not in {str(row["owner_id"]), str(row.get("deleted_folder_owner") or "")}:
        raise HTTPException(status_code=403, detail="Стереть навсегда может автор материала или владелец папки — дождитесь срока или попросите их")
    db.conn.execute_query("DELETE FROM workspace_items WHERE id = %s", (int(item_id),))
    store.drop_objects(int(item_id))
    return {"ok": True}


def _owned(item_id: str, me: Identity) -> dict[str, Any]:
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        if not store.permissions(row, me.user_id)["isOwner"]:
            raise WorkspaceError(403, "Доступом управляет только владелец")
        return row
    except WorkspaceError as exc:
        raise _raise(exc) from exc


def _shareable(item_id: str, me: Identity) -> dict[str, Any]:
    """Кому можно распоряжаться доступом: владельцу и тем, кому материал открыт на правку — поимённо, отделу
    или через открытую папку с «Перемещением и редактированием». Максимальный уровень прав без возможности
    позвать коллег смысла не имеет. Ссылки и «Все в Шаре» остаются за владельцем: это про публичный доступ."""
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    perms = store.permissions(row, me.user_id)
    allowed = bool(row.get("share_allowed", True))
    if not (perms["isOwner"] or (perms["canEdit"] and allowed)):
        raise _raise(WorkspaceError(403, "Доступом управляет владелец и те, кому разрешено править"))
    return row


@router.get("/api/workspace/items/{item_id}/shares")
def list_shares(item_id: str, me: Identity = Depends(current_identity)):
    _shareable(item_id, me)
    return _shares_payload(item_id)


def _shares_payload(item_id: str) -> dict[str, Any]:
    rows = db.conn.fetch_all("SELECT user_id, role FROM workspace_item_shares WHERE item_id = %s ORDER BY created_at", (int(item_id),)) or []
    out = []
    for row in rows:
        user = db.get_user_by_id(str(row["user_id"])) or {}
        out.append({"userId": row["user_id"], "role": row["role"], "name": user.get("name") or user.get("username") or ""})
    names = {str(d["id"]): d["name"] for d in (db.get_departments() or [])}
    depts = db.conn.fetch_all("SELECT department_id, role FROM workspace_item_dept_shares WHERE item_id = %s ORDER BY created_at", (int(item_id),)) or []
    departments = [{"departmentId": d["department_id"], "role": d["role"], "name": names.get(str(d["department_id"]), d["department_id"]),
                    "members": len(store.dept_members([str(d["department_id"])]))} for d in depts]
    placed = store.owner_place(item_id) or {}
    return {"shares": out, "departments": departments, "inherited": store.inherited_shares(placed.get("folder_id"))}


@router.put("/api/workspace/items/{item_id}/shares")
def set_share(item_id: str, body: ShareBody, me: Identity = Depends(current_identity)):
    row = _shareable(item_id, me)
    if bool(body.userId) == bool(body.departmentId):
        raise HTTPException(status_code=400, detail="Укажите человека или отдел")
    if body.userId:
        if body.userId == str(row["owner_id"]):
            raise HTTPException(status_code=400, detail="Владельцу доступ выдавать не нужно")
        if not db.get_user_by_id(body.userId):
            raise HTTPException(status_code=404, detail="Человек не найден")
        affected = {body.userId}
        table, column, key = "workspace_item_shares", "user_id", body.userId
    else:
        if not db.get_department(body.departmentId):
            raise HTTPException(status_code=404, detail="Отдел не найден")
        affected = store.dept_members([body.departmentId])
        table, column, key = "workspace_item_dept_shares", "department_id", body.departmentId
    old = db.conn.fetch_one(f"SELECT role FROM {table} WHERE item_id = %s AND {column} = %s", (int(item_id), key))
    old_role = old["role"] if old else None
    if body.role is None:
        db.conn.execute_query(f"DELETE FROM {table} WHERE item_id = %s AND {column} = %s", (int(item_id), key))
    else:
        db.conn.execute_query(
            f"""INSERT INTO {table} (item_id, {column}, role) VALUES (%s, %s, %s)
               ON CONFLICT (item_id, {column}) DO UPDATE SET role = EXCLUDED.role""",
            (int(item_id), key, body.role),
        )
    live.forget_access(item_id)
    # Человек (или весь отдел) получает материал в свой список сразу, без обновления страницы.
    store.announce(affected, row, "shared" if body.role else "changed", actor=me.user_id, exclude=me.user_id)
    # Новая выдача (или повышение прав) — карточкой в «Уведомления»; личное сообщение шлёт
    # новый интерфейс через deliverDm, отделу — всегда (старые клиенты ему личку не писали).
    if body.role and body.role != old_role:
        share_notify.notify_share(row, affected, actor=me.user_id, role=body.role,
                                  dm=bool(body.deliverDm or body.departmentId))
    return _shares_payload(item_id)


@router.get("/api/workspace/items/{item_id}/zones")
def get_zones(item_id: str, me: Identity = Depends(current_identity)):
    """Где в документе сейчас работают агенты (их зоны подсвечены, людям там не печатать). Дальше — событием workspace_zones."""
    from app.modules.workspace import zones

    try:
        store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    return {"zones": zones.public(zones.active(item_id))}


@router.post("/api/workspace/items/{item_id}/presence")
def set_presence(item_id: str, body: PresenceBody, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    editing = body.editing and store.permissions(row, me.user_id)["canEdit"]
    before = sorted((v["userId"], v["editing"]) for v in store.viewer_list(item_id))
    if body.state == "leave":
        store.presence.leave(item_id, me.user_id)
    else:
        store.presence.touch(item_id, me.user_id, editing)
    viewers = store.viewer_list(item_id)
    if before != sorted((v["userId"], v["editing"]) for v in viewers):
        store.push_to_viewers(item_id, {"type": "workspace_presence", "itemId": item_id, "viewers": viewers}, exclude=me.user_id)
        # И всем, кто видит материал в своём списке, — аватарки на строке обновятся сразу.
        store.announce_presence(row, viewers)
    return {"viewers": viewers}


def _who(user_id: str, names: dict[str, str]) -> str:
    if user_id == "link":
        return "По ссылке"
    if user_id not in names:
        names[user_id] = ((db.get_user_by_id(user_id) or {}).get("name") if user_id else "") or ""
    return names[user_id]


def _version_view(row: dict[str, Any], names: dict[str, str]) -> dict[str, Any]:
    """Версия — состояние материала: кто его сделал (savedBy) и как (savedVia: '' — сам, иначе «агент «…»»)."""
    by = str(row["saved_by"] or "")
    return {"id": str(row["id"]), "title": row["title"], "label": row["label"], "size": row["content_size"], "createdAt": row["created_at"],
            "savedBy": by, "savedByName": _who(by, names), "savedVia": row.get("saved_via") or ""}


@router.get("/api/workspace/items/{item_id}/versions")
def list_versions(item_id: str, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    via = ", saved_via" if store.via_ready() else ""
    rows = db.conn.fetch_all(
        f"""SELECT id, title, label, content_size, saved_by, created_at::text AS created_at{via} FROM workspace_item_versions
           WHERE item_id = %s ORDER BY id DESC LIMIT 80""", (int(item_id),)) or []
    names: dict[str, str] = {}
    editor = str(row.get("updated_by") or row["owner_id"])
    return {
        "versions": [_version_view(r, names) for r in rows],
        "current": {"updatedAt": row["updated_at"], "title": row["title"], "savedBy": editor, "savedByName": _who(editor, names),
                    "savedVia": row.get("updated_via") or ""},
        "canRestore": bool(store.permissions(row, me.user_id)["canEdit"]),
    }


def _version(item_id: str, version_id: str) -> dict[str, Any]:
    if not version_id.isdigit():
        raise HTTPException(status_code=404, detail="Версия не найдена")
    via = ", saved_via" if store.via_ready() else ""
    row = db.conn.fetch_one(
        f"""SELECT id, title, label, content, content_key, content_size, saved_by, created_at::text AS created_at{via}
           FROM workspace_item_versions WHERE id = %s AND item_id = %s""", (int(version_id), int(item_id)))
    if not row:
        raise HTTPException(status_code=404, detail="Версия не найдена")
    return row


@router.get("/api/workspace/items/{item_id}/versions/{version_id}")
def get_version(item_id: str, version_id: str, me: Identity = Depends(current_identity)):
    try:
        store.get_visible(item_id, me.user_id, content=False)
        row = _version(item_id, version_id)
        return {"version": {**_version_view(row, {}), "content": store.version_content(row)}}
    except WorkspaceError as exc:
        raise _raise(exc) from exc


@router.post("/api/workspace/items/{item_id}/versions")
def save_version(item_id: str, body: VersionBody, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id)
        if not store.permissions(row, me.user_id)["canEdit"]:
            raise WorkspaceError(403, "Материал открыт только для просмотра")
        store.snapshot(row, me.user_id, force=True, label=body.label.strip() or "Сохранено вручную", keep_object=True)
        return list_versions(item_id, me)
    except WorkspaceError as exc:
        raise _raise(exc) from exc


@router.post("/api/workspace/items/{item_id}/versions/{version_id}/restore")
def restore_version(item_id: str, version_id: str, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        if not store.permissions(row, me.user_id)["canEdit"]:
            raise WorkspaceError(403, "Материал открыт только для просмотра")
        version = _version(item_id, version_id)
        content = store.version_content(version)
        store.validate_content(row["kind"], content)
        parts, values, new_key = store.content_sets(int(item_id), content)
        via = ", updated_via = %s" if store.via_ready() else ""
        updated = db.conn.fetch_one(
            f"UPDATE workspace_items SET {', '.join(parts)}, text_content = %s, title = %s, updated_by = %s, updated_at = now(){via} WHERE id = %s RETURNING id",
            tuple(values + [store.text_of(row["kind"], content), version["title"] or row["title"], me.user_id,
                            *([store.EDIT_VIA.get()] if via else []), int(item_id)]),
        )
        taken = bool(updated) and store.snapshot(row, me.user_id, force=True, label="Перед восстановлением")
        if new_key:
            store.finish_content(new_key, "" if taken else (row.get("content_key") or ""), saved=bool(updated))
        if row["kind"] in live.LIVE_KINDS:
            live.reset(item_id)
        fresh = store.get_row(item_id, full=False)
        store.push_to_viewers(item_id, {"type": "workspace_changed", "reason": "content", "itemId": item_id, "kind": row["kind"], "updatedAt": fresh["updated_at"],
                                        "by": me.display_name, "byId": me.user_id}, exclude=me.user_id)
        store.announce(store.audience(fresh), fresh, "changed", actor=me.user_id, exclude=me.user_id)
        return {"item": store.present(store.get_row(item_id), me.user_id, with_content=True)}
    except WorkspaceError as exc:
        raise _raise(exc) from exc


def _links(item_id: str) -> list[dict[str, Any]]:
    rows = db.conn.fetch_all(
        "SELECT token, mode, created_at::text AS created_at, last_used_at::text AS last_used_at FROM workspace_item_links WHERE item_id = %s ORDER BY mode",
        (int(item_id),),
    ) or []
    return [{"token": r["token"], "mode": r["mode"], "createdAt": r["created_at"], "lastUsedAt": r["last_used_at"]} for r in rows]


@router.get("/api/workspace/items/{item_id}/links")
def list_links(item_id: str, me: Identity = Depends(current_identity)):
    _owned(item_id, me)
    return {"links": _links(item_id)}


@router.post("/api/workspace/items/{item_id}/links")
def create_link(item_id: str, body: LinkBody, me: Identity = Depends(current_identity)):
    _owned(item_id, me)
    existing = db.conn.fetch_one("SELECT token FROM workspace_item_links WHERE item_id = %s AND mode = %s", (int(item_id), body.mode))
    if existing and not body.regenerate:
        link = next(item for item in _links(item_id) if item["mode"] == body.mode)
        return {"link": link, "links": _links(item_id)}
    token = store.new_token()
    # Перевыпуск — новый токен на то же место: старая ссылка сразу перестаёт открываться.
    db.conn.execute_query(
        """INSERT INTO workspace_item_links (token, item_id, mode, created_by) VALUES (%s, %s, %s, %s)
           ON CONFLICT (item_id, mode) DO UPDATE SET token = EXCLUDED.token, created_by = EXCLUDED.created_by, created_at = now(), last_used_at = NULL""",
        (token, int(item_id), body.mode, me.user_id),
    )
    links = _links(item_id)
    return {"link": next(item for item in links if item["mode"] == body.mode), "links": links}


@router.delete("/api/workspace/items/{item_id}/links/{mode}")
def revoke_link(item_id: str, mode: str, me: Identity = Depends(current_identity)):
    _owned(item_id, me)
    if mode not in ("view", "edit"):
        raise HTTPException(status_code=400, detail="Режим — view или edit")
    db.conn.execute_query("DELETE FROM workspace_item_links WHERE item_id = %s AND mode = %s", (int(item_id), mode))
    return {"links": _links(item_id)}


# ── комментарии (как в Google Docs) ──────────────────────────────────────────────────────────────────────

class CommentBody(BaseModel):
    body: str = Field(max_length=cm.MAX_BODY * 2)
    anchor: Optional[dict[str, Any]] = None
    parentId: Optional[str] = None


class CommentPatch(BaseModel):
    body: Optional[str] = Field(default=None, max_length=cm.MAX_BODY * 2)
    resolved: Optional[bool] = None


@router.get("/api/workspace/items/{item_id}/comments")
def list_item_comments(item_id: str, me: Identity = Depends(current_identity)):
    try:
        store.get_visible(item_id, me.user_id, content=False)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    return {"comments": cm.list_comments(item_id), "ready": cm.ready()}


@router.post("/api/workspace/items/{item_id}/comments", status_code=201)
def add_item_comment(item_id: str, body: CommentBody, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        comment = cm.add_comment(item_id, me.user_id, body.body, body.anchor, body.parentId)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    cm.announce(item_id, "added", comment, by=me.display_name, by_id=me.user_id)
    return {"comment": comment, "kind": row["kind"]}


@router.patch("/api/workspace/items/{item_id}/comments/{comment_id}")
def change_item_comment(item_id: str, comment_id: str, body: CommentPatch, me: Identity = Depends(current_identity)):
    try:
        store.get_visible(item_id, me.user_id, content=False)
        comment = cm.change_comment(item_id, comment_id, me.user_id, body=body.body, resolved=body.resolved)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    cm.announce(item_id, "changed", comment, by=me.display_name, by_id=me.user_id)
    return {"comment": comment}


@router.delete("/api/workspace/items/{item_id}/comments/{comment_id}")
def delete_item_comment(item_id: str, comment_id: str, me: Identity = Depends(current_identity)):
    try:
        row = store.get_visible(item_id, me.user_id, content=False)
        cm.delete_comment(item_id, comment_id, me.user_id, is_owner=str(row["owner_id"]) == me.user_id)
    except WorkspaceError as exc:
        raise _raise(exc) from exc
    cm.announce(item_id, "deleted", {"id": comment_id}, by=me.display_name, by_id=me.user_id)
    return {"ok": True}
