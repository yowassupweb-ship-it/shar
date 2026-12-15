"""Техподдержка: доступ, свои категории, клейм создателем, передача только админом, переписка и отбивки."""

from __future__ import annotations

import pytest


@pytest.fixture()
def clean_support(users):
    from app.core.db import db

    db.conn.execute_query("DELETE FROM support_tickets")
    db.conn.execute_query("DELETE FROM support_category_assignees")
    db.conn.execute_query("DELETE FROM support_categories")
    yield
    db.conn.execute_query("DELETE FROM support_tickets")
    db.conn.execute_query("DELETE FROM support_category_assignees")
    db.conn.execute_query("DELETE FROM support_categories")
    for name in ("anna", "boris", "clara"):
        db.update_user(users.ids[name], {"enabledTools": []})


@pytest.fixture()
def staff(users, clean_support):
    from app.core.db import db

    # Доступ к техподдержке — тот же, что к «Заявкам» (site-leads / manage-leads), отдельного флага нет.
    db.update_user(users.ids["anna"], {"enabledTools": ["site-leads"]})
    db.update_user(users.ids["boris"], {"enabledTools": ["site-leads"]})
    return users.ids


def support_notices(user_client, uid, ticket_id):
    chat = user_client.get(f"/api/chats/notifications/{uid}").json()
    messages = user_client.get(f"/api/chats/{chat['id']}/messages").json()
    if isinstance(messages, dict):
        messages = messages["messages"]
    return [m for m in messages if (m.get("metadata") or {}).get("linkedSupportTicketId") == str(ticket_id)]


def test_access_meta_and_admin_only_settings(client, users, admin, anna, clara, staff):
    assert client.get("/api/support/tickets").status_code == 401
    assert clara.get("/api/support/meta").status_code == 403
    assert clara.get("/api/support/tickets").status_code == 403
    assert clara.get("/api/support/waiting").status_code == 403
    assert clara.post("/api/support/tickets", json={"category": "auth", "problem": "Не могу войти"}).status_code == 403

    r = admin.get("/api/support/meta")
    assert r.status_code == 200, r.text
    meta = r.json()
    assert meta["ready"] is True and meta["canManage"] is True
    assert [(c["id"], c["label"], c["builtin"]) for c in meta["categories"]] == [
        ("auth", "Авторизация", True),
        ("interface", "Интерфейс", True),
        ("availability", "Доступность сайта", True),
        ("other", "Другое", True),
    ]
    assert meta["problems"] == ["Не могу купить", "Не могу войти", "Не могу оформить", "Рейт-лимит"]
    assert [p["id"] for p in meta["priorities"]] == ["low", "normal", "high", "urgent"]
    # Обращение сразу в работе — статуса «Новое» и шага «Взять в работу» нет.
    assert [s["id"] for s in meta["statuses"]] == ["in_progress", "resolved", "closed"]
    allowed = {u["id"] for u in meta["users"]}
    assert staff["anna"] in allowed and staff["boris"] in allowed and staff["clara"] not in allowed

    # Менеджер пользуется модулем, но настройки категорий и передач — только у админа.
    assert anna.get("/api/support/meta").json()["canManage"] is False
    assert anna.post("/api/support/categories", json={"label": "Оплата"}).status_code == 403
    assert anna.put("/api/support/assignees", json={"assignees": {"auth": users.ids["boris"]}}).status_code == 403
    assert clara.post("/api/support/categories", json={"label": "Оплата"}).status_code == 403

    # Доступ определяется «Заявками»: старый флаг support без них не пускает, manage-leads — пускает.
    from app.core.db import db

    db.update_user(users.ids["clara"], {"enabledTools": ["support"]})
    assert clara.get("/api/support/meta").status_code == 403
    db.update_user(users.ids["clara"], {"enabledTools": ["manage-leads"]})
    assert clara.get("/api/support/meta").status_code == 200
    db.update_user(users.ids["anna"], {"enabledTools": []})
    assert anna.get("/api/support/meta").status_code == 403
    db.update_user(users.ids["anna"], {"enabledTools": ["site-leads"]})
    assert anna.get("/api/support/meta").status_code == 200
    db.update_user(users.ids["clara"], {"enabledTools": []})

    # Админ задаёт свою категорию; она попадает в справочник после встроенных.
    r = admin.post("/api/support/categories", json={"label": "Оплата"})
    assert r.status_code == 200, r.text
    custom = r.json()["categories"][-1]
    assert custom["label"] == "Оплата" and custom["builtin"] is False
    assert admin.post("/api/support/categories", json={"label": "оплата"}).status_code == 400
    assert admin.post("/api/support/categories", json={"label": "   "}).status_code == 400
    labels = [c["label"] for c in anna.get("/api/support/meta").json()["categories"]]
    assert labels == ["Авторизация", "Интерфейс", "Доступность сайта", "Другое", "Оплата"]


