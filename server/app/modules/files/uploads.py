from __future__ import annotations

import asyncio
import io
import logging
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from threading import BoundedSemaphore
from typing import List, Optional, Sequence

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from app.config import settings
from app.core import schema
from app.core.db import db
from app.core.security import Identity, current_identity
from app.core.storage import (
    UPLOAD_DIR,
    is_upload_name,
    new_upload_name,
    s3_storage,
    safe_name,
)
from app.modules.files import thumbs as media_thumbs

router = APIRouter()

logger = logging.getLogger(__name__)
_PHOTO_WARMUP = BoundedSemaphore(2)
_PHOTO_WARMUP_MAX_BYTES = 24 * 1024 * 1024

# Реестр загрузок: кто и когда загрузил файл и попал ли он в сообщение. Нужен,
# чтобы убирать «сирот» — файлы, которые до сервера дошли, а в чат так и не ушли
# (вкладку закрыли, черновик бросили). Чужие и уже использованные не трогаем.
schema.register("uploads", """
CREATE TABLE IF NOT EXISTS uploads (
    name       TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    size       BIGINT NOT NULL DEFAULT 0,
    mime       TEXT NOT NULL DEFAULT '',
    origin     TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    used_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_uploads_orphans ON uploads(created_at) WHERE used_at IS NULL;
""")

_ORPHAN_DAYS = 30
_UPLOAD_URL_RE = re.compile(r"/api/uploads/([^/?#]+)")


def _uploads_ready() -> bool:
    from app.modules.workspace.store import table_ready

    return table_ready("uploads")


def upload_names(urls: Sequence[str]) -> List[str]:
    """Имена наших загрузок из ссылок /api/uploads/…; чужие адреса и пути отбрасываем."""
    names: List[str] = []
    for url in urls or []:
        match = _UPLOAD_URL_RE.search(str(url))
        name = match.group(1) if match else ""
        if name and is_upload_name(name) and name not in names:
            names.append(name)
    return names


def record_upload(name: str, user_id: str, size: int, mime: Optional[str], origin: Optional[str]) -> None:
    """Запомнить загрузку. Реестр — подсказка для уборки, поэтому его сбой не отменяет саму загрузку."""
    if not _uploads_ready():
        return
    try:
        db.conn.execute_query(
            "INSERT INTO uploads (name, user_id, size, mime, origin) VALUES (%s, %s, %s, %s, %s) "
            "ON CONFLICT (name) DO NOTHING",
            (name, str(user_id), int(size or 0), (mime or "")[:120], (origin or "")[:40]),
        )
    except Exception:
        logger.warning("[Upload] не записал загрузку %s в реестр", name, exc_info=True)


def mark_uploads_used(attachments: Optional[Sequence[dict]]) -> None:
    """Файл попал в сообщение — он больше не сирота. Ошибка здесь не должна ломать отправку."""
    urls = [str((a or {}).get("url") or "") for a in (attachments or []) if isinstance(a, dict)]
    names = upload_names(urls)
    if not names or not _uploads_ready():
        return
    try:
        db.conn.execute_query(
            "UPDATE uploads SET used_at = now() WHERE used_at IS NULL AND name = ANY(%s)", (names,)
        )
    except Exception:
        logger.warning("[Upload] не отметил использованные загрузки", exc_info=True)


def _in_messages(name: str) -> bool:
    """Страховка перед удалением: файл мог попасть в сообщение, а отметка — не дойти."""
    try:
        return bool(db.conn.fetch_one("SELECT 1 FROM messages WHERE attachments::text LIKE %s LIMIT 1", (f"%{name}%",)))
    except Exception:
        return True  # не знаем — оставляем файл


def _delete_upload_file(name: str) -> None:
    """Удалить сам файл и его превью (S3 или локальный диск)."""
    try:
        if s3_storage.enabled:
            s3_storage.delete_object(f"uploads/{name}")
            for width in (320, 640):
                try:
                    s3_storage.delete_object(media_thumbs.cache_key(name, width))
                except Exception:
                    pass
        else:
            (UPLOAD_DIR / "uploads" / name).unlink(missing_ok=True)
            for width in (320, 640):
                (UPLOAD_DIR / media_thumbs.cache_key(name, width)).unlink(missing_ok=True)
    except Exception:
        logger.warning("[Upload] не удалось удалить файл %s", name, exc_info=True)


