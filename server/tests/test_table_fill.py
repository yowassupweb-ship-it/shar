"""Настоящая заливка ячеек таблиц (цвет фона) агентом: Office-таблицы, xlsx-файлы и чтение заливки."""

from __future__ import annotations

import base64
import io

import pytest


def _argb_to_hex(cell) -> str:
    assert cell.fill.fill_type == "solid", cell.fill
    return "#" + cell.fill.fgColor.rgb[-6:].upper()


def test_xlsxstyle_colors_ranges_and_rects():
    from app.modules.mcp import xlsxstyle

    assert xlsxstyle.color("#fff2cc") == "#FFF2CC"
    assert xlsxstyle.color("abc") == "#AABBCC"
    assert xlsxstyle.color("yellow") == "#FFFF00"
    assert xlsxstyle.color("зелёный") == "#00B050"
    assert xlsxstyle.color(None) is None and xlsxstyle.color("none") is None and xlsxstyle.color("") is None
    with pytest.raises(xlsxstyle.FillError):
        xlsxstyle.color("небо")
    assert xlsxstyle.range_ref("$a$1:$c$2") == "A1:C2"
    with pytest.raises(xlsxstyle.FillError):
        xlsxstyle.range_ref("1:2")
    with pytest.raises(xlsxstyle.FillError):
        xlsxstyle.range_ref("A1:A2000000")
    entries = xlsxstyle.fill_entries({"fills": [{"range": "A1:B1", "bg": "#FFF2CC"}], "range": "C1:C2", "bg": "none"})
    assert entries == [("A1:B1", "#FFF2CC"), ("C1:C2", None)]
    rects, cut = xlsxstyle.fill_rects({(0, 0): "#FFF2CC", (0, 1): "#FFF2CC", (1, 0): "#FFF2CC", (1, 1): "#FFF2CC", (3, 2): "#FFC7CE"})
    assert not cut
    assert rects == [{"range": "A1:B2", "bg": "#FFF2CC"}, {"range": "C4", "bg": "#FFC7CE"}]


def test_file_edit_xlsx_bg_and_fills_preserve_values():
    from openpyxl import Workbook, load_workbook
    from app.modules.mcp import fileformats

    book = Workbook()
    sheet = book.active
    sheet.title = "Цены"
    sheet.append(["Тур", "Цена"])
    sheet.append(["Карелия", 100])
    buf = io.BytesIO()
    book.save(buf)
    out, changed = fileformats.xlsx_edit(
        buf.getvalue(),
        cells=[{"sheet": "Цены", "ref": "B2", "bg": "#C6EFCE"}, {"sheet": "Цены", "ref": "A1", "value": "Направление", "bg": "yellow"}],
        append_rows=[{"sheet": "Цены", "rows": [["Алтай", {"value": 200, "bg": "#DDEBF7"}]]}],
        fills=[{"sheet": "Цены", "range": "A1:B1", "bg": "#FFF2CC"}],
    )
    assert changed >= 4
    saved = load_workbook(io.BytesIO(out))
    sheet = saved["Цены"]
    assert sheet["B2"].value == 100 and _argb_to_hex(sheet["B2"]) == "#C6EFCE"
    assert sheet["A1"].value == "Направление" and _argb_to_hex(sheet["A1"]) == "#FFF2CC"
    assert sheet["B1"].value == "Цена" and _argb_to_hex(sheet["B1"]) == "#FFF2CC"
    assert sheet["B3"].value == 200 and _argb_to_hex(sheet["B3"]) == "#DDEBF7"
    # Снятие заливки: bg none.
    out2, _ = fileformats.xlsx_edit(out, cells=[{"sheet": "Цены", "ref": "B2", "bg": "none"}], append_rows=[])
    assert load_workbook(io.BytesIO(out2))["Цены"]["B2"].fill.fill_type is None