def test_ticket_claim_transfer_messages_and_statuses(users, admin, anna, boris, clara, staff):
    from app.core.db import db

    # Пётр тоже с доступом к «Заявкам»: видит все обращения, но уведомления — только по своим категориям/обращениям.
    viewer_id = users.create("peter")
    db.update_user(viewer_id, {"enabledTools": ["site-leads"]})
    viewer = users.login("peter")

    # Менеджер создаёт обращение во время звонка — оно уже в работе, создатель становится менеджером.
    r = anna.post("/api/support/tickets", json={
        "category": "auth", "problem": "Не могу войти", "priority": "high",
        "touristName": "Ольга", "touristContact": "+7 900 000-00-00",
        "description": "Турист не может войти в личный кабинет, не приходит код",
    })
    assert r.status_code == 200, r.text
    ticket = r.json()["ticket"]
    tid = ticket["id"]
    assert ticket["status"] == "in_progress" and ticket["statusLabel"] == "В работе"
    assert ticket["priority"] == "high" and ticket["priorityLabel"] == "Высокий"
    assert ticket["managerId"] == users.ids["anna"] and ticket["managerName"] == "Anna"
    assert ticket["assigneeId"] is None and ticket["assigneeName"] == ""
    assert ticket["categoryLabel"] == "Авторизация"

    # Первое сообщение менеджера уже в переписке обращения.
    detail = anna.get(f"/api/support/tickets/{tid}").json()
    assert [(m["authorId"], m["text"]) for m in detail["messages"]] == [
        (users.ids["anna"], "Турист не может войти в личный кабинет, не приходит код"),
    ]

    # Админ назначает технического специалиста на категорию; открытое обращение переназначается,
    # специалист получает отбивку в уведомления.
    r = admin.put("/api/support/assignees", json={"assignees": {"auth": users.ids["boris"]}})
    assert r.status_code == 200, r.text
    auth = next(c for c in r.json()["categories"] if c["id"] == "auth")
    assert auth["assigneeId"] == users.ids["boris"] and auth["assigneeName"] == "Boris"
    listed = anna.get("/api/support/tickets").json()
    found = next(item for item in listed["tickets"] if item["id"] == tid)
    assert found["assigneeId"] == users.ids["boris"] and found["assigneeName"] == "Boris"
    assert listed["counts"]["in_progress"] == 1 and listed["counts"]["all"] == 1
    assert len(support_notices(boris, users.ids["boris"], tid)) == 1
    # Создатель не получает отбивку о передаче, а сторонний сотрудник с доступом не получает её вообще.
    assert len(support_notices(anna, users.ids["anna"], tid)) == 0
    assert len(support_notices(viewer, viewer_id, tid)) == 0
    # Все с доступом видят все обращения и могут открыть карточку с перепиской.
    assert any(item["id"] == tid for item in viewer.get("/api/support/tickets").json()["tickets"])
    viewer_detail = viewer.get(f"/api/support/tickets/{tid}").json()
    assert viewer_detail["ticket"]["managerName"] == "Anna" and len(viewer_detail["messages"]) == 1

    # Исполнителем может быть только сотрудник с доступом к техподдержке.
    assert admin.put("/api/support/assignees", json={"assignees": {"auth": users.ids["clara"]}}).status_code == 400
    assert admin.put("/api/support/assignees", json={"assignees": {"unknown": users.ids["boris"]}}).status_code == 400

    # Новое обращение категории сразу уходит специалисту категории и тоже даёт ему отбивку.
    r = boris.post("/api/support/tickets", json={"category": "auth", "problem": "Рейт-лимит", "priority": "urgent"})
    assert r.status_code == 200, r.text
    second = r.json()["ticket"]
    assert second["assigneeId"] == users.ids["boris"] and second["managerId"] == users.ids["boris"]

    # Специалист отвечает менеджеру (уточнение), менеджер получает уведомление.
    r = boris.post(f"/api/support/tickets/{tid}/messages", json={"text": "Уточните, какой браузер и устройство?"})
    assert r.status_code == 200, r.text
    reply = r.json()["message"]
    assert reply["authorId"] == users.ids["boris"] and "браузер" in reply["text"]
    detail = anna.get(f"/api/support/tickets/{tid}").json()
    assert [(m["authorId"], m["text"]) for m in detail["messages"]][-1] == (users.ids["boris"], reply["text"])
    assert len(support_notices(anna, users.ids["anna"], tid)) == 1
    assert len(support_notices(boris, users.ids["boris"], tid)) == 1  # только первичная передача
    assert len(support_notices(viewer, viewer_id, tid)) == 0  # чужая категория — тишина

    # Менеджер пишет специалисту — отбивка снова уходит специалисту.
    r = anna.post(f"/api/support/tickets/{tid}/messages", json={"text": "Safari на iPhone, ошибка после кода"})
    assert r.status_code == 200, r.text
    assert len(support_notices(boris, users.ids["boris"], tid)) == 2
    assert len(support_notices(viewer, viewer_id, tid)) == 0

    # Категорию меняет только админ; специалист на обращении не задаётся вручную — он из настроек категории.
    assert anna.patch(f"/api/support/tickets/{tid}", json={"category": "interface"}).status_code == 403
    assert anna.patch(f"/api/support/tickets/{tid}", json={"assigneeId": users.ids["clara"]}).status_code == 403
    assert anna.patch(f"/api/support/tickets/{tid}", json={"assigneeId": None}).status_code == 403
    assert admin.patch(f"/api/support/tickets/{tid}", json={"assigneeId": users.ids["boris"]}).status_code == 400
    assert admin.patch(f"/api/support/tickets/{tid}", json={"assigneeId": None}).status_code == 400

    # Смена категории админом пересчитывает специалиста по настройкам категории.
    r = admin.patch(f"/api/support/tickets/{tid}", json={"category": "interface"})
    assert r.status_code == 200, r.text
    assert r.json()["ticket"]["category"] == "interface" and r.json()["ticket"]["assigneeId"] is None

    # Назначаем специалиста категории «Интерфейс» — открытое обращение следует за настройкой и шлёт отбивку.
    r = admin.put("/api/support/assignees", json={"assignees": {"auth": users.ids["boris"], "interface": users.ids["boris"]}})
    assert r.status_code == 200, r.text
    assert len(support_notices(boris, users.ids["boris"], tid)) == 3
    r = admin.patch(f"/api/support/tickets/{tid}", json={"category": "auth"})
    assert r.status_code == 200 and r.json()["ticket"]["assigneeId"] == users.ids["boris"]
    assert len(support_notices(boris, users.ids["boris"], tid)) == 3  # тот же специалист — без лишней отбивки

    # Статусы и приоритеты менеджер меняет сам; создатель остаётся прежним.
    r = anna.patch(f"/api/support/tickets/{tid}", json={"status": "resolved", "priority": "low"})
    body = r.json()["ticket"]
    assert body["status"] == "resolved" and body["resolvedAt"] and body["priorityLabel"] == "Низкий"
    r = anna.patch(f"/api/support/tickets/{tid}", json={"status": "closed"})
    assert r.json()["ticket"]["status"] == "closed"
    r = anna.patch(f"/api/support/tickets/{tid}", json={"status": "in_progress"})
    body = r.json()["ticket"]
    assert body["status"] == "in_progress" and body["resolvedAt"] is None
    assert body["managerId"] == users.ids["anna"]
    # Старый статус new (до обновления) понимается как «в работе».
    r = anna.patch(f"/api/support/tickets/{tid}", json={"status": "new"})
    assert r.status_code == 200 and r.json()["ticket"]["status"] == "in_progress"

    # Счётчик «ждут ответа»: специалисту — сообщения менеджера, менеджеру — ответ специалиста.
    assert boris.get("/api/support/waiting").json()["total"] == 1  # последнее сообщение — менеджера Анны
    assert anna.get("/api/support/waiting").json()["total"] == 0
    r = boris.post(f"/api/support/tickets/{tid}/messages", json={"text": "Починили вход, попробуйте снова"})
    assert r.status_code == 200
    assert boris.get("/api/support/waiting").json()["total"] == 0
    assert anna.get("/api/support/waiting").json()["total"] == 1  # пришёл ответ специалиста

    # Специалист отметил проблему решённой — менеджеру-создателю приходит уведомление,
    # а сторонним сотрудникам с доступом — нет.
    anna_before = len(support_notices(anna, users.ids["anna"], tid))
    r = boris.patch(f"/api/support/tickets/{tid}", json={"status": "resolved"})
    assert r.status_code == 200 and r.json()["ticket"]["status"] == "resolved"
    anna_after = support_notices(anna, users.ids["anna"], tid)
    assert len(anna_after) == anna_before + 1
    assert "проблема решена" in anna_after[-1]["content"]
    assert len(support_notices(viewer, viewer_id, tid)) == 0
    # Повторное «Решено» и закрытие уже решённого не шлют лишних уведомлений.
    assert boris.patch(f"/api/support/tickets/{tid}", json={"status": "resolved"}).status_code == 200
    assert boris.patch(f"/api/support/tickets/{tid}", json={"status": "closed"}).status_code == 200
    assert len(support_notices(anna, users.ids["anna"], tid)) == anna_before + 1
    # Менеджер сам закрывает своё обращение — уведомление себе не приходит.
    r = boris.patch(f"/api/support/tickets/{tid}", json={"status": "in_progress"})
    assert r.status_code == 200
    anna_before = len(support_notices(anna, users.ids["anna"], tid))
    assert anna.patch(f"/api/support/tickets/{tid}", json={"status": "closed"}).status_code == 200
    assert len(support_notices(anna, users.ids["anna"], tid)) == anna_before

    # Архив: решённые и закрытые не показываются во «Все» и не считаются в его
    # счётчике, но остаются доступны в своих фильтрах (вкладки «Решено»/«Закрыты»).
    archive_all = anna.get("/api/support/tickets").json()
    assert tid not in [item["id"] for item in archive_all["tickets"]]
    assert archive_all["counts"]["all"] == archive_all["counts"]["in_progress"] == 1
    closed_list = anna.get("/api/support/tickets", params={"status": "closed"}).json()["tickets"]
    assert [item["id"] for item in closed_list] == [tid]
    all_list = anna.get("/api/support/tickets", params={"status": "all"}).json()
    assert {item["id"] for item in all_list["tickets"]} == {tid, second["id"]}
    assert all_list["counts"]["all"] == 1

    # Поиск и фильтры (по умолчанию — по активным; в архиве — с фильтром статуса).
    search = anna.get("/api/support/tickets", params={"q": "ольга"}).json()["tickets"]
    assert search == []
    archived_search = anna.get("/api/support/tickets", params={"q": "ольга", "status": "closed"}).json()["tickets"]
    assert [item["id"] for item in archived_search] == [tid]
    urgent = anna.get("/api/support/tickets", params={"priority": "urgent"}).json()["tickets"]
    assert [item["id"] for item in urgent] == [second["id"]]
    mine_anna = anna.get("/api/support/tickets", params={"scope": "mine"}).json()["tickets"]
    assert mine_anna == []
    mine_closed = anna.get("/api/support/tickets", params={"scope": "mine", "status": "closed"}).json()["tickets"]
    assert [item["id"] for item in mine_closed] == [tid]
    unassigned = anna.get("/api/support/tickets", params={"scope": "unassigned"}).json()["tickets"]
    assert all(item["assigneeId"] is None for item in unassigned)

    # Ошибки валидации.
    assert anna.post("/api/support/tickets", json={"category": "auth", "problem": ""}).status_code == 400
    assert anna.post("/api/support/tickets", json={"category": "nope", "problem": "Сбой"}).status_code == 400
    assert anna.post("/api/support/tickets", json={"category": "auth", "problem": "Сбой", "priority": "bad"}).status_code == 400
    assert anna.patch(f"/api/support/tickets/{tid}", json={"status": "bad"}).status_code == 400
    assert anna.patch("/api/support/tickets/99999999", json={"status": "closed"}).status_code == 404
    assert anna.post(f"/api/support/tickets/{tid}/messages", json={"text": "   "}).status_code == 400
    assert anna.post("/api/support/tickets/99999999/messages", json={"text": "привет"}).status_code == 404


