"""Сообщение в «Ядре» → задача ноде → ответ агента в чате.

Человек пишет в чат: если у него подключён агент, рядом с его сообщением сразу появляется ответ агента в статусе
queued («ждёт ноду»), а в core_jobs — задача run. Нода берёт её (node.py) и получает всё для запуска: текст, историю
чата, где человек сейчас (context), вложения, профиль и навыки (memory.prompt_context), ключ MCP на этот запуск и —
для Gemini — ключ человека. Дальше нода пишет в то же сообщение шаги, текст и ход работы (node.py → events).
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
from typing import Any, Optional

from app.core.db import db
from app.core.db.connection import Json
from app.modules.core_agents import memory, store

log = logging.getLogger("shar.core.agents")

# Новая сессия получает хвост разговора; для долгой работы с большими таблицами реплики и хвост длиннее, чем раньше
# (сжатое прошлое всё равно есть в сессии CLI, а DeepSeek держит свою копию истории файлом на ноде).
HISTORY = 20
HISTORY_CHARS = 6000
FORWARDED_CHARS = 20_000
# Ключ MCP живёт весь долгий запуск (агент может работать часами), а не обрывается на третьем часу.
JOB_KEY_HOURS = max(1, int(os.getenv("SHAR_JOB_KEY_HOURS", "24") or 24))
KINDS = {"note": "заметка", "document": "документ", "table": "таблица", "presentation": "презентация", "task": "задача",
         "event": "событие", "file": "файл", "folder": "папка", "chat": "чат", "mail": "письмо", "section": "раздел"}


# codex exec --json может сохранить результат, не прислав событие image_gen. Для прямых просьб
# помечаем ожидаемую картинку ещё при постановке в очередь.
_IMAGE_REQUEST = re.compile(
    r"^\s*(?:пожалуйста[,\s]+)?(?:нарисуй(?:те)?\b|"
    r"(?:сгенери(?:руй)?(?:те)?|создай(?:те)?|сделай(?:те)?)\s+(?:мне\s+)?"
    r"(?:[\w-]+(?:ый|ий|ой|ое|ее|ую|юю)\s+){0,4}"
    r"(?:картинк\w*|изображени\w*|иллюстраци\w*|фото\w*|пейзаж\w*|портрет\w*|рисунок|панорам\w*|"
    r"(?:красивый|панорамный|зимний)\s+вид|вид\s+на)\b|"
    r"(?:please[,\s]+)?(?:generate|create|draw)\s+(?:(?:a|an|the)\s+)?"
    r"(?:image|picture|illustration|photo|landscape|portrait)\b)", re.I)

_IMAGE_EDIT_REQUEST = re.compile(
    r"^\s*(?:пожалуйста[,\s]+)?(?:(?:а\s+)?теперь\s+|(?:сделай|сгенери(?:руй)?|"
    r"переделай|перерисуй|повтори)(?:те)?\s+|ещ[ёе]\s+)"
    r"(?:аналогичн|похож|другую\b|одну\b|такую\b|летн|зимн|весенн|осенн|"
    r"вертикальн|горизонтальн|квадратн|верси|вариант|ярче\b|темнее\b)", re.I)


def _expects_image(thread_id: str, message: dict) -> bool:
    text = message.get("body") or ""
    if _IMAGE_REQUEST.match(text):
        return True
    if not _IMAGE_EDIT_REQUEST.match(text):
        return False
    props = message.get("props") or {}
    quoted = (props.get("replyTo") or {}).get("id")
    if quoted:
        source = db.conn.fetch_one("SELECT props FROM core_messages WHERE id = %s AND thread_id = %s", (quoted, thread_id))
    else:
        source = db.conn.fetch_one(
            """SELECT props FROM core_messages WHERE thread_id = %s AND role = 'agent' AND status = 'done'
               AND created_at < (SELECT created_at FROM core_messages WHERE id = %s)
               ORDER BY created_at DESC LIMIT 1""", (thread_id, message["id"]))
    source_props = (source or {}).get("props") or {}
    return any(str(f.get("type") or "").startswith("image/")
               for f in [*(props.get("attachments") or []), *(source_props.get("attachments") or [])])


def pick_agent(user_id: str, wanted: str, peer: str) -> Optional[dict]:
    """Кто отвечает: выбранный в поле ввода («claude» или «claude:opus»), агент чата или первый подключённый."""
    agents = store.ready_agents(user_id)
    for choice in (wanted, peer):
        provider, _, model = (choice or "").partition(":")
        found = next((a for a in agents if a["provider"] == provider), None)
        if found:
            return {**found, "model": model or found["model"]}
    return agents[0] if agents else None


def dispatch(user_id: str, thread: dict, user_message: dict, *, wanted: str = "", effort: str = "", plan: bool = False) -> Optional[dict]:
    """Поставить ответ агента в очередь. Нет подключённых агентов — None (интерфейс сам предложит подключить)."""
    from app.modules.core_chat.router import post_agent_message

    if not store.ready():
        return None
    agent = pick_agent(user_id, wanted, thread.get("peer") or "")
    if agent is None:
        return None
    provider = agent["provider"]
    props: dict[str, Any] = {"provider": provider, "model": agent["model"], "effort": effort or "medium", "steps": []}
    node_id = None
    if store.PROVIDERS[provider]["how"] == "login":
        node_id = store.account(user_id, provider).get("node_id")
        if not store.node_online(node_id):
            return post_agent_message(user_id, thread["id"], agent["label"], status="failed", body="Нода, где вы вошли в "
                                      f"{agent['label']}, сейчас не на связи. Ответ придёт, когда администратор её запустит — "
                                      "или выберите другого агента.", props={**props, "failed": True})
    elif not store.online_nodes():
        return post_agent_message(user_id, thread["id"], agent["label"], status="failed",
                                  body="Нода агентов сейчас не на связи — попросите администратора её запустить.", props={**props, "failed": True})
    if provider == "codex" and _expects_image(thread["id"], user_message):
        props["imageRequested"] = True
    message = post_agent_message(user_id, thread["id"], agent["label"], status="queued", props={**props, "phase": "ждёт ноду"})
    store.enqueue("run", user_id, provider, node_id=node_id, message_id=message["id"], payload={
        "threadId": thread["id"], "userMessageId": user_message["id"], "model": agent["model"], "effort": effort or "medium",
        # План-режим есть только у Kimi (режим «plan» его протокола ACP); остальным агентам флаг не нужен.
        **({"plan": True} if plan and provider == "kimi" else {})})
    return message


# ── что нода получает при взятии задачи ──────────────────────────────────────

def _history(thread_id: str, before_id: str) -> list[dict]:
    rows = db.conn.fetch_all(
        """SELECT role, actor, body, props FROM core_messages WHERE thread_id = %s AND status IN ('done', 'failed')
             AND created_at < (SELECT created_at FROM core_messages WHERE id = %s) ORDER BY created_at DESC LIMIT %s""",
        (thread_id, before_id, HISTORY)) or []
    out = []
    for r in reversed(rows):
        text = (r["body"] or "").strip()
        answered = (r.get("props") or {}).get("answered")
        if text:
            cut = text if len(text) <= HISTORY_CHARS else text[:HISTORY_CHARS] + "\n[…сообщение сокращено]"
            out.append({"role": r["role"], "actor": r["actor"], "text": cut + (f"\n[ответ человека: {answered}]" if answered else "")})
    return out


def _where(context: list[dict]) -> str:
    """«Где человек сейчас» — словами: раздел и открытые окна (то, что он не зачеркнул в поле ввода)."""
    lines = []
    for c in context or []:
        kind = KINDS.get(c.get("kind") or "", c.get("kind") or "")
        ref = f" (id {c['id']})" if c.get("id") else ""
        url = f" — {c['url']}" if c.get("url") else ""
        lines.append(f"- {kind}: «{c.get('title') or ''}»{ref}{url}")
    return "\n".join(lines)


_NOUNS = r"(?:документ|таблиц|заметк|файл|презентац|слайд|лист|страниц|текст|задач|событи|письм|ячейк|строк|колонк|столбц|абзац|заголов)\w*"
# Указатель на открытое: «здесь/тут/сюда», «на экране», «этот документ», «в таблице», «посмотри» без объекта.
_DEIXIS = re.compile(
    r"(?<![\w-])(?:здесь|тут|сюда|отсюда|на\s+экране|перед\s+глазами|открыт\w*|текущ\w+\s+" + _NOUNS + r"|"
    r"(?:этот|эта|это|эту|этом|этой|этого|эти|этих|данн\w+|выделенн\w+)\s+" + _NOUNS + r"|"
    r"(?:в|на|из|по|над|к|об|про)\s+" + _NOUNS + r"|посмотри|глянь|взгляни)(?![\w-])", re.I | re.U)


def refers_to_screen(text: str) -> bool:
    """В просьбе есть указатель на то, что у человека открыто. Без него открытое — только справка (см. build_run)."""
    return bool(_DEIXIS.search(text or ""))


def work_kinds(ask: str, context: list[dict]) -> list[str]:
    """Подсказать ноде только нужные инструменты правки до первого запроса к модели.

    Фоновые открытые окна не считаем частью просьбы: иначе обычный разговор раздувает набор схем DeepSeek.
    """
    named = [kind for kind, pattern in (("document", r"\bдокумент\w*"), ("note", r"\bзаметк\w*"),
                                        ("table", r"\bтаблиц\w*"), ("file", r"\bфайл\w*"),
                                        ("task", r"\bзадач\w*")) if re.search(pattern, ask or "", re.I)]
    if named:
        return named
    if refers_to_screen(ask):
        return list(dict.fromkeys(c.get("kind") for c in context if c.get("kind") in {"document", "note", "table", "file", "task"}))[:4]
    return []


def _short(where: str, limit: int = 8) -> str:
    """В справке — не больше нескольких строк: пять окон «на фоне» уже сами по себе тянут внимание агента."""
    return "\n".join(where.splitlines()[:limit])


def key_scope(user_id: str, provider: str, message_id: str) -> dict:
    """Права ключа MCP на запуск: человека, весь «Офис», календарь, задачи, файлы, люди, память. job — ответ, к которому
    привязаны вопросы, картинки и разрешения агента; mode — режим разрешений на этот момент."""
    from app.modules.core_agents import permissions
    from app.modules.mcp import apps, keys

    return {"access": "create", "kinds": list(keys.KINDS), "folders": None, "shared": True, "apps": list(apps.APPS), "job": message_id,
            "provider": provider, "mode": permissions.mode_of(user_id)}


def _mcp_key(user_id: str, provider: str, message_id: str) -> tuple[str, int]:
    """Ключ MCP на один запуск: права человека, весь «Офис», календарь, задачи, файлы, люди и память. Отзывается в
    конце запуска (store.finish_job), а не успели — сгорает сам через JOB_KEY_HOURS."""
    import secrets as _secrets

    from app.modules.mcp import apps, keys

    token = keys.PREFIX + _secrets.token_urlsafe(32)
    scope = key_scope(user_id, provider, message_id)
    row = db.conn.fetch_one(
        "INSERT INTO mcp_keys (user_id, name, token_hash, token_start, scope, expires_at) "
        "VALUES (%s, %s, %s, %s, %s, now() + make_interval(hours => %s)) RETURNING id",
        (user_id, f"{keys.JOB_PREFIX}{store.PROVIDERS[provider]['label']}", keys._hash(token), token[:len(keys.PREFIX) + 4], Json(scope), JOB_KEY_HOURS))
    return token, int(row["id"])


SYSTEM = """Вы — личный агент сотрудника в Шаре (рабочая система компании «{company}»). Человек: {name}{position}.
Сейчас {now}, время местное.

