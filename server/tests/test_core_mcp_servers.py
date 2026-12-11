"""Встроенный MCP дизайн-системы «Вокруг света» для запусков «Ядра»."""

from __future__ import annotations

from types import SimpleNamespace


def test_builtin_design_library(monkeypatch):
    from app.modules.core_agents import mcp_servers

    monkeypatch.setattr(mcp_servers, "settings", SimpleNamespace(
        design_library_mcp_url="https://design.example/mcp",
        design_library_mcp_token="vst_test",
    ))
    assert mcp_servers.builtin_for_run() == [{
        "name": "design-library",
        "type": "http",
        "url": "https://design.example/mcp",
        "headers": {"Authorization": "Bearer vst_test"},
    }]


def test_builtin_design_library_off_without_config(monkeypatch):
    from app.modules.core_agents import mcp_servers

    monkeypatch.setattr(mcp_servers, "settings", SimpleNamespace(
        design_library_mcp_url="",
        design_library_mcp_token="",
    ))
    assert mcp_servers.builtin_for_run() == []
