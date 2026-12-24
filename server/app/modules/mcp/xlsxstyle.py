"""Цвет заливки ячеек xlsx для инструментов MCP: один разбор цвета и одна запись заливки для «Офиса» и «Файлов».

Агент задаёт цвет строкой (#RRGGBB, #RGB, простое имя вроде yellow/зелёный, none — снять заливку). В книге это
настоящая заливка ячейки (PatternFill solid), а не текст/эмодзи: её видят Excel, редактор таблиц Шара и чтение.
"""

from __future__ import annotations

import re
from typing import Any

MAX_FILL_CELLS = 50_000

_HEX6 = re.compile(r"^#?([0-9a-fA-F]{6})$")
_HEX3 = re.compile(r"^#?([0-9a-fA-F]{3})$")
_RANGE = re.compile(r"^[A-Z]{1,3}[1-9][0-9]{0,6}(?::[A-Z]{1,3}[1-9][0-9]{0,6})?$")
_EMPTY = {"none", "null", "нет", "без заливки", "-", "без цвета"}
_NAMES = {
    "red": "#FF0000", "красный": "#FF0000", "lightred": "#FFC7CE", "светло-красный": "#FFC7CE",
    "orange": "#FFA500", "оранжевый": "#FFA500", "lightorange": "#FCE4D6", "светло-оранжевый": "#FCE4D6",
    "yellow": "#FFFF00", "жёлтый": "#FFFF00", "желтый": "#FFFF00", "lightyellow": "#FFF2CC", "светло-жёлтый": "#FFF2CC",
    "светло-желтый": "#FFF2CC",
    "green": "#00B050", "зелёный": "#00B050", "зеленый": "#00B050", "lightgreen": "#C6EFCE", "светло-зелёный": "#C6EFCE",
    "светло-зеленый": "#C6EFCE",
    "blue": "#0070C0", "синий": "#0070C0", "lightblue": "#DDEBF7", "голубой": "#BDD7EE", "светло-синий": "#DDEBF7",
    "purple": "#7030A0", "фиолетовый": "#7030A0", "lightpurple": "#E4DFEC", "сиреневый": "#E4DFEC",
    "pink": "#FF99CC", "розовый": "#FF99CC",
    "gray": "#808080", "grey": "#808080", "серый": "#808080", "lightgray": "#D9D9D9", "lightgrey": "#D9D9D9",
    "светло-серый": "#D9D9D9", "darkgray": "#595959", "darkgrey": "#595959", "тёмно-серый": "#595959", "темно-серый": "#595959",
    "brown": "#833C0C", "коричневый": "#833C0C", "beige": "#F5F0E1", "бежевый": "#F5F0E1",
    "black": "#000000", "чёрный": "#000000", "черный": "#000000", "white": "#FFFFFF", "белый": "#FFFFFF",
}


class FillError(ValueError):
    """Ошибка в цвете или диапазоне заливки — показывается агенту текстом."""


def color(raw: Any) -> str | None:
    """Цвет заливки → «#RRGGBB»; None — снять заливку. Непонятное значение — FillError."""
    if raw is None:
        return None
    text = str(raw).strip()
    if not text or text.casefold() in _EMPTY:
        return None
    low = text.casefold()
    if low in _NAMES:
        return _NAMES[low]
    m = _HEX6.fullmatch(text)
    if m:
        return "#" + m.group(1).upper()
    m = _HEX3.fullmatch(text)
    if m:
        return "#" + "".join(ch * 2 for ch in m.group(1)).upper()
    raise FillError(f"Цвет заливки «{text}» не понят: нужен #RRGGBB (например #FFF2CC), простое имя (yellow, зелёный) или none")


def cell_bg(cell: dict[str, Any]) -> tuple[bool, str | None]:
    """Есть ли в описании ячейки заливка и какого она цвета. bg/fill/background — синонимы."""
    for key in ("bg", "fill", "background"):
        if key in cell:
            return True, color(cell[key])
    return False, None


def category(raw: Any) -> str:
    """Вид описания ячейки в create_table/append_rows: объект {value, link, bg} или обычное значение."""
    if isinstance(raw, dict) and any(k in raw for k in ("value", "link", "bg", "fill", "background")):
        return "cell"
    return "value"


def range_ref(raw: Any) -> str:
    """Диапазон заливки → «A1:C10» заглавными; ошибка — FillError."""
    text = str(raw or "").strip().upper().replace("$", "")
    if not _RANGE.fullmatch(text):
        raise FillError(f"Неверный диапазон «{raw}»: нужен вид A1:C10 (или одна ячейка B2) латиницей")
    range_bounds(text)
    return text


def range_bounds(ref: str) -> tuple[int, int, int, int]:
    """Границы диапазона (столбец1, строка1, столбец2, строка2) с нумерацией с 1; проверяет пределы листа Excel."""
    from openpyxl.utils import column_index_from_string

    parts = ref.split(":")
    cells = []
    for part in parts:
        m = re.fullmatch(r"([A-Z]{1,3})([1-9][0-9]{0,6})", part)
        if not m:
            raise FillError(f"Неверный диапазон «{ref}»: нужен вид A1:C10 латиницей")
        col = column_index_from_string(m.group(1))
        row = int(m.group(2))
        if col > 16_384 or row > 1_048_576:
            raise FillError(f"Диапазон «{ref}» выходит за пределы листа Excel (строки до 1 048 576, столбцы до XFD)")
        cells.append((col, row))
    (c1, r1), (c2, r2) = cells[0], cells[-1]
    return min(c1, c2), min(r1, r2), max(c1, c2), max(r1, r2)