def test_message_attachments(users, admin, anna, boris, staff):
    png = bytes.fromhex(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
        "0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082"
    )
    r = anna.post("/api/upload?origin=chat", files={"file": ("screen.png", png, "image/png")})
    assert r.status_code == 200, r.text
    uploaded = r.json()
    image_url = uploaded["url"]
    assert image_url.startswith("/api/uploads/")

    r = anna.post("/api/support/tickets", json={"category": "auth", "problem": "Скриншот ошибки", "description": ""})
    assert r.status_code == 200, r.text
    tid = r.json()["ticket"]["id"]
    admin.put("/api/support/assignees", json={"assignees": {"auth": users.ids["boris"]}})
    image = {"url": image_url, "name": "screen.png", "mime": "image/png", "size": len(png), "type": "image"}

    # Можно отправить одно вложение без текста — специалист получит отбивку с именем файла.
    r = anna.post(f"/api/support/tickets/{tid}/messages", json={"text": "", "attachments": [image]})
    assert r.status_code == 200, r.text
    message = r.json()["message"]
    assert message["text"] == "" and message["attachments"] == [image]
    notice = support_notices(boris, users.ids["boris"], tid)[-1]
    assert "screen.png" in notice["content"]
    detail = anna.get(f"/api/support/tickets/{tid}").json()
    assert detail["messages"][-1]["attachments"] == [image]

    # Текст + файл: вложение сохраняется вместе с сообщением.
    r = anna.post("/api/upload?origin=chat", files={"file": ("log.txt", b"error log", "text/plain")})
    assert r.status_code == 200, r.text
    file_url = r.json()["url"]
    file_att = {"url": file_url, "name": "log.txt", "mime": "text/plain", "size": 9, "type": "file"}
    r = anna.post(f"/api/support/tickets/{tid}/messages", json={
        "text": "Лог во вложении", "attachments": [file_att, {**file_att, "url": image_url, "name": "screen.png", "type": "image"}],
    })
    assert r.status_code == 200, r.text
    saved = r.json()["message"]
    assert [a["name"] for a in saved["attachments"]] == ["log.txt", "screen.png"]
    assert saved["attachments"][1]["type"] == "image"

    # Проверки вложений.
    assert anna.post(f"/api/support/tickets/{tid}/messages", json={"text": "", "attachments": []}).status_code == 400
    assert anna.post(f"/api/support/tickets/{tid}/messages", json={
        "text": "ссылка", "attachments": [{"url": "https://evil.example/x", "name": "x"}],
    }).status_code == 400
    assert anna.post(f"/api/support/tickets/{tid}/messages", json={
        "text": "много", "attachments": [{**file_att, "url": f"/api/uploads/file{i}.txt"} for i in range(11)],
    }).status_code == 400