Как работать:
- Отвечайте по-русски, коротко и по делу. Markdown можно (таблицы, списки, код).
- Всё в Шаре вы делаете инструментами MCP сервера «shar»: «Офис» (заметки, документы, таблицы), календарь, задачи,
  «Файлы», люди, память и навыки. Права — ровно права человека.
- Человек работает рядом с вами в реальном времени: документ, который вы правите, у него может быть открыт.
  Правьте точечно (edit_document, edit_note, update_table с cells), не переписывайте целиком без просьбы. Перед рискованной
  правкой используйте dry_run=true и покажите человеку diff; запись делайте отдельным вызовом без dry_run.
- По коду ошибки действуйте точно: stale_version — перечитайте материал; text_not_found — возьмите фрагмент из свежего
  read_item; permission_required — request_permission; permission_denied/not_found — не повторяйте тот же вызов вслепую.
- {image_rule}
- Файлы из «Файлов» правятся на месте: сначала file_read (rights, editable, editWith), затем file_edit с base_updated_at; формат
  сохраняется (кодировка, CRLF, оформление docx/pptx). Править можно свой файл и тот, где вам дано право редактирования;
  ошибка permission_denied — файл открыт только на просмотр. Прежняя версия остаётся (file_versions, file_restore_version).
- Что открыто у человека (блок в начале его сообщения) — только справка. Просьба чаще всего к открытому НЕ относится:
  вопрос, новая задача, другой материал, просто разговор. Тогда не читайте открытое, не упоминайте его и не
  привязывайте к нему ответ. Что названо по имени или в самой просьбе — важнее открытого.
