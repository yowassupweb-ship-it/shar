"""ICE для P2P-звонков: какие STUN/TURN-серверы дать браузеру и с какими кредами.

Звонки в Шаре — прямой WebRTC между участниками (mesh), без SFU: сервер только
пересылает offer/answer/ICE и ведёт состав комнаты (см. signaling.py). Чтобы
соединение установилось за NAT и в мобильных сетях, клиенту нужен TURN. Здесь —
единственное место, где он получает ICE-конфиг.

TURN-креды короткоживущие (TURN REST API, он же use-auth-secret в coturn):
    username = "<срок>:<user_id>"
    credential = base64(HMAC-SHA1(secret, username))
coturn проверяет ровно этот расчёт. Секрет знают только бэкенд и coturn; в
браузер уходит пара, которая живёт минуты, а не общий пароль навсегда.

Если TURN не настроен, отдаём только STUN и честно говорим turn=false: звонки
сработают в простых сетях, но за симметричным NAT — нет.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Response

from app.config import settings
from app.core.security import Identity, current_identity

router = APIRouter()

logger = logging.getLogger(__name__)
_missing_turn_warned = False


def turn_credential(secret: str, user_id: str, ttl: int, now: Optional[int] = None) -> Dict[str, str]:
    """Временный логин/пароль для coturn (TURN REST API)."""
    expiry = int(now if now is not None else time.time()) + int(ttl)
    username = f"{expiry}:{user_id}"
    digest = hmac.new(secret.encode("utf-8"), username.encode("utf-8"), hashlib.sha1).digest()
    return {"username": username, "credential": base64.b64encode(digest).decode("ascii")}


def ice_config(user_id: str, now: Optional[int] = None) -> Dict[str, Any]:
    """Собрать ответ для RTCPeerConnection. Чистая функция — удобно тестировать."""
    global _missing_turn_warned

    servers: List[Dict[str, Any]] = []
    stun = [str(url) for url in settings.stun_urls if str(url).strip()]
    turn = [str(url) for url in settings.turn_urls if str(url).strip()]

    if stun:
        servers.append({"urls": stun})

    ephemeral = bool(turn and settings.turn_secret)
    static = bool(turn and not ephemeral and settings.turn_user and settings.turn_password)
    if turn and (ephemeral or static):
        if ephemeral:
            creds = turn_credential(settings.turn_secret, str(user_id), settings.turn_ttl, now)
        else:
            creds = {"username": settings.turn_user, "credential": settings.turn_password}
        servers.append({"urls": turn, **creds})
    elif not _missing_turn_warned:
        _missing_turn_warned = True
        logger.warning(
            "[calls] TURN не настроен (SHAR_TURN_URLS/SHAR_TURN_SECRET): звонки будут "
            "работать только в сетях без симметричного NAT"
        )

    return {
        "iceServers": servers,
        "policy": "all",
        "turn": bool(ephemeral or static),
        "ephemeral": ephemeral,
        "ttl": int(settings.turn_ttl) if ephemeral else 0,
    }


@router.get("/api/calls/ice")
def get_ice_servers(response: Response, me: Identity = Depends(current_identity)):
    """ICE-конфиг для текущего пользователя.

    Креды короткоживущие и выписаны на него одного, поэтому кэшировать ответ
    нельзя: браузер запрашивает его перед каждым звонком (и после ttl секунд)."""
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return ice_config(me.user_id)