def _drop_orphans(names: Sequence[str], user_id: Optional[str] = None) -> int:
    """Удалить загрузки, которые не попали в сообщение. user_id — только свои."""
    if not names or not _uploads_ready():
        return 0
    removed = 0
    for name in names:
        try:
            if user_id is None:
                row = db.conn.fetch_one(
                    "SELECT name FROM uploads WHERE name = %s AND used_at IS NULL", (name,)
                )
            else:
                # Черновик чата: только загрузки самого чата, файлы «Файлов» и Офиса не трогаем.
                row = db.conn.fetch_one(
                    "SELECT name FROM uploads WHERE name = %s AND user_id = %s AND used_at IS NULL AND origin = 'chat'",
                    (name, str(user_id)),
                )
            if not row or _in_messages(name):
                continue
            db.conn.execute_query("DELETE FROM uploads WHERE name = %s", (name,))
            _delete_upload_file(name)
            removed += 1
        except Exception:
            logger.warning("[Upload] не удалось убрать сироту %s", name, exc_info=True)
    return removed


def sweep_orphan_uploads(days: int = _ORPHAN_DAYS, limit: int = 500) -> int:
    """Убрать брошенные загрузки чата: они не попали ни в одно сообщение и лежат дольше срока."""
    if not _uploads_ready():
        return 0
    try:
        rows = db.conn.fetch_all(
            "SELECT name FROM uploads WHERE used_at IS NULL AND origin = 'chat' "
            "AND created_at < now() - make_interval(days => %s) ORDER BY created_at LIMIT %s",
            (int(days), int(limit)),
        )
    except Exception:
        logger.warning("[Upload] не смог выбрать сирот", exc_info=True)
        return 0
    return _drop_orphans([str(row["name"]) for row in rows or []])


async def cleanup_loop() -> None:
    """Раз в несколько часов — тихая уборка. Первый проход не на старте: даём сервису подняться."""
    await asyncio.sleep(10 * 60)
    while True:
        try:
            removed = await run_in_threadpool(sweep_orphan_uploads)
            if removed:
                logger.info("[Upload] убрал осиротевшие загрузки: %s", removed)
        except Exception:
            logger.warning("[Upload] уборка сирот не удалась", exc_info=True)
        await asyncio.sleep(6 * 3600)


class DiscardUploads(BaseModel):
    urls: List[str] = []


def _get_upload_size(upload: UploadFile) -> int:
    stream = upload.file
    current_pos = stream.tell()
    stream.seek(0, os.SEEK_END)
    size = stream.tell()
    stream.seek(current_pos)
    return int(size)


_ffmpeg_missing_warned = False
_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".svg"}


def _transcode_voice_to_aac(content: bytes, filename: str) -> Optional[tuple]:
    """Voice notes are recorded client-side in whatever the browser's
    MediaRecorder supports — audio/webm;codecs=opus on Chrome/Firefox/Android,
    audio/mp4 (AAC) on Safari/iOS. iOS Safari cannot decode WebM at all (no
    container support, not a missing-codec issue), so a voice message
    recorded on Android played silence-with-runaway-timer on an iPhone: the
    <audio> element never manages to parse the container, so 'ended' never
    fires and currentTime free-runs. Re-encoding every WebM/Ogg voice note to
    AAC-in-M4A server-side (a format every platform here already plays) fixes
    playback for everyone, not just a client-side workaround.
    Returns (new_content_bytes, new_filename, content_type) or None if
    transcoding wasn't needed/possible (missing ffmpeg on the server is
    logged once and treated as a no-op, not a hard failure — voice messages
    keep working exactly as before until ffmpeg is installed)."""
    global _ffmpeg_missing_warned
    ext = Path(filename).suffix.lower()
    if not filename.startswith('voice-') or ext not in ('.webm', '.ogg'):
        return None
    if not shutil.which('ffmpeg'):
        if not _ffmpeg_missing_warned:
            _ffmpeg_missing_warned = True
            logger.warning(
                "[Upload] ffmpeg not found on PATH — voice messages recorded as "
                "WebM/Opus (Chrome/Firefox/Android) will be silent on iOS Safari. "
                "Install ffmpeg on the server (apt install ffmpeg) to fix this."
            )
        return None
    with tempfile.TemporaryDirectory() as tmp:
        in_path = Path(tmp) / filename
        in_path.write_bytes(content)
        out_path = in_path.with_suffix('.m4a')
        try:
            result = subprocess.run(
                ['ffmpeg', '-y', '-i', str(in_path), '-vn', '-c:a', 'aac', '-b:a', '64k', str(out_path)],
                capture_output=True, timeout=30,
            )
        except Exception as e:
            logger.error(f"[Upload] Voice transcode to AAC failed: {e}")
            return None
        if result.returncode != 0 or not out_path.exists():
            logger.error(f"[Upload] ffmpeg exited {result.returncode}: {result.stderr.decode(errors='replace')[:300]}")
            return None
        new_filename = Path(filename).with_suffix('.m4a').name
        return out_path.read_bytes(), new_filename, 'audio/mp4'