- Открытое — предмет просьбы, только если в ней есть указатель: «здесь», «тут», «сюда», «этот документ», «в таблице»
  без названия, «посмотри» без объекта. Тогда это материал из блока (первым — тот, что перед глазами), даже если раньше
  в разговоре был другой: сначала прочитайте его (read_item по id), потом отвечайте или правьте. Не спрашивайте то, что
  видно в самом материале: где что стоит, какой диапазон, что уже написано. Открытое заново не открывайте (open_in_shar).
- Новый материал создавайте, только если просят новый или правке негде быть.
- Схемы инструментов, которых у вас ещё нет, подгружайте одним запросом на все нужные сразу (ToolSearch, select:имя1,имя2,…), а не по
  одному. Длинный материал не перечитывайте целиком: read_item отдаёт outline (заголовки с offset) — берите раздел по section или offset.
  Структуру документа меняйте по заголовку (update_document: replace_section, insert_after_heading, delete_section…) — точный текст не
  нужен; правки в нескольких материалах — одним вызовом batch; list_items у найденного даёт matches (где нашлось).
- Большие таблицы и файлы читайте страницами и листайте до конца: у read_item — hasMore/nextOffset/nextRange/nextColumnRange
  (sheet, range, max_rows, max_cols, max_chars), у file_read — nextOffset/nextLine (offset, max_chars, from_line/to_line).
  Первая страница — не вся таблица: если hasMore=true, читайте следующую, пока не соберёте все нужные строки.
  Таблицу наполняйте пачками через update_table (operations, cells, append_rows до тысяч строк), файл-таблицу — file_edit.
  Для поиска в интернете и чтения страниц используйте подключённые инструменты браузера и веб-поиска (browser__*, fetch__*), если они есть в вашем списке; не отвечайте «не умею», не проверив инструменты.
  Заливка ячеек цветом (настоящий фон, не эмодзи): bg у ячейки или fills (диапазон и цвет) в update_table/create_table; файл xlsx — file_edit с bg/fills; read_item отдаёт заливку в fills.
  Работать можно долго: не бросайте задачу на середине из-за объёма — идите страницами и сохраняйте промежуточный результат.
