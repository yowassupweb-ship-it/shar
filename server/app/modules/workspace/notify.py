"""Уведомления о выдаче доступа к материалу «Офиса».

Раньше личное сообщение со ссылкой отправлял сам интерфейс после каждого setShare:
отделу его не писали вовсе, а при обрыве вкладки или сбое очереди человек оставался
без уведомления. Теперь сервер сам пишет в личный чат от имени того, кто поделился,
и дублирует карточку в «Уведомления» — она остаётся непрочитанной, даже если человек
откроет Шар позже. Личный чат даёт системное уведомление, дубль в «Уведомлениях»
помечен silentNative, чтобы не показывать две карточки на одно событие.
"""

from __future__ import annotations

import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Iterable

from app.core.db import db
from app.core.realtime import sse_manager
from app.modules.chats.chat_notifications import send_notification_message
from app.modules.push import activity as push_activity
from app.modules.push import service as push_service

log = logging.getLogger("shar.workspace")

PUBLIC_ORIGIN = (os.getenv("SHAR_PUBLIC_ORIGIN") or "https://vokrug-sveta.shar-os.ru").rstrip("/")

_PUSH_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ws-share-push")

_KIND_DATIVE = {"note": "заметке", "document": "документу", "table": "таблице", "presentation": "презентации"}
_KIND_TITLE = {"note": "Заметка", "document": "Документ", "table": "Таблица", "presentation": "Презентация"}


def item_url(row: dict[str, Any]) -> str:
    return f"{PUBLIC_ORIGIN}/office?kind={row['kind']}&id={row['id']}"


def _private_chat(actor_id: str, recipient_id: str) -> dict[str, Any]:
    chat = db.find_private_chat(actor_id, recipient_id)
    if chat:
        return chat
    new_chat = {
        "id": str(uuid.uuid4()),
        "title": None,
        "is_group": False,
        "participant_ids": [actor_id, recipient_id],
        "creator_id": actor_id,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "read_messages_by_user": {},
    }
    created = db.create_chat(new_chat)
    if not created:
        raise RuntimeError("Не удалось создать личный чат")
    created = dict(created)
    created["participant_ids"] = [actor_id, recipient_id]
    return created


def _post_direct(chat: dict[str, Any], actor_id: str, actor_name: str, content: str) -> dict[str, Any] | None:
    msg_id = str(uuid.uuid4())
    created_at = datetime.now(timezone.utc)
    metadata = {"clientNonce": msg_id, "source": "office_share"}
    saved = db.add_message({
        "id": msg_id,
        "chat_id": chat["id"],
        "author_id": actor_id,
        "author_name": actor_name,
        "content": content,
        "mentions": [],
        "reply_to_id": None,
        "is_edited": False,
        "is_system_message": False,
        "metadata": metadata,
        "created_at": created_at.isoformat(),
    }, if_new=True)
    if not saved:
        log.warning("workspace: share DM was not persisted for chat %s", chat["id"])
        return None
    camel = {
        "id": msg_id,
        "chatId": chat["id"],
        "authorId": actor_id,
        "authorName": actor_name,
        "content": content,
        "createdAt": created_at.isoformat(),
        "updatedAt": None,
        "isEdited": False,
        "isDeleted": False,
        "isSystemMessage": False,
        "attachments": [],
        "mentions": [],
        "replyToId": None,
        "metadata": metadata,
    }
    try:
        sse_manager.push_to_chat(chat, actor_id, {
            "type": "new_message",
            "chatId": chat["id"],
            "messageId": msg_id,
            "message": camel,
        })
    except Exception as exc:  # noqa: BLE001 - живое событие не должно ронять выдачу доступа
        log.warning("workspace: share DM SSE failed for chat %s: %s", chat["id"], exc)
    try:
        db.merge_user_map(chat["id"], "read_messages_by_user", actor_id, msg_id)
    except Exception:
        pass
    return camel


def _push_direct(recipient_id: str, chat_id: str, actor_name: str, content: str) -> None:
    try:
        if push_activity.is_active(recipient_id):
            return
        online: list[str] = []
        try:
            from app.modules.calls.presence import _call_presence_count

            if _call_presence_count(recipient_id) > 0:
                online.append(recipient_id)
        except Exception:
            pass
        result = push_service.notify(
            [recipient_id],
            title=actor_name,
            body=(content or "")[:80] or "Новое сообщение",
            url=f"/account?tab=messages&chat={chat_id}",
            tag=f"chat-{chat_id}",
            chatId=str(chat_id),
            senderName=actor_name,
            online=online,
        )
        if result.get("sent", 0) > 0:
            push_activity.mark_pushed(recipient_id, str(chat_id))
    except Exception as exc:  # noqa: BLE001
        log.debug("workspace: share DM push skipped for %s: %s", recipient_id, exc)


def _schedule_dm_push(recipient_id: str, chat_id: str, actor_name: str, content: str) -> None:
    if not push_service.is_configured():
        return
    try:
        _PUSH_POOL.submit(_push_direct, recipient_id, chat_id, actor_name, content)
    except Exception as exc:  # noqa: BLE001
        log.debug("workspace: could not schedule share push: %s", exc)


def notify_share(row: dict[str, Any], recipients: Iterable[str], *, actor: str, role: str = "view", dm: bool = True) -> None:
    """Сообщить новым получателям, что им открыли материал.

    В личку — от имени автора выдачи, со ссылкой на материал; в «Уведомления» — карточку
    с кнопкой «Открыть …». Ошибка уведомления не должна отменять уже выданный доступ.
    """
    uids = [str(uid) for uid in dict.fromkeys(recipients) if uid and str(uid) != str(actor)]
    if not uids:
        return
    actor_user = db.get_user_by_id(actor) or {}
    actor_name = actor_user.get("name") or actor_user.get("username") or "Пользователь"
    kind = str(row.get("kind") or "")
    title = str(row.get("title") or "").strip() or _KIND_TITLE.get(kind, "Материал")
    url = item_url(row)
    dm_text = f"Поделился с вами: «{title}»\n{url}"
    suffix = " с правом редактирования" if role == "edit" else ""
    bell_text = f"Доступ к {_KIND_DATIVE.get(kind, 'материалу')}\n{actor_name} открыл(а) вам доступ к «{title}»{suffix}"
    metadata = {
        "linkedOfficeId": str(row["id"]),
        "linkedOfficeKind": kind,
        "linkedOfficeTitle": title,
        "silentNative": True,
    }
    for uid in uids:
        if dm:
            try:
                chat = _private_chat(actor, uid)
                message = _post_direct(chat, actor, actor_name, dm_text)
                if message:
                    _schedule_dm_push(uid, str(chat["id"]), actor_name, dm_text)
            except Exception as exc:  # noqa: BLE001
                log.warning("workspace: could not send share DM to %s: %s", uid, exc)
        try:
            send_notification_message(uid, {
                "content": bell_text,
                "notificationType": "office_access",
                "fromUserId": actor,
                "fromUserName": actor_name,
                "metadata": metadata,
            }, push=False)
        except Exception as exc:  # noqa: BLE001
            log.warning("workspace: could not add share notification for %s: %s", uid, exc)