# Uploaded files are served back from this app's own origin (see
# get_uploaded_file below), so anything the browser would execute as HTML —
# an uploaded .html page, or an .svg (SVG can carry <script>) — is a stored
# XSS vector: upload once, share the resulting /api/uploads/... link, and it
# runs as this origin for whoever opens it. Neither the upload nor S3 path
# actually needs the original content-type for these — they're served for
# download, not rendered — so both are normalized to a inert type.
_HTML_EXECUTABLE_EXTENSIONS = {'.html', '.htm', '.xhtml', '.shtml', '.svg', '.svgz', '.xml', '.mhtml'}


# SVG показываем как картинку (в <img> он скриптов не исполняет), но только через наш адрес и с жёсткой песочницей:
# откроют адрес напрямую — страница без скриптов, форм и доступа к нашему origin. Хранится он по-прежнему как
# application/octet-stream, поэтому прямая ссылка на S3 в <img> не рисуется — наружу отдаём адрес /api/uploads/….
_SVG_EXTENSIONS = {'.svg', '.svgz'}
_SVG_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
    'Cache-Control': 'public, max-age=3600',
}


def _is_svg(name: str) -> bool:
    return Path(name or '').suffix.lower() in _SVG_EXTENSIONS


def _neutralize_html_content_type(filename: str, content_type: Optional[str]) -> Optional[str]:
    ext = Path(filename or '').suffix.lower()
    ct = (content_type or '').lower()
    if ext in _HTML_EXECUTABLE_EXTENSIONS or ct in ('text/html', 'application/xhtml+xml', 'image/svg+xml'):
        return 'application/octet-stream'
    return content_type


def _upload_limit() -> int:
    """0 (или отрицательное) — без ограничения размера."""
    try:
        return max(0, int(settings.max_upload_bytes or 0))
    except (TypeError, ValueError):
        return 0


async def _read_limited(file: UploadFile) -> bytes:
    """Читает тело загрузки, не позволяя ему вырасти выше лимита (а не после того, как оно в памяти)."""
    limit = _upload_limit()
    chunks, total = [], 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if limit and total > limit:
            raise HTTPException(status_code=413, detail="Файл слишком большой")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/api/upload")
async def upload_file(request: Request, background: BackgroundTasks, file: UploadFile = File(...), me: Identity = Depends(current_identity)):
    """Загрузка файла в S3 или на локальный диск, если S3 не настроен."""
    orig_filename = file.filename or ""
    content = await _read_limited(file)
    content_type = file.content_type

    transcoded = await run_in_threadpool(_transcode_voice_to_aac, content, orig_filename)
    effective_filename = orig_filename
    if transcoded:
        content, effective_filename, content_type = transcoded

    result = await run_in_threadpool(save_upload_bytes, effective_filename, content, content_type, me.user_id)
    name = Path(result["key"]).name
    record_upload(name, me.user_id, len(content), content_type, request.query_params.get("origin"))
    if len(content) <= _PHOTO_WARMUP_MAX_BYTES and media_thumbs.available() and media_thumbs.is_thumbnailable(name):
        background.add_task(_warm_photo, name, content)
    return result


_S3_PART_BYTES = 8 * 1024 * 1024


