from __future__ import annotations

import base64 as _base64
import hashlib as _hashlib

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from app.core.db import db
from app.core.security import Identity, current_identity
from app.core.storage import is_upload_name, s3_storage
from app.modules.chats.access import require_member
from app.modules.files.thumbs import is_thumbnailable

router = APIRouter()


def _inline_key(data_url: str) -> str:
    return _hashlib.sha1(data_url.encode('utf-8', 'ignore')).hexdigest()[:16]


def _externalize_inline(url: str, message_id: str) -> str:
    if isinstance(url, str) and url.startswith('data:') and message_id:
        return f"/api/messages/{message_id}/inline?h={_inline_key(url)}"
    return url


def _externalize_message(msg: dict) -> dict:
    atts = msg.get('attachments')
    if not isinstance(atts, list) or not atts:
        return msg
    mid = str(msg.get('id') or '')
    uploads = s3_storage.public_url('uploads/') if s3_storage.enabled else ''

    def attachment_url(attachment: dict):
        url = attachment.get('url')
        # Прямые адреса бакета обходили уменьшенные копии.
        if uploads and isinstance(url, str) and url.startswith(uploads):
            name = url[len(uploads):]
            if is_upload_name(name) and is_thumbnailable(name):
                return f'/api/uploads/{name}'
        return _externalize_inline(url, mid)

    return {**msg, 'attachments': [
        {**a, 'url': attachment_url(a)} if isinstance(a, dict) else a for a in atts
    ]}


@router.get("/api/messages/{message_id}/inline")
def get_inline_attachment(message_id: str, h: str, me: Identity = Depends(current_identity)):
    """Картинка, хранившаяся прямо в сообщении, — отдельным файлом (только участнику чата)."""
    row = db.conn.fetch_one("SELECT chat_id, attachments FROM messages WHERE id = %s", (message_id,))
    if row:
        require_member(str(row['chat_id']), me, allow_missing_own=False)
    atts = (row or {}).get('attachments') or []
    for a in atts if isinstance(atts, list) else []:
        url = a.get('url') if isinstance(a, dict) else None
        if isinstance(url, str) and url.startswith('data:') and _inline_key(url) == h:
            head, _, payload = url.partition(',')
            media_type = head[5:].split(';')[0] or 'application/octet-stream'
            try:
                body = _base64.b64decode(payload) if ';base64' in head else payload.encode('utf-8')
            except Exception:
                break
            return Response(content=body, media_type=media_type,
                             headers={'Cache-Control': 'public, max-age=31536000, immutable'})
    raise HTTPException(status_code=404, detail="Attachment not found")