def fill_entries(operation: dict[str, Any]) -> list[tuple[str, str | None]]:
    """Заливки операции update_table: fills=[{range, bg}] и/или сокращение range+bg у самой операции."""
    out: list[tuple[str, str | None]] = []
    fills = operation.get("fills")
    if fills is not None:
        if not isinstance(fills, list):
            raise FillError("fills — список объектов {range, bg}")
        for item in fills:
            if not isinstance(item, dict):
                raise FillError("Каждый элемент fills — объект {range, bg}")
            if "range" not in item:
                raise FillError("В элементе fills укажите range, например A1:D1")
            if not any(k in item for k in ("bg", "fill", "color")):
                raise FillError("В элементе fills укажите цвет заливки bg, например #FFF2CC")
            raw = item["bg"] if "bg" in item else item["fill"] if "fill" in item else item["color"]
            out.append((range_ref(item["range"]), color(raw)))
    if "range" in operation:
        if not any(k in operation for k in ("bg", "fill")):
            raise FillError("Для заливки диапазона укажите bg, например #FFF2CC (или используйте fills)")
        raw = operation["bg"] if "bg" in operation else operation["fill"]
        out.append((range_ref(operation["range"]), color(raw)))
    return out


def fill_count(entries: list[tuple[str, str | None]], limit: int = MAX_FILL_CELLS) -> int:
    """Сколько ячеек покроют заливки; больше предела — FillError (до записи, чтобы не залить лист опечаткой)."""
    total = 0
    for ref, _bg in entries:
        c1, r1, c2, r2 = range_bounds(ref)
        total += (c2 - c1 + 1) * (r2 - r1 + 1)
        if total > limit:
            raise FillError(f"Заливка покрывает больше {limit} ячеек за одну операцию — разделите на части")
    return total


def paint(cell: Any, bg: str | None) -> None:
    """Покрасить ячейку openpyxl настоящей заливкой (или снять её)."""
    from openpyxl.styles import PatternFill

    if bg is None:
        cell.fill = PatternFill(fill_type=None)
        return
    argb = "FF" + bg.lstrip("#").upper()
    cell.fill = PatternFill(fill_type="solid", start_color=argb, end_color=argb)


def apply_fills(sheet: Any, entries: list[tuple[str, str | None]], limit: int = MAX_FILL_CELLS) -> int:
    """Применить заливки к листу openpyxl; возвращает число покрашенных ячеек."""
    prepared = []
    total = 0
    for ref, bg in entries:
        c1, r1, c2, r2 = range_bounds(ref)
        total += (c2 - c1 + 1) * (r2 - r1 + 1)
        if total > limit:
            raise FillError(f"Заливка покрывает больше {limit} ячеек за одну операцию — разделите на части")
        prepared.append((c1, r1, c2, r2, bg))
    for c1, r1, c2, r2, bg in prepared:
        for row in sheet.iter_rows(min_row=r1, max_row=r2, min_col=c1, max_col=c2):
            for cell in row:
                paint(cell, bg)
    return total


def fill_of(cell: Any) -> str | None:
    """Цвет настоящей заливки ячейки xlsx («#RRGGBB») или None. Тематические/индексные цвета не разбираем — их нет в
    файлах, которые пишет Шар, а для чтения достаточно явных RGB."""
    fill = getattr(cell, "fill", None)
    if fill is None or getattr(fill, "fill_type", None) != "solid":
        return None
    for side in ("fgColor", "bgColor"):
        rgb = getattr(getattr(fill, side, None), "rgb", None)
        if isinstance(rgb, str) and re.fullmatch(r"[0-9A-Fa-f]{6,8}", rgb):
            return "#" + rgb[-6:].upper()
    return None


def fill_rects(cells: dict[tuple[int, int], str], max_rects: int = 200) -> tuple[list[dict[str, str]], bool]:
    """Склеить покрашенные ячейки (строка, столбец с нуля → цвет) в прямоугольники для компактного ответа read_item."""
    from openpyxl.utils import get_column_letter

    if not cells:
        return [], False
    by_row: dict[int, list[tuple[int, str]]] = {}
    for (r, c), bg in cells.items():
        by_row.setdefault(r, []).append((c, bg))
    runs: dict[int, list[tuple[int, int, str]]] = {}
    for r, items in by_row.items():
        items.sort()
        row_runs: list[tuple[int, int, str]] = []
        for c, bg in items:
            if row_runs and row_runs[-1][2] == bg and row_runs[-1][1] == c - 1:
                row_runs[-1] = (row_runs[-1][0], c, bg)
            else:
                row_runs.append((c, c, bg))
        runs[r] = row_runs
    out: list[tuple[int, int, int, int, str]] = []
    active: dict[tuple[int, int, str], int] = {}
    prev_row: int | None = None
    for r in sorted(runs):
        if prev_row is not None and r != prev_row + 1:
            for (c1, c2, bg), start in active.items():
                out.append((start, prev_row, c1, c2, bg))
            active = {}
        cur = {(c1, c2, bg) for c1, c2, bg in runs[r]}
        for key in list(active):
            if key not in cur:
                c1, c2, bg = key
                out.append((active.pop(key), prev_row, c1, c2, bg))
        for key in runs[r]:
            active.setdefault(key, r)
        prev_row = r
    if prev_row is not None:
        for (c1, c2, bg), start in active.items():
            out.append((start, prev_row, c1, c2, bg))
    out.sort()
    truncated = len(out) > max_rects
    rects = []
    for r1, r2, c1, c2, bg in out[:max_rects]:
        start = f"{get_column_letter(c1 + 1)}{r1 + 1}"
        end = f"{get_column_letter(c2 + 1)}{r2 + 1}"
        rects.append({"range": start if start == end else f"{start}:{end}", "bg": bg})
    return rects, truncated