async def _stream_s3_multipart(request: Request, key: str, content_type: str) -> int:
    """Потоково кладёт тело запроса в S3 частями: большой видеоролик не держится в памяти целиком."""
    client = s3_storage._client
    if client is None:
        raise HTTPException(status_code=502, detail="S3 не настроен")
    bucket = s3_storage.bucket
    upload_id = ""
    parts: List[dict] = []
    buf = bytearray()
    total = 0
    part_no = 1

    async def start() -> None:
        nonlocal upload_id
        created = await run_in_threadpool(
            client.create_multipart_upload, Bucket=bucket, Key=key, ACL="public-read",
            ContentType=content_type or "application/octet-stream",
        )
        upload_id = created["UploadId"]

    async def flush() -> None:
        nonlocal part_no
        body = bytes(buf)
        buf.clear()
        res = await run_in_threadpool(
            client.upload_part, Bucket=bucket, Key=key, UploadId=upload_id, PartNumber=part_no, Body=body,
        )
        parts.append({"ETag": res["ETag"], "PartNumber": part_no})
        part_no += 1

    async def abort() -> None:
        if not upload_id:
            return
        try:
            await run_in_threadpool(client.abort_multipart_upload, Bucket=bucket, Key=key, UploadId=upload_id)
        except Exception:  # noqa: BLE001
            pass

    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            buf.extend(chunk)
            if len(buf) >= _S3_PART_BYTES:
                if not upload_id:
                    await start()
                await flush()
        if not upload_id:
            # Всё тело (включая пустой файл) уместилось в один кусок — без multipart-обвязки.
            await run_in_threadpool(s3_storage.upload_fileobj, io.BytesIO(bytes(buf)), key, content_type)
            return total
        if buf:
            await flush()
        await run_in_threadpool(
            client.complete_multipart_upload, Bucket=bucket, Key=key, UploadId=upload_id,
            MultipartUpload={"Parts": parts},
        )
        return total
    except HTTPException:
        await abort()
        raise
    except Exception as exc:
        await abort()
        logger.exception("[Upload] S3 multipart upload failed for %s", key)
        raise HTTPException(status_code=502, detail="Не удалось сохранить файл") from exc


@router.post("/api/upload/raw")
async def upload_raw(request: Request, background: BackgroundTasks, me: Identity = Depends(current_identity)):
    """Загрузка сырым телом запроса, без multipart и без буферизации в памяти.

    Видео в чаты может быть очень большим: тело идёт потоком на диск или частями в S3, размер не ограничен.
    Имя файла — в query name, тип — в Content-Type."""
    orig_filename = Path(str(request.query_params.get("name") or "").strip()).name
    if not orig_filename or orig_filename in (".", "..") or "\x00" in orig_filename:
        raise HTTPException(status_code=400, detail="Нужно имя файла (name)")
    content_type = str(request.headers.get("content-type") or "application/octet-stream")
    if content_type.startswith("multipart/"):
        content_type = "application/octet-stream"
    effective_filename = orig_filename
    key = ""

    # Голосовые заметки по-прежнему перекодируем в AAC для iOS.
    if orig_filename.startswith("voice-") and Path(orig_filename).suffix.lower() in (".webm", ".ogg"):
        chunks = []
        async for chunk in request.stream():
            if chunk:
                chunks.append(chunk)
        content = b"".join(chunks)
        transcoded = await run_in_threadpool(_transcode_voice_to_aac, content, orig_filename)
        if transcoded:
            content, effective_filename, content_type = transcoded
        result = await run_in_threadpool(save_upload_bytes, effective_filename, content, content_type, me.user_id)
        size = len(content)
    else:
        content_type = _neutralize_html_content_type(effective_filename, content_type)
        unique_filename = new_upload_name(effective_filename)
        key = f"uploads/{unique_filename}"
        ftype = "image" if Path(effective_filename).suffix.lower() in _IMAGE_EXTENSIONS else "file"
        proxy_url = f"/api/uploads/{unique_filename}"
        if not s3_storage.enabled:
            local_path = UPLOAD_DIR / "uploads" / unique_filename
            local_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = local_path.with_suffix(local_path.suffix + ".part")
            size = 0
            try:
                with tmp.open("wb") as fh:
                    async for chunk in request.stream():
                        if chunk:
                            size += len(chunk)
                            fh.write(chunk)
                tmp.replace(local_path)
            finally:
                tmp.unlink(missing_ok=True)
            logger.info("[Upload] local %s (%d bytes) by %s", key, size, me.user_id)
            result = {"success": True, "url": proxy_url, "filename": effective_filename, "key": key,
                      "size": size, "storage": "local", "type": ftype}
        else:
            size = await _stream_s3_multipart(request, key, content_type)
            logger.info("[Upload] s3 (raw) %s (%d bytes) by %s", key, size, me.user_id)
            result = {"success": True, "url": proxy_url, "filename": effective_filename, "key": key,
                      "size": size, "storage": "s3", "type": ftype}
    name = Path(result["key"]).name
    record_upload(name, me.user_id, int(size), content_type, request.query_params.get("origin"))
    if size <= _PHOTO_WARMUP_MAX_BYTES and media_thumbs.available() and media_thumbs.is_thumbnailable(name):
        background.add_task(_warm_photo, name)
    return result