def test_custom_category_on_ticket(users, admin, anna, boris, staff):
    # Встроенная категория «Другое» есть в настройках и получает специалиста по категории.
    meta = admin.get("/api/support/meta").json()
    other = next(c for c in meta["categories"] if c["id"] == "other")
    assert other["label"] == "Другое" and other["builtin"] is True
    r = admin.put("/api/support/assignees", json={"assignees": {"other": users.ids["boris"]}})
    assert r.status_code == 200, r.text
    r = anna.post("/api/support/tickets", json={"category": "other", "problem": "Другой вопрос", "priority": "normal"})
    assert r.status_code == 200, r.text
    assert r.json()["ticket"]["categoryLabel"] == "Другое" and r.json()["ticket"]["assigneeId"] == users.ids["boris"]

    # «Другое»: менеджер может задать своё название категории прямо в обращении.
    r = anna.post("/api/support/tickets", json={
        "category": "", "customCategory": "Оплата", "problem": "Не проходит платёж", "priority": "normal",
    })
    assert r.status_code == 200, r.text
    first = r.json()["ticket"]
    custom_id = first["category"]
    assert custom_id.startswith("custom_") and first["categoryLabel"] == "Оплата"
    assert first["assigneeId"] is None and first["status"] == "in_progress"

    # Повтор того же названия в другом регистре переиспользует категорию, а не плодит дубли.
    r = boris.post("/api/support/tickets", json={"category": "", "customCategory": "  оплата ", "problem": "Чек не пришёл"})
    assert r.status_code == 200, r.text
    second = r.json()["ticket"]
    assert second["category"] == custom_id

    # Название встроенной категории не создаёт дубль.
    r = anna.post("/api/support/tickets", json={"category": "", "customCategory": "Авторизация", "problem": "Вход"})
    assert r.status_code == 200 and r.json()["ticket"]["category"] == "auth"

    meta = anna.get("/api/support/meta").json()
    custom = [c for c in meta["categories"] if c["id"] == custom_id]
    assert len(custom) == 1 and custom[0]["label"] == "Оплата" and custom[0]["builtin"] is False

    # Админ назначает исполнителя своей категории — открытые обращения категории переназначаются.
    r = admin.put("/api/support/assignees", json={"assignees": {custom_id: users.ids["boris"]}})
    assert r.status_code == 200, r.text
    assert next(c for c in r.json()["categories"] if c["id"] == custom_id)["assigneeName"] == "Boris"
    listed = anna.get("/api/support/tickets", params={"category": custom_id}).json()["tickets"]
    assert {item["id"] for item in listed} == {first["id"], second["id"]}
    assert all(item["assigneeId"] == users.ids["boris"] for item in listed)

    # Новая категория без названия или слишком длинная — ошибка.
    assert anna.post("/api/support/tickets", json={"category": "", "customCategory": "   ", "problem": "Сбой"}).status_code == 400
    assert anna.post("/api/support/tickets", json={"category": "", "customCategory": "я" * 81, "problem": "Сбой"}).status_code == 400
