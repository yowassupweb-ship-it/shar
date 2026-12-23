"""Публичные звонки-встречи по ссылке.

Обычный звонок живёт в чате и требует членства в нём. Здесь — отдельная
комната: владелец создаёт её, получает ссылку `/call/<токен>` и отправляет
кому угодно. Ссылка открывается без входа в Шар: снаружи человек вводит имя
и попадает в тот же mesh-звонок.

Сигнализация — HTTP (offer/answer/ICE) + WebSocket только на приём событий.
Это позволяет гостям без аккаунта пользоваться тем же sse_manager: очередь
подписывается на синтетический ключ `meeting:<токен>:<участник>`, а Redis
fanout доставляет события между воркерами так же, как обычные уведомления.

Состояние комнаты — JSON в Redis (12 часов). Если Redis недоступен, есть
локальный fallback для разработки; прод без Redis не работает, как и звонки.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlencode, urlparse

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from app.core.realtime import sse_manager
from app.core.security import Identity, current_identity, optional_identity
from app.modules.calls.ice import ice_config
from app.modules.calls.state import (
    _call_redis,
    _call_state_lock,
    _redis_available,
)

router = APIRouter()

logger = logging.getLogger(__name__)

MEETING_TTL_SECONDS = 12 * 60 * 60
MAX_PARTICIPANTS = 8
# Участник, у которого 2 минуты не было ни сигнала, ни WS-пинга, считается
# ушедшим. Это страховка от закрытой вкладки без 'leave'; живой сокет
# продлевает аренду каждые 15 секунд.
STALE_PARTICIPANT_MS = 120_000
DISCONNECT_GRACE_SECONDS = 12.0

_MEETING_KEY = "shar:meeting:"

# Fallback без Redis (локальная разработка/тесты). На проде состояние в Redis.
_local_meetings: Dict[str, Dict[str, Any]] = {}
_local_lock = threading.Lock()


class MeetingCreate(BaseModel):
    title: str = "Встреча"
    # Если создают из чата — приглашение сразу приходит сообщением в этот чат.
    chatId: Optional[str] = None
    # origin клиента, чтобы в тексте приглашения была полная ссылка для внешних гостей.
    origin: Optional[str] = None


class MeetingInvite(BaseModel):
    chatId: str
    origin: Optional[str] = None


class MeetingJoin(BaseModel):
    name: str = ""


class MeetingSignal(BaseModel):
    to: str
    type: str
    payload: Optional[Dict[str, Any]] = None


class MeetingMessageBody(BaseModel):
    text: str = ""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _meeting_key(token: str) -> str:
    return _MEETING_KEY + str(token)


def _participant_key(token: str, participant_id: str) -> str:
    # Ключ начинается с «meeting:», но publish в sse_manager добавляет «user:»,
    # поэтому Redis fanout (psubscribe user:*) доставит его между воркерами.
    return f"meeting:{token}:{participant_id}"


def _load_meeting(token: str) -> Optional[Dict[str, Any]]:
    token = str(token or "").strip()
    if not token:
        return None
    meeting: Optional[Dict[str, Any]] = None
    if _redis_available():
        try:
            raw = _call_redis.get(_meeting_key(token))
            if raw:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    meeting = parsed
        except Exception as e:  # noqa: BLE001
            logger.warning("[meetings] Redis load failed for %s: %s", token[:8], e)
    if meeting is None:
        with _local_lock:
            local = _local_meetings.get(token)
            if local:
                meeting = json.loads(json.dumps(local, ensure_ascii=False))
    if not meeting:
        return None
    if int(meeting.get("expiresAt") or 0) <= _now_ms():
        _drop_meeting(token)
        return None
    meeting.setdefault("participants", {})
    return meeting


def _save_meeting(meeting: Dict[str, Any]) -> None:
    token = str(meeting.get("token") or "")
    if not token:
        return
    meeting["updatedAt"] = _now_ms()
    if _redis_available():
        try:
            _call_redis.set(
                _meeting_key(token),
                json.dumps(meeting, ensure_ascii=False),
                ex=MEETING_TTL_SECONDS,
            )
            return
        except Exception as e:  # noqa: BLE001
            logger.warning("[meetings] Redis save failed for %s: %s", token[:8], e)
    with _local_lock:
        _local_meetings[token] = json.loads(json.dumps(meeting, ensure_ascii=False))


def _drop_meeting(token: str) -> None:
    if _redis_available():
        try:
            _call_redis.delete(_meeting_key(token))
        except Exception:
            pass
    with _local_lock:
        _local_meetings.pop(token, None)


def _prune_participants(meeting: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Убирает участников, от которых давно не было признаков жизни."""
    deadline = _now_ms() - STALE_PARTICIPANT_MS
    removed: List[Dict[str, Any]] = []
    participants = meeting.get("participants") or {}
    for pid in list(participants.keys()):
        participant = participants.get(pid) or {}
        if int(participant.get("lastSeenAt") or 0) < deadline:
            removed.append(participants.pop(pid))
    if removed:
        meeting["participants"] = participants
    return removed