def test_mcp_table_fill_cells_ranges_read_and_clear(client, anna, monkeypatch):
    from app.modules.workspace import live
    from tests.test_mcp import _call, _key, _ok

    # Проверяем путь записи файла (закрытая таблица): GET /items сам подписывает пользователя на живую правку.
    monkeypatch.setattr(live, "_subscribers", lambda item_id: set())
    token, _ = _key(anna)
    table = _ok(client, token, "create_table", title="Заливка", sheets=[{
        "name": "Лист1", "rows": [["Город", "Туры"], ["Казань", 12]],
        "fills": [{"range": "A1:B1", "bg": "#DDEBF7"}],
    }])
    page = _ok(client, token, "read_item", id=table["id"])["sheets"][0]
    assert page["rows"] == [["Город", "Туры"], ["Казань", 12]]
    assert {"range": "A1:B1", "bg": "#DDEBF7"} in page["fills"]

    res = _ok(client, token, "update_table", id=table["id"], cells=[
        {"ref": "B2", "bg": "#C6EFCE"},  # без value: текст «12» остаётся
        {"ref": "C2", "bg": "lightyellow"},  # пустая ячейка с заливкой
        {"ref": "A2", "value": "Казань", "bg": "#FFC7CE"},
    ], range="A2:A2", bg="#FFC7CE")
    assert res["filledCells"] == 4
    page = _ok(client, token, "read_item", id=table["id"])["sheets"][0]
    assert page["rows"] == [["Город", "Туры"], ["Казань", 12]]
    assert {"range": "A2", "bg": "#FFC7CE"} in page["fills"]
    assert {"range": "B2", "bg": "#C6EFCE"} in page["fills"]
    assert {"range": "C2", "bg": "#FFF2CC"} in page["fills"]

    # В самом файле — настоящая заливка Excel и сохранённые значения.
    raw = anna.get(f"/api/workspace/items/{table['id']}").json()["item"]["content"]
    from openpyxl import load_workbook

    sheet = load_workbook(io.BytesIO(base64.b64decode(raw)))["Лист1"]
    assert sheet["A1"].value == "Город" and _argb_to_hex(sheet["A1"]) == "#DDEBF7"
    assert sheet["B2"].value == 12 and _argb_to_hex(sheet["B2"]) == "#C6EFCE"
    assert sheet["C2"].value is None and _argb_to_hex(sheet["C2"]) == "#FFF2CC"
    assert sheet["A2"].value == "Казань" and _argb_to_hex(sheet["A2"]) == "#FFC7CE"

    # Смена значения вместе с заливкой и снятие заливки.
    _ok(client, token, "update_table", id=table["id"], operations=[
        {"sheet": "Лист1", "cells": [{"ref": "B2", "value": 15, "bg": "#FFF2CC"}, {"ref": "C2", "bg": None}]},
        {"sheet": "Лист1", "fills": [{"range": "A1:B1", "bg": "none"}]},
    ])
    page = _ok(client, token, "read_item", id=table["id"])["sheets"][0]
    assert page["rows"][1][1] == 15
    fills = {f["range"]: f["bg"] for f in page.get("fills", [])}
    assert fills == {"B2": "#FFF2CC", "A2": "#FFC7CE"}

    # dry_run не пишет заливку; ошибки цвета и диапазона понятны.
    preview = _ok(client, token, "update_table", id=table["id"], cells=[{"ref": "B2", "bg": "#000000"}], dry_run=True)
    assert preview["preview"] and preview["operations"][0]["filledCells"] == 1
    bad_color = _call(client, token, "update_table", id=table["id"], cells=[{"ref": "B2", "bg": "небо"}])
    assert bad_color["isError"] and "Цвет заливки" in bad_color["content"][0]["text"]
    bad_range = _call(client, token, "update_table", id=table["id"], fills=[{"range": "1:2", "bg": "red"}])
    assert bad_range["isError"] and "диапазон" in bad_range["content"][0]["text"].lower()
    assert _ok(client, token, "read_item", id=table["id"])["sheets"][0]["rows"][1][1] == 15

    features = {f["id"] for f in _ok(client, token, "capabilities")["features"]}
    assert "table_fill" in features