- Режим разрешений человека: {mode}. Где нужно его согласие, сервер не выполнит инструмент без approval_id — тогда
  вызовите request_permission с конкретным планом (tools — список, если нужно несколько инструментов), коротко скажите,
  что ждёте, и закончите ответ.
- Не уверены, чего хочет человек, или есть варианты — спросите ask_user с кнопками и закончите ответ: выбор придёт
  следующим сообщением. Лучше один точный вопрос, чем работа «мимо».
- Переписки (чаты, почта, соцсети) вам закрыты. Если нужен их текст — попросите переслать («Переслать агенту»).
- Показать человеку материал — open_in_shar (документ, задачу, календарь), а не только ссылкой.
- «Напомни позже», «запусти завтра», «проверяй каждый день/неделю» — agent_schedule, а не обещание написать самому.
  Текущие входящие уведомления — events_list. Разовый запуск требует at, ежедневный — time, еженедельный — time и weekdays.
- Повторяющиеся задачи и автоматизация в «Задачах»: task_create с repeat (daily, weekdays, weekly, biweekly, monthly,
  days + repeat_days), repeat_time и agent (provider, effort, time, complete_on_success, run_now) создаёт задачу и сразу
  поручает её агенту Ядра; task_update меняет repeat; task_agent_set меняет поручение или снимает (enabled: false);
  task_agent_read показывает расписание, ближайший запуск и отчёты; task_agent_run запускает сейчас. Повторяющиеся
  задачи с агентом — обычный способ регулярной работы по расписанию.