def _public_participant(participant: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": str(participant.get("id") or ""),
        "name": str(participant.get("name") or "Гость"),
        "userId": participant.get("userId"),
        "guest": bool(participant.get("guest")),
        "screenOn": bool(participant.get("screenOn")),
    }


def _roster(meeting: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [
        _public_participant(p)
        for p in (meeting.get("participants") or {}).values()
        if p
    ]


def _public_meeting(meeting: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "token": str(meeting.get("token") or ""),
        "title": str(meeting.get("title") or "Встреча"),
        "creatorName": str(meeting.get("creatorName") or ""),
        "createdAt": int(meeting.get("createdAt") or 0),
        "expiresAt": int(meeting.get("expiresAt") or 0),
        "participantCount": len(meeting.get("participants") or {}),
        "active": bool(meeting.get("participants")),
    }


def _clean_origin(value: Optional[str]) -> str:
    origin = str(value or "").strip().rstrip("/")
    if re.match(r"^https?://[^\s/]+$", origin):
        # Интерфейс Shar OS открыт на 127.0.0.1 — такую ссылку наружу не отправишь: зовём гостей на домен.
        host = (urlparse(origin).hostname or "").lower()
        if host not in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
            return origin
    fallback = os.getenv("SHAR_PUBLIC_URL", "").strip().rstrip("/")
    return fallback if re.match(r"^https?://[^\s/]+$", fallback) else ""


def _meeting_link(token: str, origin: Optional[str]) -> str:
    base = _clean_origin(origin)
    path = f"/call/{quote(token)}"
    return f"{base}{path}" if base else path


def _meeting_invite_chat_ok(chat_id: str) -> bool:
    """Приглашение на звонок не шлём в служебные чаты («Уведомления», «Избранное», системные)."""
    try:
        from app.core.db import db

        chat = db.get_chat(chat_id) or {}
    except Exception:  # noqa: BLE001 — при сбое проверки не ломаем создание встречи
        return True
    return not (
        chat.get("is_notifications_chat")
        or chat.get("is_system_chat")
        or chat.get("is_favorites_chat")
    )


def _meeting_invite_message(meeting: Dict[str, Any], origin: Optional[str]) -> tuple[str, Dict[str, Any]]:
    """Текст и метаданные сообщения-приглашения: карточка в чате + запасная ссылка в тексте."""
    token = str(meeting.get("token") or "")
    title = str(meeting.get("title") or "Встреча")
    link = _meeting_link(token, origin)
    content = f"Групповой звонок «{title}»"
    if link.startswith(("http://", "https://")):
        content += f"\nПрисоединиться: {link}"
    metadata = {
        "meeting": {
            "token": token,
            "title": title,
            "url": f"/call/{quote(token)}",
            "link": link,
            "creatorName": str(meeting.get("creatorName") or ""),
            "expiresAt": int(meeting.get("expiresAt") or 0),
        }
    }
    return content, metadata


def _post_meeting_invite(
    meeting: Dict[str, Any],
    chat_id: str,
    me: Identity,
    background_tasks: BackgroundTasks,
    origin: Optional[str],
) -> Dict[str, Any]:
    """Отправить приглашение в чат обычным сообщением автора (лента, превью, пуши, сокет — всё как у людей)."""
    from app.modules.chats.messages import send_message
    from app.modules.chats.schemas import MessageCreate

    content, metadata = _meeting_invite_message(meeting, origin)
    saved = send_message(
        chat_id,
        MessageCreate(authorId=str(me.user_id), content=content, metadata=metadata),
        background_tasks,
        me=me,
    )
    return {"chatId": chat_id, "messageId": str(saved.get("id") or "")}


def _validate_participant(meeting: Dict[str, Any], participant_id: str, secret: str) -> Optional[Dict[str, Any]]:
    participant = (meeting.get("participants") or {}).get(str(participant_id or ""))
    if not participant:
        return None
    if not secret or not secrets.compare_digest(str(participant.get("secret") or ""), str(secret)):
        return None
    return participant


def _broadcast(token: str, participants: Dict[str, Any], event: Dict[str, Any], *, exclude: Optional[str] = None) -> None:
    for pid in list(participants.keys()):
        if exclude and str(pid) == str(exclude):
            continue
        try:
            sse_manager.push(_participant_key(token, str(pid)), event)
        except Exception as e:  # noqa: BLE001
            logger.warning("[meetings] push failed to %s: %s", str(pid)[:8], e)


def _broadcast_leave(token: str, participants: Dict[str, Any], participant: Dict[str, Any]) -> None:
    _broadcast(token, participants, {
        "type": "meeting_leave",
        "participantId": str(participant.get("id") or ""),
    })


def _remove_participant(token: str, participant_id: str, *, if_last_seen_at: Optional[int] = None) -> bool:
    """Удаляет участника и оповещает комнату. Возвращает True, если удалили."""
    removed: Optional[Dict[str, Any]] = None
    remaining: Dict[str, Any] = {}
    with _call_state_lock():
        meeting = _load_meeting(token)
        if not meeting:
            return False
        participant = (meeting.get("participants") or {}).get(str(participant_id))
        if not participant:
            return False
        if if_last_seen_at is not None and int(participant.get("lastSeenAt") or 0) > int(if_last_seen_at):
            # Успел переподключиться, пока шёл grace-таймер.
            return False
        if if_last_seen_at is not None and participant.get("wsConnected"):
            return False
        removed = dict(participant)
        remaining = meeting.get("participants") or {}
        remaining.pop(str(participant_id), None)
        meeting["participants"] = remaining
        _save_meeting(meeting)
    if removed:
        _broadcast_leave(token, remaining, removed)
        return True
    return False


def _schedule_disconnect_cleanup(token: str, participant_id: str, disconnected_at: int) -> None:
    def cleanup() -> None:
        try:
            _remove_participant(token, participant_id, if_last_seen_at=disconnected_at)
        except Exception as e:  # noqa: BLE001
            logger.warning("[meetings] disconnect cleanup failed: %s", e)

    timer = threading.Timer(DISCONNECT_GRACE_SECONDS, cleanup)
    timer.daemon = True
    timer.start()


def _set_ws_connected(token: str, participant_id: str, connected: bool) -> List[Dict[str, Any]]:
    """Отметить WS участника и вернуть накопленные для него сигналы при входе."""
    pending: List[Dict[str, Any]] = []
    with _call_state_lock():
        meeting = _load_meeting(token)
        if not meeting:
            return pending
        participant = (meeting.get("participants") or {}).get(str(participant_id))
        if not participant:
            return pending
        participant["wsConnected"] = bool(connected)
        participant["lastSeenAt"] = _now_ms()
        if connected:
            pending = list(participant.pop("pending", []) or [])
        _save_meeting(meeting)
    return pending


def _touch_participant(token: str, participant_id: str) -> None:
    with _call_state_lock():
        meeting = _load_meeting(token)
        if not meeting:
            return
        participant = (meeting.get("participants") or {}).get(str(participant_id))
        if not participant:
            return
        participant["lastSeenAt"] = _now_ms()
        _save_meeting(meeting)


@router.post("/api/calls/meetings")
def create_meeting(body: MeetingCreate, background_tasks: BackgroundTasks, me: Identity = Depends(current_identity)):
    """Создать комнату-встречу и получить ссылку для приглашения.

    Если передан chatId — сразу отправляем в этот чат сообщение с карточкой
    звонка и полной ссылкой. Чат проверяем до создания комнаты, чтобы не
    оставлять висящую встречу при отказе в доступе.
    """
    title = (body.title or "").strip()[:120] or "Встреча"
    chat_id = (body.chatId or "").strip() or None
    if chat_id:
        from app.modules.chats.access import require_member

        require_member(chat_id, me)
        # В «Уведомления» и прочие служебные чаты приглашение не отправляем:
        # встреча всё равно создаётся, просто без карточки в этом чате.
        if not _meeting_invite_chat_ok(chat_id):
            chat_id = None
    token = secrets.token_urlsafe(18)
    now = _now_ms()
    meeting = {
        "token": token,
        "title": title,
        "createdBy": me.user_id,
        "creatorName": me.display_name,
        "createdAt": now,
        "expiresAt": now + MEETING_TTL_SECONDS * 1000,
        "participants": {},
    }
    with _call_state_lock():
        _save_meeting(meeting)
    logger.info("[meetings] created %s by %s", token[:8], me.user_id)
    invite = _post_meeting_invite(meeting, chat_id, me, background_tasks, body.origin) if chat_id else None
    return {
        **_public_meeting(meeting),
        "url": f"/call/{quote(token)}",
        **({"invite": invite} if invite else {}),
    }


@router.post("/api/calls/meetings/{token}/invite")
def invite_meeting(token: str, body: MeetingInvite, background_tasks: BackgroundTasks, me: Identity = Depends(current_identity)):
    """Отправить приглашение на существующую встречу в чат Шара.

    Приглашать могут создатель и вошедшие участники комнаты; гость без
    аккаунта в чат писать не может — у него остаётся копирование ссылки.
    """
    meeting = _load_meeting(token)
    if not meeting:
        raise HTTPException(status_code=404, detail="Встреча не найдена или закончилась")
    user_id = str(me.user_id)
    allowed = str(meeting.get("createdBy") or "") == user_id or any(
        isinstance(p, dict) and str(p.get("userId") or "") == user_id
        for p in (meeting.get("participants") or {}).values()
    )
    if not allowed:
        raise HTTPException(status_code=403, detail="Приглашать могут только участники встречи")
    chat_id = (body.chatId or "").strip()
    if not chat_id:
        raise HTTPException(status_code=400, detail="Не выбран чат")
    from app.modules.chats.access import require_member

    require_member(chat_id, me)
    if not _meeting_invite_chat_ok(chat_id):
        raise HTTPException(status_code=400, detail="В этот чат нельзя отправить приглашение на звонок")
    invite = _post_meeting_invite(meeting, chat_id, me, background_tasks, body.origin)
    logger.info("[meetings] invite %s to chat %s by %s", token[:8], chat_id[:8], me.user_id)
    return {"ok": True, **invite}


@router.get("/api/public/calls/{token}")
def get_meeting(token: str, me: Optional[Identity] = Depends(optional_identity)):
    """Публичная карточка встречи для экрана входа гостя."""
    meeting = _load_meeting(token)
    if not meeting:
        raise HTTPException(status_code=404, detail="Встреча не найдена или закончилась")
    removed = _prune_participants(meeting)
    if removed:
        with _call_state_lock():
            current = _load_meeting(token)
            if current:
                _prune_participants(current)
                _save_meeting(current)
    return {
        **_public_meeting(meeting),
        "me": ({"id": me.user_id, "name": me.display_name} if me else None),
        "maxParticipants": MAX_PARTICIPANTS,
    }


@router.post("/api/public/calls/{token}/join")
def join_meeting(token: str, body: MeetingJoin, me: Optional[Identity] = Depends(optional_identity)):
    """Войти в комнату. Вошедший сотрудник представится сам; гость — именем."""
    name = (me.display_name if me else (body.name or "").strip())[:60]
    if not name:
        raise HTTPException(status_code=400, detail="Введите имя, чтобы войти")

    joined_participant: Optional[Dict[str, Any]] = None
    participants: Dict[str, Any] = {}
    meeting_public: Dict[str, Any] = {}
    with _call_state_lock():
        meeting = _load_meeting(token)
        if not meeting:
            raise HTTPException(status_code=404, detail="Встреча не найдена или закончилась")
        removed = _prune_participants(meeting)
        if removed:
            _save_meeting(meeting)
        participants = meeting.get("participants") or {}
        if len(participants) >= MAX_PARTICIPANTS:
            raise HTTPException(status_code=409, detail="В комнате уже максимум участников")
        pid = "p_" + secrets.token_hex(8)
        secret = secrets.token_urlsafe(24)
        now = _now_ms()
        joined_participant = {
            "id": pid,
            "name": name,
            "userId": me.user_id if me else None,
            "guest": me is None,
            "secret": secret,
            "joinedAt": now,
            "lastSeenAt": now,
            "screenOn": False,
            "wsConnected": False,
            "pending": [],
        }
        participants[pid] = joined_participant
        meeting["participants"] = participants
        _save_meeting(meeting)
        meeting_public = _public_meeting(meeting)
        roster = _roster(meeting)

    # Новым участникам сообщаем, кто уже был. Каждый существующий участник
    # получает meeting_join и сам решает, делать ли offer (по порядку id).
    _broadcast(token, participants, {
        "type": "meeting_join",
        "participant": _public_participant(joined_participant),
        "participants": roster,
    }, exclude=joined_participant["id"])

    query = urlencode({"participant": joined_participant["id"], "key": joined_participant["secret"]})
    ice = ice_config(joined_participant["id"])
    logger.info("[meetings] join %s participant=%s guest=%s", token[:8], joined_participant["id"], joined_participant["guest"])
    return {
        "meeting": meeting_public,
        "participant": {**_public_participant(joined_participant), "secret": joined_participant["secret"]},
        "participants": roster,
        "messages": list(meeting.get("messages") or []),
        "iceServers": ice.get("iceServers") or [],
        "ws": f"/api/ws/meeting/{quote(token)}?{query}",
    }


@router.post("/api/public/calls/{token}/leave")
def leave_meeting(token: str, request: Request):
    pid = request.headers.get("x-meeting-participant", "")
    key = request.headers.get("x-meeting-key", "")
    meeting = _load_meeting(token)
    if not meeting:
        return {"ok": True}
    participant = _validate_participant(meeting, pid, key)
    if not participant:
        raise HTTPException(status_code=403, detail="Нет доступа к встрече")
    _remove_participant(token, str(participant["id"]))
    return {"ok": True}


@router.post("/api/public/calls/{token}/messages")
def meeting_message(token: str, body: MeetingMessageBody, request: Request):
    """Сообщение в чат встречи: видят все участники (сотрудники и гости), история живёт вместе со встречей."""
    pid = request.headers.get("x-meeting-participant", "")
    key = request.headers.get("x-meeting-key", "")
    meeting = _load_meeting(token)
    if not meeting:
        raise HTTPException(status_code=404, detail="Встреча не найдена или закончилась")
    participant = _validate_participant(meeting, pid, key)
    if not participant:
        raise HTTPException(status_code=403, detail="Нет доступа к встрече")
    text = (body.text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    text = text[:2000]
    message = {
        "id": "m_" + secrets.token_hex(8),
        "participantId": str(participant["id"]),
        "name": str(participant.get("name") or "Участник"),
        "userId": participant.get("userId"),
        "guest": bool(participant.get("guest")),
        "text": text,
        "createdAt": _now_ms(),
    }
    with _call_state_lock():
        current = _load_meeting(token)
        if not current:
            raise HTTPException(status_code=404, detail="Встреча закончилась")
        current_participant = (current.get("participants") or {}).get(str(participant["id"]))
        if not current_participant:
            raise HTTPException(status_code=403, detail="Участник уже вышел")
        messages = current.get("messages")
        if not isinstance(messages, list):
            messages = []
        messages.append(message)
        if len(messages) > 200:
            del messages[:len(messages) - 200]
        current["messages"] = messages
        _save_meeting(current)
        participants = current.get("participants") or {}
    _broadcast(token, participants, {"type": "meeting_message", "message": message}, exclude=str(participant["id"]))
    return {"ok": True, "message": message}


@router.post("/api/public/calls/{token}/signal")
def meeting_signal(token: str, body: MeetingSignal, request: Request):
    pid = request.headers.get("x-meeting-participant", "")
    key = request.headers.get("x-meeting-key", "")
    meeting = _load_meeting(token)
    if not meeting:
        raise HTTPException(status_code=404, detail="Встреча не найдена или закончилась")
    participant = _validate_participant(meeting, pid, key)
    if not participant:
        raise HTTPException(status_code=403, detail="Нет доступа к встрече")
    signal_type = str(body.type or "")
    if signal_type not in ("offer", "answer", "ice", "screen", "cursor"):
        raise HTTPException(status_code=400, detail="Неизвестный тип сигнала")

    if signal_type == "cursor":
        # Совместный курсор на демонстрации экрана: зритель шлёт нормализованную
        # позицию (0..1) в кадре чужого экрана, сервер раздаёт её всем остальным.
        raw = body.payload or {}
        try:
            x = float(raw.get("x"))
            y = float(raw.get("y"))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Некорректная позиция курсора")
        if not (math.isfinite(x) and math.isfinite(y)):
            raise HTTPException(status_code=400, detail="Некорректная позиция курсора")
        x = max(0.0, min(1.0, x))
        y = max(0.0, min(1.0, y))
        screen_id = str(raw.get("screenId") or "")
        participants = meeting.get("participants") or {}
        if screen_id and screen_id not in participants:
            raise HTTPException(status_code=404, detail="Экран не найден")
        _broadcast(token, participants, {
            "type": "meeting_cursor",
            "participantId": str(participant["id"]),
            "screenId": screen_id,
            "x": round(x, 5),
            "y": round(y, 5),
        }, exclude=str(participant["id"]))
        return {"ok": True}

    if signal_type == "screen":
        on = bool((body.payload or {}).get("on"))
        with _call_state_lock():
            current = _load_meeting(token)
            if not current:
                raise HTTPException(status_code=404, detail="Встреча закончилась")
            current_participant = (current.get("participants") or {}).get(str(participant["id"]))
            if not current_participant:
                raise HTTPException(status_code=403, detail="Участник уже вышел")
            current_participant["screenOn"] = on
            current_participant["lastSeenAt"] = _now_ms()
            _save_meeting(current)
            participants = current.get("participants") or {}
        _broadcast(token, participants, {
            "type": "meeting_screen",
            "participantId": str(participant["id"]),
            "on": on,
        }, exclude=str(participant["id"]))
        return {"ok": True}

    target = (meeting.get("participants") or {}).get(str(body.to or ""))
    if not target:
        raise HTTPException(status_code=404, detail="Участник не найден")
    event = {
        "type": "meeting_signal",
        "from": str(participant["id"]),
        "signalType": signal_type,
        "payload": body.payload,
    }
    if not target.get("wsConnected"):
        # Новый участник ещё не успел открыть сокет: offer, отправленный в
        # пустую очередь, потерялся бы навсегда. Копим до подключения WS.
        with _call_state_lock():
            current = _load_meeting(token)
            if not current:
                raise HTTPException(status_code=404, detail="Встреча закончилась")
            current_target = (current.get("participants") or {}).get(str(body.to or ""))
            if not current_target:
                raise HTTPException(status_code=404, detail="Участник не найден")
            if not current_target.get("wsConnected"):
                pending = current_target.setdefault("pending", [])
                pending.append(event)
                if len(pending) > 100:
                    del pending[:len(pending) - 100]
                current_target["lastSeenAt"] = _now_ms()
                _save_meeting(current)
                return {"ok": True}
    sse_manager.push(_participant_key(token, str(target["id"])), event)
    return {"ok": True}


def _origin_allowed(websocket: WebSocket) -> bool:
    settings = websocket.app.state.settings
    origin = websocket.headers.get("origin")
    if not origin:
        return True
    host = websocket.headers.get("host", "")
    return origin in settings.cors_origins or origin.split("://", 1)[-1] == host


@router.websocket("/api/ws/meeting/{token}")
async def ws_meeting(websocket: WebSocket, token: str):
    """Сокет участника встречи: только приём событий и пинг присутствия.

    Сигнализация (offer/answer/ICE) идёт HTTP-запросами; здесь нет приёма
    произвольных кадров, поэтому гостю не нужен аккаунт и сессия.
    """
    participant_id = websocket.query_params.get("participant", "")
    secret = websocket.query_params.get("key", "")
    meeting = await run_in_threadpool(_load_meeting, token)
    participant = _validate_participant(meeting, participant_id, secret) if meeting else None
    settings = websocket.app.state.settings
    if participant is None or (settings.enforce_auth and not _origin_allowed(websocket)):
        await websocket.accept()
        await websocket.close(code=1008)
        logger.warning("[meetings] ws rejected token=%s participant=%s", token[:8], participant_id[:8])
        return

    await websocket.accept()
    key = _participant_key(token, participant_id)
    local_queue = sse_manager.subscribe(key)
    try:
        local_queue.put_nowait(json.dumps({
            "type": "meeting_hello",
            "self": _public_participant(participant),
            "participants": _roster(meeting),
            "messages": list(meeting.get("messages") or []),
        }, ensure_ascii=False))
    except Exception:
        pass
    # Сразу продлеваем аренду: после StrictMode/перезагрузки новая вкладка
    # успевает подключиться раньше, чем сработает 12-секундная уборка старого сокета.
    # Заодно отдаём сигналы, накопленные, пока WS ещё не был открыт.
    try:
        pending = await run_in_threadpool(_set_ws_connected, token, participant_id, True)
        for event in pending:
            local_queue.put_nowait(json.dumps(event, ensure_ascii=False))
    except Exception:
        pass

    async def sender():
        touched_at = time.monotonic()
        while True:
            try:
                payload = await asyncio.wait_for(local_queue.get(), timeout=20.0)
                await websocket.send_text(payload)
            except asyncio.TimeoutError:
                await websocket.send_text('{"type":"ping"}')
            if time.monotonic() - touched_at > 15:
                touched_at = time.monotonic()
                await run_in_threadpool(_touch_participant, token, participant_id)

    async def receiver():
        while True:
            msg = await websocket.receive()
            if msg.get("type") == "websocket.disconnect":
                raise WebSocketDisconnect(msg.get("code") or 1000)
            raw = msg.get("text")
            if raw is None and msg.get("bytes") is not None:
                try:
                    raw = msg["bytes"].decode("utf-8")
                except Exception:
                    continue
            if not raw or raw[0] != "{":
                continue
            try:
                frame = json.loads(raw)
            except Exception:
                continue
            if isinstance(frame, dict) and frame.get("type") == "leave":
                return
            if isinstance(frame, dict) and frame.get("type") == "ping":
                await run_in_threadpool(_touch_participant, token, participant_id)

    sender_task = asyncio.ensure_future(sender())
    receiver_task = asyncio.ensure_future(receiver())
    try:
        done, pending = await asyncio.wait([sender_task, receiver_task], return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            exc = task.exception()
            if exc:
                raise exc
    except WebSocketDisconnect:
        pass
    except Exception as e:  # noqa: BLE001
        logger.warning("[meetings] ws error for %s: %s", participant_id[:8], e)
    finally:
        sse_manager.unsubscribe(key, local_queue)
        try:
            await run_in_threadpool(_set_ws_connected, token, participant_id, False)
        except Exception:
            pass
        # Даём 12 секунд на переподключение (спящий ноутбук, смена сети), и
        # только потом сообщаем комнате, что человек ушёл.
        _schedule_disconnect_cleanup(token, participant_id, _now_ms())
        logger.debug("[meetings] ws disconnected token=%s participant=%s", token[:8], participant_id[:8])
