"""Клиент API Ideogram (v2): проверка ключа и генерация картинки.

Ключ у каждого человека свой, хранится в core_accounts (как Gemini и DeepSeek), наружу не отдаётся.
Генерация синхронная: Ideogram возвращает ссылку на картинку, которую надо сразу скачать —
ссылки живут ограниченное время. Здесь же перевод форматов Студии в размеры Ideogram 4.6.
"""

from __future__ import annotations

from typing import Optional

import requests

API = "https://api.ideogram.ai"
GENERATE = f"{API}/v2/image/generate"
MODELS = [{"id": "ideogram-4-6", "label": "Ideogram 4.6"}]
DEFAULT_MODEL = MODELS[0]["id"]

# Форматы Студии → размер Ideogram 4.6 (обе стороны кратны 32, до 4096×4096, формат не круче 6:1).
SIZES = {
    "1:1": "1024x1024",
    "4:3": "1024x768",
    "3:4": "768x1024",
    "16:9": "1024x576",
    "9:16": "576x1024",
    "3:2": "1152x768",
    "2:3": "768x1152",
    "4:5": "768x960",
    "5:4": "960x768",
    "21:9": "1344x576",
}
MAX_IMAGE_BYTES = 40 * 1024 * 1024
MAX_SOURCES = 5


class IdeogramError(RuntimeError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _message(res: requests.Response) -> str:
    """Текст ошибки Ideogram: строка, {"error": ...} или {"detail": ...}."""
    try:
        body = res.json()
    except ValueError:
        return ""
    if isinstance(body, dict):
        for key in ("error", "detail", "message"):
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:240]
            if isinstance(value, dict):
                nested = value.get("message") or value.get("error")
                if isinstance(nested, str) and nested.strip():
                    return nested.strip()[:240]
    return ""


def _http_error(res: requests.Response, *, action: str) -> IdeogramError:
    detail = _message(res)
    suffix = f": {detail}" if detail else ""
    if res.status_code in (401, 403):
        return IdeogramError("Ideogram не принял ключ — проверьте его в Настройки → Ядро", 400)
    if res.status_code == 402:
        return IdeogramError("На счёте Ideogram не хватает кредитов — пополните баланс в Ideogram", 400)
    if res.status_code == 422:
        return IdeogramError("Ideogram отклонил запрос по правилам безопасности — измените описание", 400)
    if res.status_code == 429:
        return IdeogramError("Ideogram перегружен — попробуйте ещё раз через минуту", 429)
    if res.status_code == 400:
        return IdeogramError(f"Ideogram не принял запрос{suffix}", 400)
    if res.status_code >= 500:
        return IdeogramError(f"Ideogram временно недоступен (код {res.status_code})", 502)
    return IdeogramError(f"Ideogram {action}: ошибка {res.status_code}{suffix}", 502)


def verify_key(key: str) -> None:
    """Проверяет ключ пробным dry_run: Ideogram считает цену, но ничего не рисует и не списывает."""
    url = f"{GENERATE}/{DEFAULT_MODEL}"
    try:
        res = requests.post(
            url,
            params={"dry_run": "true"},
            headers={"Api-Key": key},
            json={"prompt": "A simple test image of a circle", "size": "1024x1024", "quality": "very_low"},
            timeout=20,
        )
    except requests.RequestException as exc:
        raise IdeogramError(f"Ideogram не ответил: {exc.__class__.__name__}", 502) from exc
    if not res.ok:
        raise _http_error(res, action="проверил ключ")


def size_for(aspect: str, *, has_parent: bool = False) -> str:
    aspect = (aspect or "").strip()
    if aspect in SIZES:
        return SIZES[aspect]
    if has_parent:
        return "source"
    return "1024x1024"


def quality_for(effort: str) -> str:
    return effort if effort in ("low", "medium", "high") else "medium"


def generate(
    key: str,
    model: str,
    prompt: str,
    *,
    aspect: str = "",
    effort: str = "",
    sources: Optional[list[tuple[str, bytes, str]]] = None,
    has_parent: bool = False,
) -> bytes:
    """Рисует одну картинку Ideogram и сразу скачивает её (ссылка Ideogram живёт недолго)."""
    if model not in {m["id"] for m in MODELS}:
        raise IdeogramError("Неизвестная модель Ideogram", 400)
    prompt = (prompt or "").strip()
    if not prompt:
        raise IdeogramError("Опишите, что нарисовать", 400)
    payload = {
        "prompt": prompt,
        "size": size_for(aspect, has_parent=has_parent),
        "quality": quality_for(effort),
        "magic_prompt": "auto",
        "num_images": 1,
    }
    files_in = [s for s in (sources or []) if s and s[1]][:MAX_SOURCES]
    url = f"{GENERATE}/{model}"
    try:
        if files_in:
            data = {k: str(v) for k, v in payload.items()}
            files = []
            for index, (name, raw, mime) in enumerate(files_in, start=1):
                ext = ".png" if mime == "image/png" else ".jpg" if mime == "image/jpeg" else ".webp" if mime == "image/webp" else ""
                safe = "".join(ch for ch in (name or "") if ch.isalnum() or ch in "-_")[:40] or f"source-{index}"
                files.append(("images", (f"{safe}{ext}", raw, mime or "image/png")))
            res = requests.post(url, headers={"Api-Key": key}, data=data, files=files, timeout=180)
        else:
            res = requests.post(url, headers={"Api-Key": key, "Content-Type": "application/json"}, json=payload, timeout=180)
    except requests.RequestException as exc:
        raise IdeogramError(f"Ideogram не ответил: {exc.__class__.__name__}", 502) from exc
    if not res.ok:
        raise _http_error(res, action="не смог нарисовать")
    try:
        body = res.json()
    except ValueError as exc:
        raise IdeogramError("Ideogram вернул непонятный ответ", 502) from exc
    items = body.get("data") if isinstance(body, dict) else None
    first = items[0] if isinstance(items, list) and items else None
    if not isinstance(first, dict):
        raise IdeogramError("Ideogram не вернул картинку — попробуйте ещё раз", 502)
    if first.get("is_image_safe") is False:
        raise IdeogramError("Ideogram не пропустил картинку по правилам безопасности — измените описание", 400)
    image_url = str(first.get("url") or "").strip()
    if not image_url:
        raise IdeogramError("Ideogram вернул пустую ссылку на картинку", 502)
    try:
        img_res = requests.get(image_url, timeout=120, stream=True)
        img_res.raise_for_status()
        chunks, total = [], 0
        for chunk in img_res.iter_content(256 * 1024):
            if not chunk:
                continue
            total += len(chunk)
            if total > MAX_IMAGE_BYTES:
                raise IdeogramError("Картинка Ideogram получилась больше 40 МБ", 502)
            chunks.append(chunk)
    except requests.RequestException as exc:
        raise IdeogramError(f"Не удалось скачать картинку Ideogram: {exc.__class__.__name__}", 502) from exc
    raw = b"".join(chunks)
    if not raw:
        raise IdeogramError("Ideogram вернул пустой файл", 502)
    return raw