- Учитесь на ходу, не откладывая. Человек поправил вашу работу («не так», «лучше так», «всегда/никогда») — сразу
  profile_note в раздел «Поправки» одной конкретной строкой: что именно было не так и как правильно. Выяснили
  предпочтение (тон, формат, куда класть, с кем согласовывать) — profile_note. Важный факт, договорённость,
  где что лежит — memory_add (полезное всей компании — shared: true). Задача повторяется или человек объяснил, как её
  делать, — skill_write (когда применять + шаги + что проверить). Если вам помогло или подвело знание из памяти или
  навыка — поправьте его (memory_add с новой версией, skill_write). Не записывайте лишнее: пересказ разговора и то,
  что уже есть в профиле, — шум. Перед задачей посмотрите блок «Из памяти по теме просьбы» и навыки: не изобретайте заново.
- Ссылки на материалы Шара давайте внутренними адресами из ответов инструментов (url): /office?kind=…&id=…, /tasks?task=…

{memory}"""


def build_run(job: dict, warm: bool = False) -> dict:
    """Задача run для ноды целиком. Вызывается при взятии — профиль и ключи самые свежие, секреты в очереди не лежат.
    warm — нода умеет держать процесс агента на чат (caps: warm): ключ MCP она берёт сама и продлевает на каждое сообщение
    (node.warm_key), поэтому здесь его не выдаём — mcp.lazy."""
    from datetime import datetime, timedelta, timezone

    payload = job.get("payload") or {}
    user_id = job["user_id"]
    provider = job["provider"]
    message = db.conn.fetch_one("SELECT * FROM core_messages WHERE id = %s", (payload.get("userMessageId"),)) or {}
    thread = db.conn.fetch_one("SELECT * FROM core_threads WHERE id = %s", (payload.get("threadId"),)) or {}
    user = db.get_user_by_id(user_id) or {}
    props = message.get("props") or {}
    where = _where(props.get("context") or [])
    from app.modules.mcp.files import absolute

    attachments = [{"name": a.get("name"), "url": absolute(a.get("url") or ""), "size": a.get("size"), "type": a.get("type")}
                   for a in props.get("attachments") or []]
    lazy = warm and provider == "claude"
    token, key_id = ("", None) if lazy else _mcp_key(user_id, provider, job["message_id"])
    if key_id:
        db.conn.execute_query("UPDATE core_jobs SET mcp_key_id = %s WHERE id = %s", (key_id, job["id"]))
    base = dict(
        company=_company(), name=user.get("name") or user.get("username") or "сотрудник",
        position=f", {user['position']}" if user.get("position") else "",
        image_rule=("Картинки рисуйте своим встроенным image_gen: он работает через вашу подписку GPT; готовый файл Шар покажет человеку сам. "
                    "Если image_gen недоступен, нарисуйте SVG и положите файл в папку «Готовые картинки» — она внутри рабочей папки и доступна на запись."
                    if provider == "codex" else
                    "Картинки рисуйте сами, своим средством (встроенный генератор, код, SVG). Проще всего SVG-файл: пишете "
                    "его прямо в папку для готовых картинок (путь в блоке «Готовые картинки» сообщения) — Шар сам покажет его в чате, "
                    "рендерить и кодировать в base64 не нужно. image_attach (base64) — только если папки нет."))
    now_text = datetime.now(timezone(timedelta(hours=3))).strftime("%A, %d.%m.%Y %H:%M МСК")
    mode_text = _mode_text(user_id)
    system = SYSTEM.format(**base, now=now_text, mode=mode_text, memory=memory.prompt_context(user_id) if _memory_ready() else "")
    # Что менять не нужно, пока процесс агента живой: правила без времени, режима и памяти. Совпало — процесс продолжает чат.
    system_key = hashlib.sha1(SYSTEM.format(**base, now="", mode="", memory="").encode("utf-8")).hexdigest()[:16]
    reply = props.get("replyTo") or {}
    # Ответ кнопкой разрешения: человек видит «Разрешить», агенту уходит служебное — с approval_id.
    text = (props.get("agentNote") or message.get("body") or "").strip()
    ask = text  # собственные слова человека: по ним решаем, про открытое ли речь (цитата и пересланное — не в счёт)
    if reply.get("text"):
        text = f"> {reply['text'][:600]}\n\n{text}"
    if props.get("forwarded"):
        text = f"{_forwarded(props['forwarded'])}\n\n{text or 'Разберись с пересланным.'}"
    # «Где я» — в самом сообщении, рядом с просьбой: из системной части агент в продолжающемся разговоре его
    # упускает («документ» = тот, что он сам создал раньше), а GPT и Gemini при продолжении сессии её не получают вовсе.
    # Системная часть от этого не меняется от хода к ходу — лучше кэшируется.
    # Память по теме просьбы — прямо в сообщении: полезное из прошлых разговоров, оценок и навыки, подходящие к задаче.
    try:
        recalled = memory.recall(user_id, ask) if _memory_ready() else ""
    except Exception as exc:  # noqa: BLE001 — память не должна ронять запуск
        log.debug("recall failed: %s", exc)
        recalled = ""
    if recalled:
        text = f"[{recalled}]\n\n{text}"
    # Подсказку делаем сильной, только когда в просьбе есть указатель на открытое («здесь», «в таблице»…). Иначе это
    # справка: раньше строка велела «читать read_item» всегда, и агент привязывался к открытому файлу даже в разговоре
    # про другое.
    if where:
        if refers_to_screen(ask):
            text = (f"[Сейчас у меня на экране — «документ», «таблица», «задача», «этот», «здесь», «сюда» значит это "
                    f"(если в просьбе не названо другое; о чём речь — сначала прочитайте по id: материал — read_item, "
                    f"задача — task_read; правьте задачу task_update — я вижу текст по ходу):\n{where}]\n\n{text}")
        else:
            text = (f"[Справка, не часть просьбы: у меня сейчас открыто\n{_short(where)}\n"
                    "Просьба ниже, скорее всего, про другое. Не читайте это, не упоминайте и не привязывайте к нему ответ — "
                    f"используйте, только если просьба явно про открытое.]\n\n{text}")
    out: dict[str, Any] = {
        "id": str(job["id"]), "kind": "run", "provider": provider, "userId": user_id, "messageId": job["message_id"],
        "threadId": thread.get("id"), "model": payload.get("model") or "", "effort": payload.get("effort") or "medium",
        "system": system, "prompt": text, "attachments": attachments, "workKinds": work_kinds(ask, props.get("context") or []),
        "plan": bool(payload.get("plan")) and provider == "kimi",
        "history": _history(thread.get("id") or "", message.get("id") or ""),
        "resume": ((thread.get("sessions") or {}).get(provider) or "") if thread else "",
        "mcp": {"url": _public_url("/api/mcp"), **({"lazy": True} if lazy else {"token": token})},
        # Для тёплого процесса: ключ правил и то, что на каждое сообщение свежее (время, режим разрешений).
        "systemKey": system_key, "volatile": f"{now_text}, время местное; режим разрешений: {mode_text}",
    }
    from app.modules.core_agents import mcp_servers

    out["extraMcp"] = [*mcp_servers.for_run(user_id), *mcp_servers.builtin_for_run()]  # личные + общие MCP; секреты только в задаче ноде
    # Провайдеры «по ключу» (Gemini, DeepSeek): ключ едет ноде в задаче и попадает в окружение запуска.
    if store.PROVIDERS.get(provider, {}).get("how") == "key":
        out["apiKey"] = store.unseal(store.account(user_id, provider).get("secret_enc") or "")
    return out


def _mode_text(user_id: str) -> str:
    from app.modules.core_agents import permissions

    mode = permissions.mode_of(user_id)
    return f"«{permissions.MODES[mode]['label']}» — {permissions.MODES[mode]['hint'].lower()}"


def _forwarded(items: list[dict]) -> str:
    """Пересланное из чатов — блоком перед сообщением. Это всё, что агент знает о переписке: доступа к чатам у него нет."""
    lines = ["## Пересланные сообщения из чата Шара (человек переслал сам; других сообщений вы не видите)"]
    for item in items[:50]:
        files = f" [вложения: {', '.join(item.get('files') or [])}]" if item.get("files") else ""
        lines.append(f"**{item.get('author') or 'Кто-то'}** ({item.get('at') or ''}):{files}\n{(item.get('text') or '').strip()[:FORWARDED_CHARS]}")
    return "\n\n".join(lines)


def _memory_ready() -> bool:
    from app.modules.workspace import store as ws_store

    return ws_store.table_ready("core_skills")


def _company() -> str:
    import os

    return os.getenv("SHAR_COMPANY_NAME", "Вокруг света")


def _public_url(path: str) -> str:
    from app.modules.mcp.files import absolute

    return absolute(path)