@router.post("/api/uploads/discard")
def discard_uploads(body: DiscardUploads, me: Identity = Depends(current_identity)):
    """Убрать свои загрузки, которые так и не попали в сообщение (удалённый черновик).

    Только свои, только неиспользованные и только если файла нет ни в одном
    сообщении — чужую переписку этим запросом не тронуть."""
    deleted = _drop_orphans(upload_names(body.urls), user_id=me.user_id)
    return {"deleted": deleted}


def save_upload_bytes(effective_filename: str, content: bytes, content_type: Optional[str], user_id: str) -> dict:
    """Сохранить готовые байты как загрузку (S3 или локальный диск) — для ручки загрузки и для того, что делают
    агенты «Ядра» (картинки): у файла тот же адрес /api/uploads/…, что у вложений чата."""
    content_type = _neutralize_html_content_type(effective_filename, content_type)
    unique_filename = new_upload_name(effective_filename)
    key = f"uploads/{unique_filename}"
    proxy_url = f"/api/uploads/{unique_filename}"
    ftype = "image" if Path(effective_filename).suffix.lower() in _IMAGE_EXTENSIONS else "file"

    if not s3_storage.enabled:
        local_path = UPLOAD_DIR / "uploads" / unique_filename
        local_path.parent.mkdir(parents=True, exist_ok=True)
        local_path.write_bytes(content)
        logger.info("[Upload] local %s (%d bytes) by %s", key, len(content), user_id)
        return {"success": True, "url": proxy_url, "filename": effective_filename, "key": key,
                "size": len(content), "storage": "local", "type": ftype}
    try:
        size = s3_storage.upload_fileobj(io.BytesIO(content), key, content_type)
    except Exception:
        logger.exception("[Upload] S3 upload failed for %s", key)
        raise HTTPException(status_code=502, detail="Не удалось сохранить файл")
    logger.info("[Upload] s3 %s (%d bytes) by %s", key, size, user_id)
    return {"success": True, "url": proxy_url, "filename": effective_filename, "key": key,
            "size": size, "storage": "s3", "type": ftype}


class PresignRequest(BaseModel):
    filename: str
    content_type: str


@router.post("/api/upload/presign")
def presign_upload(req: PresignRequest, me: Identity = Depends(current_identity)):
    """Подписанный PUT-адрес (S3) или локальный PUT на наш сервер — для загрузки с реальным прогрессом."""
    unique_filename = new_upload_name(req.filename)
    key = f"uploads/{unique_filename}"

    if not s3_storage.enabled:
        (UPLOAD_DIR / "uploads").mkdir(parents=True, exist_ok=True)
        return {"presigned_url": f"/api/upload/local/{unique_filename}", "key": key,
                "public_url": f"/api/uploads/{unique_filename}"}
    try:
        content_type = _neutralize_html_content_type(req.filename, req.content_type) or "application/octet-stream"
        return {"presigned_url": s3_storage.generate_presigned_put_url(key, content_type), "key": key,
                "public_url": f"/api/uploads/{unique_filename}" if _is_svg(unique_filename) else s3_storage.public_url(key)}
    except Exception:
        logger.exception("[Upload/Presign] failed")
        raise HTTPException(status_code=502, detail="Не удалось подготовить загрузку")


