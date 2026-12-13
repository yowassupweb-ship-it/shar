"""Доска студии: очистка и лимиты без базы."""

from __future__ import annotations


def test_clean_board_keeps_known_nodes_and_edges():
    from app.modules.studio.router import clean_board

    board = clean_board({
        "nodes": [
            {"id": "p1", "kind": "prompt", "x": 1.234, "y": -99999, "text": "x" * 5000,
             "values": {"a": "b" * 700, "empty": 0}},
            {"id": "m1", "kind": "model", "x": 0, "y": 0, "model": "gpt", "effort": "high",
             "aspect": "1:1", "useStyle": True},
            {"id": "bad", "kind": "hack"},
        ],
        "edges": [
            {"from": "p1", "to": "m1", "kind": "prompt"},
            {"from": "p1", "to": "p1"},
            {"from": "p1", "to": "m1", "kind": "image"},
        ],
        "view": {"x": 0, "y": 0, "zoom": 99},
    })

    assert [n["kind"] for n in board["nodes"]] == ["prompt", "model"]
    assert board["nodes"][0]["text"] == "x" * 4000
    assert board["nodes"][0]["values"] == {"a": "b" * 500, "empty": "0"}
    assert board["nodes"][0]["y"] == -50000
    assert board["view"] == {"x": 0, "y": 0, "zoom": 2}
    assert board["edges"] == [{"id": "p1>m1", "from": "p1", "to": "m1", "kind": "prompt", "toPort": "prompt"}]


def test_clean_board_rejects_non_object():
    import pytest
    from fastapi import HTTPException

    from app.modules.studio.router import clean_board

    with pytest.raises(HTTPException) as exc:
        clean_board([])
    assert exc.value.status_code == 400


def test_normalize_state_wraps_legacy_board():
    from app.modules.studio.router import _normalize_state

    board = {"nodes": [{"id": "p1", "kind": "prompt", "x": 0, "y": 0}], "edges": [], "view": {"x": 0, "y": 0, "zoom": 1}}
    state = _normalize_state(board, "2026-01-01T00:00:00+00:00")

    assert state["v"] == 2
    assert len(state["docs"]) == 1
    doc = state["docs"][0]
    assert doc["title"] == "Моя доска"
    assert doc["board"] is board
    assert state["activeId"] == doc["id"] == state["primaryId"]
    assert doc["createdAt"] == "2026-01-01T00:00:00+00:00"


def test_normalize_state_keeps_docs_and_repairs_active():
    from app.modules.studio.router import _normalize_state

    data = {
        "v": 2, "activeId": "missing", "primaryId": "b",
        "docs": [
            {"id": "a", "title": "Первая", "board": {"nodes": []}},
            {"id": "b", "title": "", "board": {"nodes": []}},
        ],
    }
    state = _normalize_state(data)

    assert [doc["id"] for doc in state["docs"]] == ["a", "b"]
    assert state["activeId"] == "a"
    assert state["primaryId"] == "b"
    assert state["docs"][1]["title"] == "Доска"


def test_normalize_state_creates_a_board_when_empty():
    from app.modules.studio.router import _normalize_state

    state = _normalize_state({"v": 2, "docs": []})

    assert len(state["docs"]) == 1
    assert state["docs"][0]["title"] == "Моя доска"
    assert state["docs"][0]["board"]["nodes"] == []
    assert state["activeId"] == state["primaryId"] == state["docs"][0]["id"]


def test_doc_meta_preview_counts_nodes():
    from app.modules.studio.router import _doc_meta

    meta = _doc_meta({"id": "b", "title": "Доска", "createdAt": "c", "updatedAt": "u",
                      "board": {"nodes": [{"kind": "prompt", "x": 10, "y": 20}, {"kind": "model", "x": 30, "y": 40}]}})

    assert meta["nodeCount"] == 2
    assert meta["preview"][0] == {"x": 10.0, "y": 20.0, "w": 320, "h": 230, "k": "prompt"}
    assert meta["preview"][1]["k"] == "model"
    assert meta["preview"][1]["w"] == 460


def test_studio_thread_title_is_built_from_prompt():
    from app.modules.studio.router import STUDIO_THREAD, _studio_thread_title

    assert _studio_thread_title("Сделай баннер\nдля соцсетей") == "Студия: Сделай баннер для соцсетей"
    assert _studio_thread_title("   ") == STUDIO_THREAD
    long = _studio_thread_title("а" * 200)
    assert long.startswith("Студия: ")
    assert len(long) <= len("Студия: ") + 60


def test_first_read_is_stable_without_database_writes():
    from app.modules.studio.router import _state_from_row

    first = _state_from_row("alice", None)
    assert first == _state_from_row("alice", None)
    assert first["activeId"] != _state_from_row("bob", None)["activeId"]
    assert first["docs"][0]["updatedAt"] == ""
    legacy = {"data": {"nodes": []}, "updated_at": "old"}
    assert _state_from_row("alice", legacy) == _state_from_row("alice", legacy)


def test_save_conflict_does_not_replace_other_edits(monkeypatch):
    from contextlib import contextmanager
    from types import SimpleNamespace

    import pytest
    from fastapi import HTTPException
    from app.modules.studio import router as studio

    state = studio._state_from_row("alice", None)
    other = studio._new_doc("Вторая", studio._empty_board())
    state["docs"].append(other)

    @contextmanager
    def edit(_):
        yield state

    monkeypatch.setattr(studio, "_guard", lambda _: None)
    monkeypatch.setattr(studio, "board_ready", lambda: True)
    monkeypatch.setattr(studio, "_edit_state", edit)
    user = SimpleNamespace(user_id="alice")

    def save(doc_id, text, revision):
        body = studio.BoardSaveBody(board={"nodes": [{"kind": "prompt", "id": "p", "text": text}]},
                                    expectedUpdatedAt=revision)
        return studio.save_board_doc(doc_id, body, user)

    first = state["primaryId"]
    stamp = save(first, "Первая запись", "")["updatedAt"]
    save(other["id"], "Другая запись", other["updatedAt"])
    with pytest.raises(HTTPException) as exc:
        save(first, "Просроченная запись", "")
    assert exc.value.status_code == 409
    assert state["docs"][0]["board"]["nodes"][0]["text"] == "Первая запись"
    assert state["activeId"] == other["id"]
    save(first, "Продолжение", stamp)
    assert other["board"]["nodes"][0]["text"] == "Другая запись"


def test_reject_oversized_board_instead_of_truncating():
    import pytest
    from fastapi import HTTPException
    from app.modules.studio.router import MAX_BOARD_NODES, clean_board

    with pytest.raises(HTTPException) as exc:
        clean_board({"nodes": [{"kind": "prompt", "id": str(i)} for i in range(MAX_BOARD_NODES + 1)]})
    assert exc.value.status_code == 413


def test_template_and_latest_version_survive_roundtrip():
    from app.modules.studio.router import clean_board, _unique_title

    runs = [str(i) for i in range(63)]
    prompt, model = clean_board({"nodes": [
        {"id": "p", "kind": "prompt", "title": "Афиша", "text": "{{город}}", "values": {"город": "Омск"}},
        {"id": "m", "kind": "model", "prompt": "Омск", "runIds": runs, "runComments": dict(zip(runs, runs))},
    ]})["nodes"]
    assert prompt["title"] == "Афиша"
    assert model["prompt"] == "Омск"
    assert model["activeRunId"] == "62"
    assert model["runComments"]["62"] == "62"
    assert _unique_title([{"title": "а" * 120}], "а" * 120).endswith(" (2)")
