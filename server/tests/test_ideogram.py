"""Клиент Ideogram: проверка ключа (dry_run), размеры и форматы запроса, ошибки."""

from __future__ import annotations

import pytest

from app.modules.core_agents import ideogram


class _Res:
    def __init__(self, status: int = 200, body=None, content: bytes = b""):
        self.status_code = status
        self._body = body
        self._content = content
        self.headers = {"content-type": "application/json"}

    @property
    def ok(self) -> bool:
        return 200 <= self.status_code < 300

    def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body

    def raise_for_status(self):
        if not self.ok:
            raise ideogram.requests.HTTPError(f"HTTP {self.status_code}")

    def iter_content(self, chunk_size: int = 1):
        for i in range(0, len(self._content), chunk_size):
            yield self._content[i:i + chunk_size]


def test_verify_and_generate_request_shapes(monkeypatch):
    posts, gets = [], []
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32

    def fake_post(url, **kwargs):
        posts.append((url, kwargs))
        if "dry_run" in (kwargs.get("params") or {}):
            return _Res(200, {"price": {"amount": 0}})
        return _Res(200, {"data": [{"is_image_safe": True, "url": "https://ideogram.ai/img.png"}]})

    def fake_get(url, **kwargs):
        gets.append((url, kwargs))
        return _Res(200, {"content-type": "image/png"}, png)

    monkeypatch.setattr(ideogram.requests, "post", fake_post)
    monkeypatch.setattr(ideogram.requests, "get", fake_get)

    ideogram.verify_key("key-123")
    assert posts[0][0] == "https://api.ideogram.ai/v2/image/generate/ideogram-4-6"
    assert posts[0][1]["headers"] == {"Api-Key": "key-123"}
    assert posts[0][1]["params"] == {"dry_run": "true"}

    raw = ideogram.generate("key-123", "ideogram-4-6", "Кот в шляпе", aspect="16:9", effort="high")
    assert raw == png
    url, kwargs = posts[-1]
    assert url.endswith("/v2/image/generate/ideogram-4-6") and "files" not in kwargs
    assert kwargs["json"]["prompt"] == "Кот в шляпе"
    assert kwargs["json"]["size"] == "1024x576" and kwargs["json"]["quality"] == "high"
    assert gets[-1][0] == "https://ideogram.ai/img.png"

    # Правка/референс: картинки уходят multipart-полем images, размер можно сохранить от исходника.
    raw = ideogram.generate("key-123", "ideogram-4-6", "Поправь фон", sources=[("исходник", png, "image/png")], has_parent=True)
    assert raw == png
    url, kwargs = posts[-1]
    assert "files" in kwargs and kwargs["data"]["size"] == "source" and kwargs["data"]["prompt"] == "Поправь фон"
    assert kwargs["files"][0][0] == "images" and kwargs["files"][0][1][2] == "image/png"


def test_ideogram_errors_are_human(monkeypatch):
    monkeypatch.setattr(ideogram.requests, "post", lambda *a, **k: _Res(401, {"error": "bad key"}))
    with pytest.raises(ideogram.IdeogramError) as exc:
        ideogram.verify_key("wrong")
    assert exc.value.status == 400 and "не принял ключ" in str(exc.value)

    monkeypatch.setattr(ideogram.requests, "post", lambda *a, **k: _Res(402, {"reject_reason": "insufficient_funds"}))
    with pytest.raises(ideogram.IdeogramError) as exc:
        ideogram.generate("key", "ideogram-4-6", "Кот")
    assert "кредитов" in str(exc.value)

    monkeypatch.setattr(ideogram.requests, "post", lambda *a, **k: _Res(200, {"data": [{"is_image_safe": False, "url": ""}]}))
    with pytest.raises(ideogram.IdeogramError) as exc:
        ideogram.generate("key", "ideogram-4-6", "Кот")
    assert "безопасности" in str(exc.value)