@router.put("/api/upload/local/{filename}")
async def local_upload_put(filename: str, request: Request, me: Identity = Depends(current_identity)):
    """Приём бинарного PUT для локального диска (когда S3 выключен).

    Пишем только под именем, выданным presign (uuid[.ext]), и только в новый файл:
    раньше можно было перезаписать любой уже загруженный файл."""
    safe = safe_name(filename)
    if not is_upload_name(safe):
        raise HTTPException(status_code=400, detail="Invalid filename")
    local_path = UPLOAD_DIR / "uploads" / safe
    local_path.parent.mkdir(parents=True, exist_ok=True)
    if local_path.exists():
        raise HTTPException(status_code=409, detail="Файл уже существует")
    limit = _upload_limit()
    declared = request.headers.get("content-length")
    if limit and declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail="Файл слишком большой")
    total = 0
    tmp = local_path.with_suffix(local_path.suffix + ".part")
    try:
        with tmp.open("wb") as fh:
            async for chunk in request.stream():
                total += len(chunk)
                if limit and total > limit:
                    raise HTTPException(status_code=413, detail="Файл слишком большой")
                fh.write(chunk)
        tmp.replace(local_path)
    finally:
        tmp.unlink(missing_ok=True)
    return {"ok": True}


class UploadCompleteRequest(BaseModel):
    key: str
    filename: str
    content_type: str
    size: int
    origin: str = ""


@router.post("/api/upload/complete")
def complete_upload(req: UploadCompleteRequest, background: BackgroundTasks, me: Identity = Depends(current_identity)):
    """Подтверждение загрузки: ACL в S3 либо локальный адрес.

    key принимаем только вида uploads/<uuid>[.ext]: иначе можно было бы выставить
    public-read на любой объект бакета."""
    prefix, _, name = req.key.partition("/")
    if prefix != "uploads" or not is_upload_name(name):
        raise HTTPException(status_code=400, detail="Invalid key")
    make_preview = media_thumbs.available() and media_thumbs.is_thumbnailable(name)
    proxy_url = f"/api/uploads/{name}"
    if not s3_storage.enabled:
        path = UPLOAD_DIR / "uploads" / name
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Файл не загружен")
        actual_size = path.stat().st_size
        record_upload(name, me.user_id, actual_size, req.content_type, req.origin)
        if make_preview and actual_size <= _PHOTO_WARMUP_MAX_BYTES:
            background.add_task(_warm_photo, name)
        return {"success": True, "url": proxy_url, "filename": req.filename, "key": req.key,
                "size": actual_size, "storage": "local"}
    try:
        s3_storage.set_public_acl(req.key)
        try:
            head = s3_storage._client.head_object(Bucket=s3_storage.bucket, Key=req.key)
            actual_size = int(head.get("ContentLength", req.size))
        except Exception:
            actual_size = req.size
        record_upload(name, me.user_id, actual_size, req.content_type, req.origin)
        if make_preview and actual_size <= _PHOTO_WARMUP_MAX_BYTES:
            background.add_task(_warm_photo, name)
        return {"success": True, "url": f"/api/uploads/{name}" if make_preview or _is_svg(req.key) else s3_storage.public_url(req.key), "filename": req.filename,
                "key": req.key, "size": actual_size, "storage": "s3"}
    except Exception:
        logger.exception("[Upload/Complete] failed for %s", req.key)
        raise HTTPException(status_code=502, detail="Не удалось завершить загрузку")


def _read_photo(name: str) -> Optional[bytes]:
    if s3_storage.enabled:
        obj = s3_storage.get_object(f"uploads/{name}")
        if not obj:
            return None
        stream = obj['Body']
        try:
            return stream.read()
        finally:
            stream.close()
    path = UPLOAD_DIR / "uploads" / name
    return path.read_bytes() if path.exists() else None


def _write_thumbnail(key: str, content: bytes):
    if s3_storage.enabled:
        s3_storage.upload_fileobj(io.BytesIO(content), key, content_type='image/webp')
        return
    cached = UPLOAD_DIR / key
    cached.parent.mkdir(parents=True, exist_ok=True)
    # GET сможет увидеть файл только после окончания записи.
    tmp = tempfile.NamedTemporaryFile(dir=cached.parent, delete=False)
    path = Path(tmp.name)
    try:
        with tmp:
            tmp.write(content)
        path.replace(cached)
    finally:
        path.unlink(missing_ok=True)


def _warm_photo(name: str, data: Optional[bytes] = None):
    if not _PHOTO_WARMUP.acquire(blocking=False):
        return
    try:
        data = data if data is not None else _read_photo(name)
        if data:
            for width in (320, 640):
                made = media_thumbs.make_thumbnail(data, width)
                if made:
                    _write_thumbnail(media_thumbs.cache_key(name, width), made[0])
    except Exception:
        logger.warning("[thumbs] warmup failed for %s", name, exc_info=True)
    finally:
        _PHOTO_WARMUP.release()


@router.get("/api/thumbs/{width}/{filename}")
def get_thumbnail(width: int, filename: str):
    """Уменьшенная копия загруженной картинки (WebP). Готовую копию храним
    рядом с оригиналом (S3 или диск) и дальше отдаём сразу. Не картинка,
    анимация или нет Pillow — перенаправляем на оригинал."""
    from fastapi.responses import RedirectResponse
    safe = safe_name(filename)
    original_url = f"/api/uploads/{safe}"
    if not media_thumbs.available() or not media_thumbs.is_thumbnailable(safe):
        return RedirectResponse(original_url, status_code=302)
    w = media_thumbs.pick_width(width)
    key = media_thumbs.cache_key(safe, w)
    cache_headers = {'Cache-Control': 'public, max-age=31536000, immutable'}

    if s3_storage.enabled:
        try:
            s3_storage._client.head_object(Bucket=s3_storage.bucket, Key=key)
            return RedirectResponse(s3_storage.public_url(key), status_code=302, headers=cache_headers)
        except Exception:
            pass
    else:
        cached = UPLOAD_DIR / key
        if cached.exists():
            return FileResponse(str(cached), media_type='image/webp', headers=cache_headers)
    data = _read_photo(safe)
    if data is None:
        raise HTTPException(status_code=404, detail="File not found")
    made = media_thumbs.make_thumbnail(data, w)
    if not made:
        return RedirectResponse(original_url, status_code=302)
    body, tw, th = made
    try:
        _write_thumbnail(key, body)
    except Exception as e:
        logger.warning(f"[thumbs] cache write failed for {key}: {e}")
    return Response(content=body, media_type='image/webp', headers={**cache_headers, 'X-Image-Size': f"{tw}x{th}"})


def _serve_svg(safe: str) -> Response:
    media_type = 'image/svg+xml'
    headers = dict(_SVG_HEADERS)
    if safe.lower().endswith('.svgz'):
        headers['Content-Encoding'] = 'gzip'
    if not s3_storage.enabled:
        local_path = UPLOAD_DIR / "uploads" / safe
        if not local_path.exists():
            raise HTTPException(status_code=404, detail="File not found locally")
        return FileResponse(str(local_path), media_type=media_type, headers=headers)
    obj = s3_storage.get_object(f"uploads/{safe}")
    if not obj:
        raise HTTPException(status_code=404, detail="File not found")
    return Response(content=obj['Body'].read(), media_type=media_type, headers=headers)


@router.get("/api/uploads/{filename}")
def get_uploaded_file(filename: str):
    """Serve an uploaded file: stream from S3, or serve from local disk."""

    safe = safe_name(filename)

    if _is_svg(safe):
        return _serve_svg(safe)

    if not s3_storage.enabled:
        local_path = UPLOAD_DIR / "uploads" / safe
        if local_path.exists():
            headers = {'X-Content-Type-Options': 'nosniff'}
            if Path(safe).suffix.lower() in _HTML_EXECUTABLE_EXTENSIONS:
                headers['Content-Disposition'] = f'attachment; filename="{safe}"'
                return FileResponse(str(local_path), media_type='application/octet-stream', headers=headers)
            return FileResponse(str(local_path), headers=headers)
        raise HTTPException(status_code=404, detail="File not found locally")

    # Files are stored with public-read ACL — redirect directly to S3,
    # bypassing server proxying which caused multi-minute delays for large files.
    from fastapi.responses import RedirectResponse
    key = f"uploads/{safe}"
    direct_url = s3_storage.public_url(key)
    return RedirectResponse(url=direct_url, status_code=302)
