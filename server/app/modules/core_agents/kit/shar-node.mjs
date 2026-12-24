#!/usr/bin/env node
// Нода «Ядра» Шара: личные агенты сотрудников (Claude Code, Codex, Gemini CLI, Kimi Code, DeepSeek по API) на сервере
// компании.
//
// Нода сама звонит в Шар — длинный опрос POST /api/core/node/poll (держит до 25 с, пока нет работы), так что ей не
// нужен белый адрес. Задачи:
//   run          ответить в чате «Ядра»: запустить CLI провайдера или поговорить с его API, поток событий → шаги,
//                текст, ход работы, лимиты
//   login        войти в подписку человека (claude auth login / codex login --device-auth / kimi login) в его каталоге
//   login_code   код со страницы входа Claude → в идущий вход
//   login_cancel / logout
// Каталог человека — <SHAR_NODE_HOME>/users/<id>: там его вход в подписки, сессии CLI и рабочая папка. Учётные данные
// подписок с ноды никуда не уходят. Инструменты Шара агент получает по MCP с ключом на один запуск (выдаёт Шар).
//
// Без зависимостей: Node.js 20+. Окружение: SHAR_URL, SHAR_NODE_TOKEN, SHAR_NODE_HOME (по умолчанию ~/shar-node),
// SHAR_NODE_PARALLEL (4), SHAR_NODE_SHARED_HOME=1 — для разработки: CLI работают под входом этой машины.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.6.3"; // 1.6.3 — DeepSeek получает все инструменты Шара, браузер (Obscura) и личные MCP (http/npm) с первого запроса; 1.6.2 — автоматизация задач; 1.6.1 — заливка ячеек; 1.6.0 — большие таблицы и файлы; 1.5.9 — повтор при обрыве DeepSeek
const SHAR_URL = String(process.env.SHAR_URL || "").replace(/\/+$/, "");
const TOKEN = String(process.env.SHAR_NODE_TOKEN || "");
// Отпечаток этого файла — так же, как его считает Шар (переводы строк без \r): разошёлся с присланным в опросе —
// пора обновиться.
const OWN_HASH = (() => {
  try { return createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").replace(/\r\n/g, "\n")).digest("hex").slice(0, 16); } catch { return ""; }
})();
const ROOT = process.env.SHAR_NODE_HOME || path.join(os.homedir(), "shar-node");
const SHARED_HOME = process.env.SHAR_NODE_SHARED_HOME === "1";
const PARALLEL = Math.max(1, Number(process.env.SHAR_NODE_PARALLEL) || 4);
const CLI = {
  claude: process.env.CLAUDE_COMMAND || "claude",
  codex: process.env.CODEX_COMMAND || "codex",
  gemini: process.env.GEMINI_COMMAND || "gemini",
  kimi: process.env.KIMI_COMMAND || "kimi",
};
// Один запуск агента может идти часами (большие таблицы и файлы): предел настраивается минутами, по умолчанию 6 часов.
const RUN_TIMEOUT_MIN = Math.max(1, Number(process.env.SHAR_RUN_TIMEOUT_MIN) || 360);
const RUN_TIMEOUT_MS = RUN_TIMEOUT_MIN * 60_000;
const RUN_TIMEOUT_LABEL = RUN_TIMEOUT_MIN % 60 === 0 ? `${RUN_TIMEOUT_MIN / 60} ч` : `${RUN_TIMEOUT_MIN} мин`;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
// Раздутая сессия дороже новой: каждый шаг пересылает весь контекст. Сначала сжимаем (/compact), потом — заново.
// Пороги — как у наблюдателей MBOX (scripts/chat-threads.mjs), проверены там на живых чатах.
const COMPACT_AT = 80_000;
const ROTATE_AT = 120_000;
const MAX_STEP_TEXT = 1500;
const MAX_STEP_INPUT = 1200;
const MAX_STEP_OUTPUT = 2500;
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

if (!SHAR_URL || !TOKEN) {
  console.error("Нужны SHAR_URL и SHAR_NODE_TOKEN (Админка → Ядро → Ноды)");
  process.exit(2);
}

// ── связь с Шаром ────────────────────────────────────────────────────────────

async function shar(pathname, body, timeoutMs = 40_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${SHAR_URL}${pathname}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Шар ${res.status}: ${data.detail || data.error || res.statusText}`), { status: res.status });
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Поток текста доходит до чата примерно три раза в секунду; итог (done/failed) — сразу. */
function reporter(job, onStop) {
  let queue = [];
  let timer = null;
  let sending = Promise.resolve();
  let firstTextSent = false;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!queue.length) return sending;
    const events = queue;
    queue = [];
    sending = sending.then(async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const res = await shar(`/api/core/node/jobs/${job.id}/events`, { events });
          if (res.stop) onStop?.();
          return;
        } catch (error) {
          if (error.status === 404) return onStop?.();
          await sleep(1000 * (attempt + 1));
        }
      }
      log(`задача ${job.id}: события не дошли до Шара`);
    });
    return sending;
  };
  return {
    send(event) {
      // Подряд идущий прогресс сливается: важно последнее состояние, а не каждый кадр.
      const last = queue[queue.length - 1];
      if (event.type === "progress" && last?.type === "progress") queue[queue.length - 1] = { ...last, ...event };
      else queue.push(event);
      if (event.type === "done" || event.type === "failed" || event.type === "login") return flush();
      if (event.type === "progress" && event.body && !firstTextSent) {
        firstTextSent = true;
        return flush(); // первый видимый текст не ждёт 700 мс пачки
      }
      if (!timer) timer = setTimeout(flush, 300);
      return sending;
    },
    flush,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (value, limit) => {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};
const stringify = (value) => (typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 1));

// ── запуск CLI ───────────────────────────────────────────────────────────────

/** Аргумент для cmd.exe: на Windows CLI из npm — это .cmd, запускаются только через cmd. Аргументы у нас простые
 *  (флаги, пути, модели) — длинный текст и секреты идут через stdin и файлы, так что хватает кавычек. */
function winQuote(arg) {
  const value = String(arg);
  if (/[&|<>^%!"]/.test(value)) throw new Error(`Недопустимый аргумент CLI: ${value.slice(0, 40)}`);
  return value === "" || /[\s,;=()]/.test(value) ? `"${value}"` : value;
}

// Окружение ноды для CLI — без её собственных секретов: токен ноды и всё, что похоже на ключи и пароли, агентам не
// достаётся (модель с оболочкой иначе читает их командой env — так и случилось с Gemini). Нужное запуску (ключ MCP,
// ключ Gemini) передаётся явно — аргументом env.
const SECRET_ENV = /^SHAR_NODE_|TOKEN|SECRET|PASSW|API_?KEY|PRIVATE|CREDENTIAL|^AWS_/i;
const CHILD_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)));

function run(command, args, { env, cwd, stdin = null, pty = false } = {}) {
  const options = { cwd, env: { ...CHILD_ENV, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true };
  if (process.platform === "win32") {
    const line = [command, ...args].map(winQuote).join(" ");
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true });
    if (stdin !== null) child.stdin.end(stdin);
    return child;
  }
  // Вход в CLI ждёт терминал: `script` даёт ему псевдотерминал без лишних зависимостей.
  const child = pty
    ? spawn("script", ["-qfec", [command, ...args].map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(" "), "/dev/null"], options)
    : spawn(command, args, options);
  if (stdin !== null) child.stdin.end(stdin);
  return child;
}

/** Короткая команда целиком: { code, out }. */
function exec(command, args, opts = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = run(command, args, opts);
    } catch (error) {
      return resolve({ code: -1, out: String(error.message || error) });
    }
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, out: String(error.message || error) }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out }); });
  });
}

const stripAnsi = (text) => String(text || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "");

async function detectClis() {
  const versions = await Promise.all(Object.entries(CLI).map(async ([provider, command]) => {
    const res = await exec(command, ["--version"], {}, 30_000);
    const version = stripAnsi(res.out).trim().split("\n").pop();
    return [provider, res.code === 0 && version ? version.slice(0, 60) : ""];
  }));
  browser = findObscura();
  // DeepSeek работает по HTTP API — CLI у него нет, нужны только сеть и ключ человека. Но Шар отдаёт задачу ноде, у
  // которой в clis есть провайдер (store.claim), поэтому «умею DeepSeek» нужно сказать явно, иначе ответ не придёт.
  return { ...Object.fromEntries(versions.filter(([, version]) => version)), deepseek: "api" };
}

// Браузер для агентов — Obscura (MCP по stdio): страницы, формы, скриншоты. Ставит его установщик ноды; нет — агенты
// работают без браузера (поиск и чтение страниц у CLI свои).
let browser = "";
function findObscura() {
  const candidates = [process.env.OBSCURA_COMMAND, "/opt/shar-node/bin/obscura"].filter(Boolean);
  return candidates.find((file) => { try { return fs.statSync(file).isFile(); } catch { return false; } }) || "";
}

// ── каталог человека ─────────────────────────────────────────────────────────

function userDirs(userId) {
  const safe = String(userId).replace(/[^A-Za-z0-9_-]/g, "_");
  const base = path.join(ROOT, "users", safe);
  const home = SHARED_HOME ? os.homedir() : path.join(base, "home");
  const dirs = {
    base, home, work: path.join(base, "work"), runs: path.join(base, "runs"),
    codexHome: SHARED_HOME ? path.join(os.homedir(), ".codex") : path.join(base, "home", ".codex"),
    kimiHome: SHARED_HOME ? path.join(os.homedir(), ".kimi-code") : path.join(base, "home", ".kimi-code"),
  };
  for (const dir of [dirs.work, dirs.runs, ...(SHARED_HOME ? [] : [dirs.home, dirs.codexHome, dirs.kimiHome])]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dirs;
}

function userEnv(dirs) {
  if (SHARED_HOME) return {};
  return { HOME: dirs.home, USERPROFILE: dirs.home, CODEX_HOME: dirs.codexHome, KIMI_CODE_HOME: dirs.kimiHome,
    XDG_CONFIG_HOME: path.join(dirs.home, ".config") };
}

/** Секреты запуска — в файлы с правами 600 в каталоге человека, а не в командную строку (её видно в ps). */
function secretFile(dirs, name, text) {
  const file = path.join(dirs.runs, name);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

// Сессии CLI по чатам: id и контекст для продолжения; у Kimi также накопленные токены — база расхода следующего ответа.
function sessionsFile(dirs) { return path.join(dirs.base, "sessions.json"); }
function readSessions(dirs) { try { return JSON.parse(fs.readFileSync(sessionsFile(dirs), "utf8")); } catch { return {}; } }
function saveSession(dirs, key, value) {
  const all = readSessions(dirs);
  if (value) all[key] = value; else delete all[key];
  fs.writeFileSync(sessionsFile(dirs), JSON.stringify(all), { mode: 0o600 });
}

// ── ответ в чате ─────────────────────────────────────────────────────────────

const running = new Map(); // id задачи → { child, stop() }

function absolute(url) {
  return /^https?:\/\//.test(url || "") ? url : `${SHAR_URL}${url || ""}`;
}

function promptText(job, resumed) {
  const parts = [];
  if (!resumed && job.history?.length) {
    parts.push("## Разговор до этого\n" + job.history.map((m) => `${m.role === "user" ? "Человек" : m.actor || "Агент"}: ${m.text}`).join("\n\n"));
  }
  if (job.attachments?.length) {
    parts.push("## Вложения (скачать по ссылке)\n" + job.attachments.map((a) => `- ${a.name} (${a.type || "файл"}, ${a.size || 0} байт): ${absolute(a.url)}`).join("\n"));
  }
  if (job.outbox) {
    parts.push(`## Готовые картинки\nКартинку, которую вы нарисовали или собрали сами (SVG, PNG, JPEG, WebP, GIF), сохраните файлом в папку ${job.outbox} — Шар сам покажет её человеку под ответом и положит в «Файлы → Агенты». `
      + "Рисунок проще всего писать как SVG прямо в эту папку: рендерить не нужно. Не кодируйте файл в base64 и не вызывайте image_attach — это занимает минуты.");
  }
  parts.push(job.prompt || "");
  return parts.filter(Boolean).join("\n\n");
}

// Возможности MCP меняются быстрее сессий CLI. Краткая памятка предотвращает повторение уже снятых ограничений.
const OFFICE_GUIDE = `Актуальные возможности Шара: list_items даёт snippet; read_item читает документ по id и таблицу по sheet/range.
Большие таблицы и файлы: read_item у таблицы отдаёт страницу (до 5000 строк, 200 колонок и 100 000 знаков JSON за вызов; max_rows/max_cols/max_chars поднимают предел) и поля hasMore/nextOffset/nextRange/nextColumnRange — листайте по ним, пока hasMore не станет false, первая страница не вся таблица. file_read у xlsx отдаёт ВСЕ строки листа (до 200 000) и листается по nextOffset/nextLine (offset, max_chars до 250 000, from_line/to_line до 5000 строк). update_table принимает до 100 операций и до 10 000 ячеек / 5 000 строк за операцию; create_table — до 50 000 строк. Работайте с большими объёмами страницами и сохраняйте промежуточный результат, не бросайте задачу из-за размера.
Документ: update_document mode=insert с after_text вставляет в середину; edit_document replacements заменяет до 50 строк за одну запись, сохраняя оформление. Заметка: read_item показывает вкладки, tab читает одну; edit_note с tab правит только выбранную вкладку, replacements — несколько фрагментов. Таблица: update_table operations меняет несколько листов атомарно. Настоящая заливка ячеек цветом (фон, не эмодзи и не текст): в update_table/create_table у ячейки bg (value можно не указывать — только покрасить), у диапазона — fills:[{range, bg}] или range+bg в операции, цвет #RRGGBB или имя, none снимает заливку; в xlsx-файлах — file_edit mode=cells с bg у cells или fills:[{sheet, range, bg}]. read_item показывает существующую заливку в fills диапазонами.
Для изменений с прошлого визита — changes_list(since=время прошлого визита), затем item_versions и diff_item; перед рискованной записью — dry_run (он показывает diff). Ответ записи содержит updatedAt.
edit_note и edit_document сначала ищут точное совпадение, затем безопасно учитывают типографские пробелы, тире и кавычки; если совпадений несколько — уточните фрагмент.
Задачи: tasks_list → task_read; task_edit меняет один точный фрагмент описания без замены всей задачи, task_update меняет поля или всё описание. Для старого HTML-описания используйте task_update.
Автоматизация задач: task_create с repeat (daily, weekdays, weekly, biweekly, monthly или days:MO,TU / repeat_days), repeat_time и agent (provider, effort, time, complete_on_success, run_now) создаёт задачу и сразу поручает её агенту Ядра; task_update меняет repeat; task_agent_read показывает расписание и отчёты, task_agent_set меняет поручение или снимает (enabled: false), task_agent_run запускает сейчас. Повторяющаяся задача с агентом — обычный способ регулярной работы по расписанию.
Доступы: people_search даёт id человека/отдела; item_access, office_folder_access, task_folder_access, file_access, file_folder_access без role показывают текущие права. role=view/edit выдаёт доступ, role=null снимает прямой; у папки «Офиса» role=move позволяет перемещать и добавлять. В «Спрашивать важное» перед изменением прав запросите разрешение человека.
Файлы: files_list → file_read (в ответе rights, canEdit, editable, editWith, encoding); file_write создаёт новый или заменяет байты по id + base_updated_at; file_edit правит на месте: текст и код (replace, lines по номерам строк из file_read from_line, append; кодировка и CRLF сохраняются), docx/pptx (replace внутри абзаца, оформление остаётся; docx ещё append), xlsx (cells и append_rows). Править можно свой файл и файл, где вам дано право редактирования (в том числе через папку). Каждая замена оставляет версию: file_versions, file_restore_version. file_update меняет имя/папку своего файла, file_delete удаляет свой после подтверждения.
Картинки рисуйте сами, своим средством: проще всего SVG-файл, записанный прямо в папку «Готовые картинки» из сообщения, — Шар сам покажет его в чате, без рендера и base64. image_attach (base64) — только если папки нет; image_generate (Gemini) — запасной путь при подключённом ключе.
Одобренный approval_id действует 15 минут для повторных вызовов того же инструмента; request_permission(tools=[...], summary=конкретный план) позволяет одним согласием открыть несколько перечисленных инструментов.`;

function currentRules(job) {
  // Codex и Gemini при --resume не получают новый системный блок: повторяем лишь изменяемые правила и памятку.
  const system = String(job.system || "");
  const now = system.match(/^Сейчас .+$/m)?.[0] || "";
  const mode = system.match(/^- Режим разрешений человека: .+$/m)?.[0] || "";
  return [now, mode, OFFICE_GUIDE].filter(Boolean).join("\n");
}

/** Состояние ответа, общее для всех провайдеров: цепочка шагов, текст, ход работы, лимит. */
/** Семейство модели для лимитов: у подписки Claude недельные окна свои у Opus и Sonnet, поэтому использование считается по модели. */
function modelFamily(model) {
  const m = String(model || "").toLowerCase();
  return /opus/.test(m) ? "opus" : /sonnet/.test(m) ? "sonnet" : /haiku/.test(m) ? "haiku" : "";
}

function newState() {
  // limits — все окна лимита подписки, что прислал провайдер за ход (пятичасовое, недельное): Шар показывает их в шапке чата.
  return { steps: [], text: "", partial: "", work: {}, rateLimit: null, limits: {}, sessionId: "", failure: "", authExpired: false, contextTokens: 0, model: "" };
}

function limitFromText(text) {
  const line = String(text || "").split(/\r?\n/).find((l) => /(usage|session|rate) limit|hit your .*limit|limit reached|quota|resource.exhausted|429/i.test(l));
  return line ? line.trim().slice(0, 300) : "";
}

/** Ошибка провайдера часто приходит JSON-ом ({"error": {"message": …}}) — человеку нужен только текст. */
function humanError(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("{")) return raw;
  try {
    const data = JSON.parse(raw);
    return String(data.error?.message || data.message || data.error || raw);
  } catch {
    return raw;
  }
}

function authProblem(text) {
  return /not logged in|please (run )?.*login|invalid api key|authentication|unauthori[sz]ed|401|oauth token has expired|re-?authenticate/i.test(String(text || ""));
}

// ── картинки во вложениях: модель их видит, а не только получает ссылку ────────────────────────────
// Нода скачивает картинки в рабочую папку человека и передаёт их так, как умеет каждый CLI: Claude — в самом сообщении
// (--input-format stream-json), Codex — флагом -i, Gemini — ссылкой @файл. Инструмент чтения файлов Claude не даём:
// он видел бы весь диск ноды. После хода файлы удаляются.

const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_MAX = 6;
const IMAGE_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

async function fetchImages(job, dirs) {
  const wanted = (job.attachments || []).filter((a) => /^image\//.test(a.type || "") || /\.(png|jpe?g|webp|gif)$/i.test(a.name || "")).slice(0, IMAGE_MAX);
  if (!wanted.length) return [];
  const folder = path.join(dirs.work, ".shar-images");
  fs.mkdirSync(folder, { recursive: true });
  const out = [];
  for (const [i, a] of wanted.entries()) {
    try {
      const res = await fetch(absolute(a.url), { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) continue;
      const data = Buffer.from(await res.arrayBuffer());
      const mime = (res.headers.get("content-type") || a.type || "").split(";")[0];
      if (data.length > IMAGE_MAX_BYTES || !IMAGE_EXT[mime]) continue;
      const file = path.join(folder, `${job.id}-${i}${IMAGE_EXT[mime]}`);
      fs.writeFileSync(file, data);
      out.push({ path: file, rel: path.relative(dirs.work, file).split(path.sep).join("/"), name: a.name, mime, data });
    } catch (error) {
      log(`задача ${job.id}: картинку «${a.name}» не скачал — ${error.message}`);
    }
  }
  return out;
}

function dropImages(images) {
  for (const img of images || []) { try { fs.unlinkSync(img.path); } catch { /* уже нет */ } }
}

// ── готовые картинки: положил файл в папку — нода сама отправит его в чат ───────────────────────────
// Модели без встроенного генератора рисуют кодом (SVG, Python). Через image_attach это base64 в вызове инструмента:
// десятки тысяч символов, которые модель печатает сама, — минуты ожидания. Файл в папке нода читает с диска за миг.
const OUTBOX_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);

function prepareOutbox(dirs, job) {
  // Kimi привязан к своему рабочему каталогу — папка рядом, внутри него; остальным подходит общий каталог человека.
  const base = job.provider === "kimi" ? path.join(dirs.work, ".shar-kimi", String(job.threadId).replace(/[^A-Za-z0-9_-]/g, "_")) : dirs.work;
  const dir = path.join(base, ".shar-outbox", String(job.id).replace(/[^A-Za-z0-9_-]/g, "_"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function deliverOutbox(job, report) {
  let names = [];
  try { names = fs.readdirSync(job.outbox).sort(); } catch { return 0; }
  let sent = 0;
  for (const name of names.slice(0, IMAGE_MAX)) {
    const file = path.join(job.outbox, name);
    const ext = path.extname(name).toLowerCase();
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || !OUTBOX_EXT.has(ext) || !stat.size || stat.size > 32 * 1024 * 1024) continue;
      await report.send({ type: "attachment", eventId: `${job.id}:outbox:${name}`, name: path.basename(name, ext), data: fs.readFileSync(file).toString("base64") });
      sent += 1;
    } catch (error) { log(`задача ${job.id}: картинка ${name} из outbox не доставлена: ${error.message}`); }
  }
  if (sent) report.send({ type: "progress", phase: "картинка готова" });
  return sent;
}

function dropOutbox(job) {
  try { if (job.outbox) fs.rmSync(job.outbox, { recursive: true, force: true }); } catch { /* уберётся при следующей уборке */ }
}

async function runJob(job) {
  const dirs = userDirs(job.userId);
  const report = reporter(job, () => entry.stop());
  const entry = { child: null, stopped: false, stop() { this.stopped = true; try { this.child?.kill(); } catch { /* уже нет */ } } };
  running.set(job.id, entry);
  const startedAt = Date.now();
  try {
    if (/^\/compact\b/.test(job.prompt || "")) { await warmDrop(job); return await compactCommand(job, dirs, report); }
    const key = `${job.provider}:${job.threadId}`;
    let session = readSessions(dirs)[key] || (job.resume ? { id: job.resume, context: 0 } : null);
    if (session && job.provider === "claude" && session.context > COMPACT_AT) {
      report.send({ type: "progress", phase: "сжимает контекст" });
      await warmDrop(job); // сессию сжимает отдельный запуск: живой процесс её держать не должен
      const compacted = await compactClaude(dirs, session.id, "");
      session = compacted ? { id: compacted, context: 20_000 } : null;
    }
    if (session && session.context > ROTATE_AT) { session = null; await warmDrop(job); } // слишком тяжёлая — начинаем сессию заново
    job.images = await fetchImages(job, dirs);
    job.outbox = prepareOutbox(dirs, job);
    let state;
    try {
      state = await runProvider(job, dirs, session?.id || "", report, entry);
    } catch (error) {
      if (!session || entry.stopped || !/session|conversation|thread|not found|No such/i.test(String(error.message))) throw error;
      log(`задача ${job.id}: сессия ${session.id} потеряна — начинаю заново`);
      state = await runProvider(job, dirs, "", report, entry);
    }
    if (entry.stopped) return;
    await deliverOutbox(job, report);
    if (state.sessionId) {
      saveSession(dirs, key, { id: state.sessionId, context: state.contextTokens || state.work.input_tokens || 0,
        ...(state.sessionUsage ? { input: state.sessionUsage.input, output: state.sessionUsage.output } : {}) });
      await report.send({ type: "session", id: state.sessionId });
    }
    state.work.duration_ms = state.work.duration_ms || Date.now() - startedAt;
    if (state.failure) {
      await report.send({ type: "failed", error: state.failure, body: state.failure, steps: state.steps, work: state.work,
                          rateLimit: state.rateLimit, authExpired: state.authExpired, model: state.model, limits: Object.values(state.limits) });
    } else if (!state.text) {
      // Пустой ответ — не «готово»: человек должен увидеть честную ошибку, а не «(агент ничего не ответил)».
      state.failure = "Агент не вернул ответ — попробуйте ещё раз или выберите другого агента.";
      await report.send({ type: "failed", error: state.failure, body: state.failure, steps: state.steps, work: state.work,
                          rateLimit: state.rateLimit, authExpired: state.authExpired, model: state.model, limits: Object.values(state.limits) });
    } else {
      // Последняя реплика цепочки и есть ответ — второй раз под ответом её не показываем.
      const steps = state.steps.length && state.steps[state.steps.length - 1].kind === "text" && state.text.startsWith(state.steps[state.steps.length - 1].text.replace(/…$/, ""))
        ? state.steps.slice(0, -1) : state.steps;
      await report.send({ type: "done", body: state.text, steps, work: state.work, rateLimit: state.rateLimit, model: state.model,
                          limits: Object.values(state.limits), ...(state.plan ? { plan: true } : {}) });
    }
  } catch (error) {
    if (!entry.stopped) await report.send({ type: "failed", error: String(error.message || error).slice(0, 600) });
  } finally {
    dropImages(job.images);
    dropOutbox(job);
    running.delete(job.id);
    await report.flush();
  }
}

function runProvider(job, dirs, resumeId, report, entry) {
  // Шар присылает mcp.lazy только ноде, которая сказала, что умеет тёплые процессы (caps: warm).
  if (job.provider === "claude") return WARM && job.mcp?.lazy ? runClaudeWarm(job, dirs, resumeId, report, entry) : runClaude(job, dirs, resumeId, report, entry);
  if (job.provider === "codex") return runCodex(job, dirs, resumeId, report, entry);
  if (job.provider === "gemini") return runGemini(job, dirs, resumeId, report, entry);
  if (job.provider === "kimi") return runKimi(job, dirs, resumeId, report, entry);
  if (job.provider === "deepseek") return runDeepSeek(job, dirs, resumeId, report, entry);
  throw new Error(`Неизвестный агент ${job.provider}`);
}

/** Общий разбор потока JSONL: строки → handle(event); код выхода и хвост вывода — в причину провала. */
function streamCli(command, args, opts, entry, handle, state) {
  return new Promise((resolve, reject) => {
    const child = run(command, args, opts);
    entry.child = child;
    let buffer = "";
    let tail = "";
    const timer = setTimeout(() => { state.failure = `Агент работал дольше ${RUN_TIMEOUT_LABEL} — остановлен`; child.kill(); }, RUN_TIMEOUT_MS);
    const feed = (line) => {
      const text = line.trim();
      if (!text.startsWith("{")) { if (text) tail = `${tail}\n${text}`.slice(-3000); return; }
      try { handle(JSON.parse(text)); } catch (error) { tail = `${tail}\n${text.slice(0, 300)}`.slice(-3000); }
    };
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      lines.forEach(feed);
    });
    child.stderr.on("data", (chunk) => { tail = `${tail}${chunk}`.slice(-3000); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buffer) feed(buffer);
      if (entry.stopped) return resolve(state);
      const limit = limitFromText(tail) || limitFromText(state.failure);
      if (limit && !state.rateLimit) state.rateLimit = { provider: opts.provider, detail: limit, used_percent: 100 };
      if ((code !== 0 && !state.text) || state.failure) {
        const reason = humanError(state.failure) || stripAnsi(tail).trim().split("\n").slice(-4).join(" ") || `выход с кодом ${code}`;
        if (/session|conversation|thread/i.test(reason) && /not found|no such|does not exist|invalid|different directory/i.test(reason) && args.some((a) => /resume|session/.test(a))) {
          return reject(new Error(`session not found: ${reason}`));
        }
        state.authExpired = authProblem(reason);
        state.failure = limit ? `Исчерпан лимит подписки: ${limit}` : state.authExpired ? "Вход в подписку истёк — войдите заново в Настройки → Ядро" : clip(reason, 500);
      }
      resolve(state);
    });
  });
}

function addStep(state, step, report) {
  // Повторные одинаковые вызовы инструмента не останавливают ответ: агент может перечитывать один и тот же
  // материал, пока ищет решение. В ленте держим последние 400 шагов, чтобы длинная работа не пропадала из-за предела.
  if (state.steps.length >= 400) state.steps.shift();
  state.steps.push(step);
  report.send({ type: "progress", steps: state.steps });
  return step;
}

function toolLabel(name) {
  // mcp__shar__read_item → read_item: человеку не нужен служебный префикс сервера.
  return String(name || "?").replace(/^mcp__shar__/, "").replace(/^shar__/, "");
}

const HINTS = {
  list_items: "Поиск в «Офисе»", read_item: "Читает материал", edit_document: "Правит документ", update_document: "Дописывает документ",
  edit_note: "Правит заметку", update_note: "Пишет заметку", update_table: "Правит таблицу", create_document: "Создаёт документ",
  create_note: "Создаёт заметку", create_table: "Создаёт таблицу", calendar_list: "Смотрит календарь", calendar_create: "Создаёт событие",
  calendar_update: "Меняет событие", calendar_delete: "Удаляет событие", tasks_list: "Смотрит задачи", task_read: "Читает задачу",
  task_create: "Ставит задачу", task_update: "Меняет задачу", task_edit: "Правит текст задачи", task_delete: "Удаляет задачу", files_list: "Смотрит «Файлы»",
  item_access: "Меняет доступ к материалу", office_folder_access: "Меняет доступ к папке", task_folder_access: "Меняет доступ к задачам",
  file_access: "Меняет доступ к файлу", file_folder_access: "Меняет доступ к папке файлов",
  file_read: "Читает файл", file_write: "Кладёт файл", file_edit: "Правит файл", file_versions: "Смотрит версии файла", file_restore_version: "Возвращает версию файла", image_attach: "Отдаёт картинку", file_update: "Меняет файл", file_delete: "Удаляет файл", people_search: "Ищет сотрудника", memory_search: "Вспоминает",
  memory_add: "Запоминает", profile_note: "Учится у вас", skill_read: "Читает навык", skill_write: "Записывает навык",
  ask_user: "Спрашивает вас", WebSearch: "Ищет в интернете", WebFetch: "Читает страницу", web_search: "Ищет в интернете",
  google_web_search: "Ищет в интернете", web_fetch: "Читает страницу", shell: "Выполняет команду", file_change: "Правит файлы",
};

function hintOf(name, input) {
  const base = HINTS[name] || "";
  const obj = typeof input === "object" && input ? input : {};
  const what = obj.title || obj.query || obj.name || obj.url || obj.id || "";
  return [base, what ? clip(String(what), 48) : ""].filter(Boolean).join(" · ");
}

// ── Claude Code ──────────────────────────────────────────────────────────────

function claudeRateLimit(info) {
  const resetsAt = Number(info.resetsAt) || 0;
  return {
    provider: "Claude",
    used_percent: Math.round((Number(info.utilization) || 0) * 100),
    wait_seconds: resetsAt ? Math.max(0, resetsAt - Math.floor(Date.now() / 1000)) : 0,
    resets_at: resetsAt, // момент сброса (unix, с) — интерфейс показывает его, а не «сейчас + сколько было ждать»
    detail: `${info.rateLimitType === "seven_day" ? "недельное окно" : "пятичасовое окно"}${info.isUsingOverage ? ", идёт перерасход" : ""}`,
    status: String(info.status || ""),
  };
}

// ── личные MCP человека ─────────────────────────────────────────────────────
// Шар присылает их в задаче (job.extraMcp): http — адрес и заголовки, npm — пакет для npx, аргументы и переменные.
// Секреты живут только в файлах настроек запуска (права 600) и в окружении процесса — и удаляются после хода.

const extraMcp = (job) => (Array.isArray(job.extraMcp) ? job.extraMcp : []).filter((m) => /^[a-z][a-z0-9_-]{1,30}$/.test(m?.name || ""));

function claudeExtra(job) {
  return Object.fromEntries(extraMcp(job).map((m) => [m.name, m.type === "http"
    ? { type: "http", url: m.url, headers: m.headers || {} }
    : { type: "stdio", command: "npx", args: ["-y", m.package, ...(m.args || [])], env: m.env || {} }]));
}

function geminiExtra(job) {
  return Object.fromEntries(extraMcp(job).map((m) => [m.name, m.type === "http"
    ? { httpUrl: m.url, headers: m.headers || {}, timeout: 120_000, trust: true }
    : { command: "npx", args: ["-y", m.package, ...(m.args || [])], env: m.env || {}, timeout: 120_000, trust: true }]));
}

/** Codex: настройки флагами -c. Авторизация http — через переменную окружения (bearer_token_env_var): так секрет не
 *  попадает в командную строку. Массивы TOML (аргументы npm) на Windows через cmd.exe не передать — только на Linux. */
function codexExtra(job) {
  const flags = [];
  const env = {};
  for (const m of extraMcp(job)) {
    if (m.type === "http") {
      flags.push("-c", `mcp_servers.${m.name}.url=${m.url}`, "-c", `mcp_servers.${m.name}.default_tools_approval_mode=approve`);
      const auth = Object.entries(m.headers || {}).find(([k]) => k.toLowerCase() === "authorization")?.[1] || "";
      const bearer = String(auth).replace(/^Bearer\s+/i, "");
      if (bearer) {
        const varName = `SHAR_MCP_${m.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
        env[varName] = bearer;
        flags.push("-c", `mcp_servers.${m.name}.bearer_token_env_var=${varName}`);
      }
    } else if (process.platform !== "win32") {
      flags.push("-c", `mcp_servers.${m.name}.default_tools_approval_mode=approve`, "-c", `mcp_servers.${m.name}.command=npx`, "-c", `mcp_servers.${m.name}.args=${JSON.stringify(["-y", m.package, ...(m.args || [])])}`);
      for (const [k, v] of Object.entries(m.env || {})) flags.push("-c", `mcp_servers.${m.name}.env.${k}=${JSON.stringify(String(v))}`);
    }
  }
  return { flags, env };
}

function claudeFiles(job, dirs) {
  const mcp = secretFile(dirs, `mcp-${job.id}.json`, JSON.stringify({
    mcpServers: {
      shar: { type: "http", url: absolute(job.mcp.url), headers: { Authorization: `Bearer ${job.mcp.token}` } },
      ...(browser ? { browser: { type: "stdio", command: browser, args: ["mcp"] } } : {}),
      ...claudeExtra(job),
    },
  }));
  const system = secretFile(dirs, `system-${job.id}.md`, `${job.system || ""}\n\n${OFFICE_GUIDE}`);
  return { mcp, system };
}

/** Разбор событий Claude Code (stream-json) одного ответа: шаги, текст, ход работы, лимиты. Общий для обычного и тёплого запуска. */
function claudeHandler(job, state, report, entry) {
  const pending = new Map();
  return (event) => {
    if (event.session_id) state.sessionId = String(event.session_id);
    if (event.type === "system" && event.subtype === "init") {
      state.model = event.model || state.model;
      report.send({ type: "progress", phase: "думает", model: state.model });
      return;
    }
    if (event.type === "rate_limit_event" && event.rate_limit_info) {
      const info = event.rate_limit_info;
      state.limits[info.rateLimitType || "five_hour"] = {
        type: String(info.rateLimitType || "five_hour"), used: Math.round((Number(info.utilization) || 0) * 100),
        resetsAt: Number(info.resetsAt) || 0, status: String(info.status || ""), overage: Boolean(info.isUsingOverage),
        family: modelFamily(state.model || job.model),
      };
      // Плашку показываем, когда окно почти выбрано или уже отказ — на половине окна это был бы шум.
      if (/reject|block|exceed/i.test(String(info.status || "")) || (Number(info.utilization) || 0) >= 0.8) {
        state.rateLimit = claudeRateLimit(info);
        report.send({ type: "progress", rateLimit: state.rateLimit });
      }
      return;
    }
    if (event.type === "stream_event") {
      // Текст ответа печатается на глазах: дельты текущего блока — в тело сообщения.
      const ev = event.event || {};
      if (ev.type === "content_block_start") state.partial = "";
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
        state.partial += ev.delta.text || "";
        report.send({ type: "progress", body: state.partial, phase: "пишет" });
      }
      if (ev.type === "content_block_delta" && ev.delta?.type === "thinking_delta") report.send({ type: "progress", phase: "думает" });
      return;
    }
    if (event.type === "assistant" && event.message) {
      const usage = event.message.usage;
      if (usage) state.contextTokens = (Number(usage.input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
      for (const block of event.message.content || []) {
        if (block.type === "text" && String(block.text || "").trim()) {
          state.text = String(block.text).trim();
          addStep(state, { kind: "text", text: clip(state.text, MAX_STEP_TEXT) }, report);
        }
        if (block.type === "tool_use") {
          const name = toolLabel(block.name);
          const step = addStep(state, { kind: "tool", name, hint: hintOf(name, block.input), input: clip(stringify(block.input), MAX_STEP_INPUT), at: Date.now() }, report, entry);
          if (step && block.id) pending.set(block.id, step);
          report.send({ type: "progress", phase: HINTS[name]?.toLowerCase() || "работает", body: "" });
        }
      }
      return;
    }
    if (event.type === "user" && event.message) {
      for (const block of event.message.content || []) {
        if (block.type !== "tool_result") continue;
        const step = pending.get(block.tool_use_id);
        if (!step) continue;
        pending.delete(block.tool_use_id);
        const content = Array.isArray(block.content) ? block.content.map((p) => p.text || "").join("\n") : block.content;
        step.output = clip(content, MAX_STEP_OUTPUT);
        step.is_error = Boolean(block.is_error);
        step.ms = Date.now() - step.at;
        delete step.at;
        report.send({ type: "progress", steps: state.steps, phase: "думает" });
      }
      return;
    }
    if (event.type === "result") {
      state.text = String(event.result || state.text || "").trim();
      const u = event.usage || {};
      // total_cost_usd CLI считает по ценам API, а работает подписка — человеку эти доллары не показываем.
      state.work = {
        input_tokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0),
        cached_input_tokens: Number(u.cache_read_input_tokens) || 0,
        output_tokens: Number(u.output_tokens) || 0,
        context_tokens: state.contextTokens,
        context_window: Math.max(0, ...Object.values(event.modelUsage || {}).map((m) => Number(m?.contextWindow) || 0)),
        duration_ms: Number(event.duration_ms) || 0,
        turns: Number(event.num_turns) || 0,
      };
      if (event.is_error) state.failure = state.text || String(event.subtype || "Claude вернул ошибку");
    }
  };
}

function runClaude(job, dirs, resumeId, report, entry) {
  const files = claudeFiles(job, dirs);
  // Экономия контекста (замеры MBOX, claude 2.1.291): из встроенного — только веб и ToolSearch (описания полусотни
  // инструментов Шара грузятся по требованию, а не в каждый ход), без каталога slash-команд и навыков CLI (−10 тыс.:
  // наши навыки живут в Шаре), только MCP из --mcp-config.
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--input-format", job.images?.length ? "stream-json" : "text", "--permission-mode", "bypassPermissions", "--setting-sources", "project",
    "--tools", "WebSearch,WebFetch,ToolSearch", "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", files.mcp,
    "--append-system-prompt-file", files.system];
  if (job.model) args.push("--model", job.model);
  if (["low", "medium", "high"].includes(job.effort)) args.push("--effort", job.effort);
  if (resumeId) args.push("--resume", resumeId);
  const state = newState();
  state.model = job.model || "";
  report.send({ type: "progress", phase: "запускается" });
  const handle = claudeHandler(job, state, report, entry);
  // С картинками — сообщение в формате stream-json: текст и картинки одним сообщением человека.
  const text = promptText(job, Boolean(resumeId));
  const stdin = job.images?.length
    ? `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text },
      ...job.images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data.toString("base64") } }))] } })}
`
    : text;
  return streamCli(CLI.claude, args, { cwd: dirs.work, env: userEnv(dirs), stdin, provider: "Claude" }, entry, handle, state)
    .finally(() => { for (const f of Object.values(files)) fs.rmSync(f, { force: true }); });
}

// ── Тёплый Claude: один долгоживущий процесс на чат ───────────────────────────
// Холодный `claude -p` на каждое сообщение — 2–3 с до первого слова на пустом запросе, 5–6 с с инструментами Шара (запуск
// программы, подключение MCP, чтение системного промпта). Замер: первое слово у тёплого процесса — 0,8 с против 2,1–2,9 с.
// Поэтому на чат держим один процесс в режиме stream-json: следующие сообщения идут в него же. Закрывается после
// WARM_IDLE_MS тишины, при смене настроек (модель, нагрузка, личные MCP, правила), по /compact и при остановке; следующее сообщение
// поднимет новый процесс с --resume — разговор не теряется. Ключ MCP живёт, пока жив процесс, и продлевается на каждое сообщение
// (Шар: /api/core/node/jobs/<id>/mcp-key), а закрывается вместе с ним.

const WARM = process.env.SHAR_WARM !== "0";
const WARM_IDLE_MS = Number(process.env.SHAR_WARM_IDLE_MS) || 8 * 60_000;
// Тёплый процесс живёт долго: за чат можно вернуться через несколько часов работы и продолжить в нём же.
const WARM_MAX_MS = Math.max(RUN_TIMEOUT_MS, (Number(process.env.SHAR_WARM_MAX_MIN) || 720) * 60_000);
const warmSlots = new Map(); // «пользователь:чат» → процесс
const warmQueues = new Map(); // «пользователь:чат» → очередь ответов: в один процесс сообщения идут по одному

const warmKeyOf = (job) => `${job.userId}:${job.threadId}`;

/** Что должно совпасть, чтобы продолжить в том же процессе: правила и настройки, зашитые в запуск. Время и режим разрешений — нет. */
function warmSig(job) {
  return JSON.stringify([job.systemKey || job.system || "", job.model || "", job.effort || "", extraMcp(job), Boolean(browser)]);
}

function mcpKey(job, keyId) {
  return shar(`/api/core/node/jobs/${job.id}/mcp-key`, keyId ? { keyId } : {});
}

/** Закрыть тёплый процесс чата и дождаться, пока он закончится (после /compact и сброса сессии — нужна чистая сессия). */
async function warmDrop(job) {
  const slot = warmSlots.get(warmKeyOf(job));
  if (!slot) return;
  slot.closing ||= "dropped";
  try { slot.child.kill(); } catch { /* уже закрыт */ }
  await Promise.race([slot.closed, sleep(3000)]);
}

function spawnClaudeSlot(job, dirs, resumeId, minted, key, sig) {
  const files = claudeFiles({ ...job, mcp: { ...job.mcp, token: minted.token } }, dirs);
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--input-format", "stream-json", "--permission-mode", "bypassPermissions", "--setting-sources", "project",
    "--tools", "WebSearch,WebFetch,ToolSearch", "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", files.mcp,
    "--append-system-prompt-file", files.system];
  if (job.model) args.push("--model", job.model);
  if (["low", "medium", "high"].includes(job.effort)) args.push("--effort", job.effort);
  if (resumeId) args.push("--resume", resumeId);
  const child = run(CLI.claude, args, { cwd: dirs.work, env: userEnv(dirs) });
  const slot = { key, sig, child, keyId: minted.keyId, born: Date.now(), turns: 0, turn: null, tail: "", buffer: "", closing: "", idle: null, closed: null };
  slot.closed = new Promise((resolve) => {
    const cleanup = (code) => {
      clearTimeout(slot.idle);
      if (warmSlots.get(key) === slot) warmSlots.delete(key);
      for (const f of Object.values(files)) fs.rmSync(f, { force: true });
      // Процесса нет — ключ больше не нужен: отзываем сразу, не дожидаясь срока.
      shar(`/api/core/node/keys/${slot.keyId}/revoke`, {}).catch(() => undefined);
      slot.turn?.close(code);
      resolve();
    };
    child.on("error", (error) => { slot.tail = `${slot.tail}\n${error.message}`.slice(-3000); cleanup(-1); });
    child.on("close", cleanup);
  });
  const feed = (line) => {
    const text = line.trim();
    if (!text.startsWith("{")) { if (text) slot.tail = `${slot.tail}\n${text}`.slice(-3000); return; }
    let event;
    try { event = JSON.parse(text); } catch { slot.tail = `${slot.tail}\n${text.slice(0, 300)}`.slice(-3000); return; }
    slot.turn?.event(event);
  };
  child.stdout.on("data", (chunk) => {
    slot.buffer += chunk;
    const lines = slot.buffer.split(/\r?\n/);
    slot.buffer = lines.pop() ?? "";
    lines.forEach(feed);
  });
  child.stderr.on("data", (chunk) => { slot.tail = `${slot.tail}${chunk}`.slice(-3000); });
  warmSlots.set(key, slot);
  return slot;
}

/** Процесс чата для этого сообщения: живой с теми же настройками (ключ продлеваем) или новый. */
async function claudeSlot(job, dirs, resumeId) {
  const key = warmKeyOf(job);
  const sig = warmSig(job);
  let slot = warmSlots.get(key);
  if (slot && !slot.closing && slot.sig === sig && Date.now() - slot.born < WARM_MAX_MS) {
    try { await mcpKey(job, slot.keyId); return slot; } catch (error) {
      if (error.status !== 410 && error.status !== 404) throw error; // иначе — ключ истёк: поднимаем процесс заново
    }
  }
  if (slot) { slot.closing ||= "stale"; try { slot.child.kill(); } catch { /* уже закрыт */ } await Promise.race([slot.closed, sleep(3000)]); }
  const minted = await mcpKey(job, 0);
  return spawnClaudeSlot(job, dirs, resumeId, minted, key, sig);
}

/** Одно сообщение в тёплый процесс: события идут в обработчик, конец ответа — событие result. */
function claudeTurn(slot, job, state, entry, handle, payload) {
  return new Promise((resolve, reject) => {
    clearTimeout(slot.idle);
    let done = false;
    const timer = setTimeout(() => { state.failure = `Агент работал дольше ${RUN_TIMEOUT_LABEL} — остановлен`; try { slot.child.kill(); } catch { /* уже закрыт */ } }, RUN_TIMEOUT_MS);
    // Ключ MCP у тёплого процесса продлеваем и во время долгого ответа, а не только в начале сообщения: иначе через
    // час работы инструменты начали бы отвечать «ключ истёк». Тот же ключ, тот же job; ошибки продления не рвут ответ.
    const renew = setInterval(() => { if (!slot.closing) mcpKey(job, slot.keyId).catch(() => undefined); }, 10 * 60_000);
    renew.unref?.();
    const finish = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(renew);
      slot.turn = null;
      slot.turns += 1;
      if (!slot.closing && slot.child.exitCode === null) {
        clearTimeout(slot.idle);
        slot.idle = setTimeout(() => { slot.closing ||= "idle"; try { slot.child.kill(); } catch { /* уже закрыт */ } }, WARM_IDLE_MS);
      }
      settle(value);
    };
    slot.turn = {
      event(ev) {
        try { handle(ev); } catch (error) { slot.tail = `${slot.tail}\n${String(error.message || error)}`.slice(-3000); }
        if (ev.type === "result") finish(resolve, state);
      },
      // Процесс закрылся посреди ответа: те же правила, что у обычного запуска (лимит, вход, потерянная сессия).
      close(code) {
        if (entry.stopped) return finish(resolve, state);
        const limit = limitFromText(slot.tail) || limitFromText(state.failure);
        if (limit && !state.rateLimit) state.rateLimit = { provider: "Claude", detail: limit, used_percent: 100 };
        if (code !== 0 || !state.text || state.failure) {
          const reason = humanError(state.failure) || stripAnsi(slot.tail).trim().split("\n").slice(-4).join(" ") || `выход с кодом ${code}`;
          if (/session|conversation|thread/i.test(reason) && /not found|no such|does not exist|invalid|different directory/i.test(reason)) {
            return finish(reject, new Error(`session not found: ${reason}`));
          }
          state.authExpired = authProblem(reason);
          state.failure = limit ? `Исчерпан лимит подписки: ${limit}` : state.authExpired ? "Вход в подписку истёк — войдите заново в Настройки → Ядро" : clip(reason, 500);
        }
        finish(resolve, state);
      },
    };
    try { slot.child.stdin.write(`${payload}\n`); } catch (error) { slot.turn.close(-1); }
  });
}

async function runClaudeWarm(job, dirs, resumeId, report, entry) {
  const key = warmKeyOf(job);
  const work = async () => {
    const state = newState();
    state.model = job.model || "";
    report.send({ type: "progress", phase: "запускается" });
    const slot = await claudeSlot(job, dirs, resumeId);
    entry.child = slot.child;
    // Продолжаем в живом процессе — история уже в нём; новый процесс без --resume получает хвост чата.
    const resumed = Boolean(resumeId) || slot.turns > 0;
    // Время и режим разрешений в системном промпте — на момент запуска процесса; свежие — в самом сообщении.
    const fresh = slot.turns > 0 && job.volatile ? `[Сейчас: ${job.volatile}]\n\n` : "";
    const text = `${fresh}${promptText(job, resumed)}`;
    const content = [{ type: "text", text }, ...(job.images || []).map((img) => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data.toString("base64") } }))];
    const payload = JSON.stringify({ type: "user", message: { role: "user", content } });
    return claudeTurn(slot, job, state, entry, claudeHandler(job, state, report, entry), payload);
  };
  // Сообщения одного чата идут по очереди: в один процесс одновременно не пишут.
  const next = (warmQueues.get(key) || Promise.resolve()).catch(() => undefined).then(work);
  warmQueues.set(key, next);
  try { return await next; } finally { if (warmQueues.get(key) === next) warmQueues.delete(key); }
}

process.on("exit", () => { for (const slot of warmSlots.values()) { try { slot.child.kill(); } catch { /* уже закрыт */ } } });

/** /compact отдельным коротким запуском. Возвращает id сессии после сжатия или "" (тогда — новая сессия). */
async function compactClaude(dirs, sessionId, focus) {
  const command = focus ? `/compact ${focus}` : "/compact";
  const res = await exec(CLI.claude, ["-p", "--resume", sessionId, "--output-format", "json", "--setting-sources", "project", "--tools", ""],
    { cwd: dirs.work, env: userEnv(dirs), stdin: command }, 5 * 60_000);
  try {
    const data = JSON.parse(stripAnsi(res.out).trim().split("\n").pop() || "{}");
    return data.is_error ? "" : String(data.session_id || sessionId);
  } catch {
    return "";
  }
}

/** Ручное «/compact [что сохранить]» из чата. Claude сжимает сессию; Codex и Gemini — начинают новую с кратким итогом. */
async function compactCommand(job, dirs, report) {
  const key = `${job.provider}:${job.threadId}`;
  const session = readSessions(dirs)[key] || (job.resume ? { id: job.resume, context: 0 } : null);
  if (job.provider === "deepseek") {
    // У DeepSeek «сессия» — наш файл разговора (sessions.json его не знает): сжимать в нём нечего, начинаем заново.
    dropDeepseekHistory(dirs, job.threadId);
    report.send({ type: "session", id: "" });
    return report.send({ type: "done", body: "Начал разговор заново: следующий ответ получит последние сообщения чата, а не всю прежнюю переписку." });
  }
  if (!session) return report.send({ type: "done", body: "В этом чате ещё нечего сжимать: разговор с агентом не начинался." });
  const focus = String(job.prompt).replace(/^\/compact\s*/, "").replace(/[^\p{L}\p{N} .,:;()_\/-]+/gu, " ").trim().slice(0, 300);
  report.send({ type: "progress", phase: "сжимает контекст" });
  if (job.provider === "claude") {
    const id = await compactClaude(dirs, session.id, focus);
    if (!id) return report.send({ type: "failed", error: "Сжать не удалось — сессия осталась как была. Если контекст слишком тяжёлый, начните новый чат." });
    saveSession(dirs, key, { id, context: 20_000 });
    await report.send({ type: "session", id });
    return report.send({ type: "done", body: `Контекст сжат${session.context ? `: было около ${Math.round(session.context / 1000)} тыс. токенов` : ""}. Нить разговора сохранена${focus ? `, с упором на: ${focus}` : ""}.`,
                         work: { context_tokens: 20_000 } });
  }
  saveSession(dirs, key, null);
  await report.send({ type: "session", id: "" });
  return report.send({ type: "done", body: "Начал разговор заново: следующий ответ получит последние сообщения чата, а не всю прежнюю сессию." });
}

// ── Codex (подписка ChatGPT) ─────────────────────────────────────────────────

/** Текст рассуждения из любой версии Codex CLI: строка, массив частей или вложенный объект (как в MBOX). */
function reasoningText(item) {
  const parts = [];
  const take = (value) => {
    if (!value) return;
    if (typeof value === "string") { parts.push(value); return; }
    if (Array.isArray(value)) { value.forEach(take); return; }
    if (typeof value === "object") take(value.text ?? value.summary_text ?? value.content ?? value.summary);
  };
  take(item.text);
  if (!parts.length) take(item.summary);
  if (!parts.length) take(item.content);
  if (!parts.length) take(item.reasoning);
  return parts.join("\n\n").replace(/\*\*/g, "").trim();
}

/** Необязательные события текста: exec --json обычно отдаёт ответ целиком, но адаптер не теряет дельты. */
/** exec --json отдаёт суммарный расход. Размер окна и объём последнего контекста Codex пишет в журнал сессии. */
async function codexSessionContext(codexHome, sessionId, startedAt) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sessionId)) return null;
  const day = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("/");
  // В UUIDv7 зашито время создания. При возобновлении файл остаётся в папке того дня.
  const createdAt = sessionId[14] === "7" ? Number.parseInt(sessionId.slice(0, 13).replace("-", ""), 16) : startedAt;
  const days = new Set([createdAt, startedAt].flatMap((t) => (
    [-86_400_000, 0, 86_400_000].map((delta) => day(new Date(t + delta)))
  )));
  for (const date of days) {
    const dir = path.join(codexHome, "sessions", date);
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const filename = entries.find((file) => file.isFile() && file.name.startsWith("rollout-") && file.name.endsWith(`-${sessionId}.jsonl`));
      if (!filename) continue;
      const file = await fs.promises.open(path.join(dir, filename.name), "r");
      try {
        const { size } = await file.stat();
        const tail = Buffer.alloc(Math.min(size, 1024 * 1024));
        const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
        const lines = tail.toString("utf8", 0, bytesRead).split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].includes('"token_count"')) continue;
          let record;
          try { record = JSON.parse(lines[i]); } catch { continue; } // первая строка хвоста может быть обрезана
          if (record.type !== "event_msg" || record.payload?.type !== "token_count" || !(Date.parse(record.timestamp) >= startedAt)) continue;
          const info = record.payload.info;
          const limit = info?.model_context_window;
          const tokens = info?.last_token_usage?.total_tokens;
          if (Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(tokens) && tokens >= 0) {
            return { context_tokens: tokens, context_window: limit };
          }
        }
      } finally { await file.close(); }
    } catch { /* Сборка Codex может не сохранять журнал; ответ всё равно доставляем. */ }
  }
  return null;
}

function codexTextEvent(event, state, report) {
  if (event.type === "agent_message.delta") {
    const chunk = typeof event.delta === "string" ? event.delta : String(event.delta?.text || event.text || "");
    if (chunk) {
      state.partial = `${state.partial || ""}${chunk}`;
      state.text = state.partial;
      report.send({ type: "progress", body: state.partial, phase: "пишет" });
    }
    return true;
  }
  if (event.item?.type !== "agent_message" || !["item.updated", "item.completed"].includes(event.type)) return false;
  const next = String(event.item.text || "");
  if (next) {
    state.partial = next;
    state.text = next.trim();
    report.send({ type: "progress", body: next, phase: "пишет" });
  }
  if (event.type === "item.completed") {
    if (state.text) addStep(state, { kind: "text", text: clip(state.text, MAX_STEP_TEXT) }, report);
    state.partial = "";
  }
  return true;
}

async function runCodex(job, dirs, resumeId, report, entry) {
  // Вся настройка — флагами: личный config.toml машины (модель по умолчанию, свои MCP) ноде не указ.
  // Ключ MCP — в переменной окружения запуска, во флагах только адрес.
  // workspace-write, а не read-only: Codex должен уметь положить SVG в .shar-outbox рабочей папки. Запись остаётся
  // внутри каталога задачи, сеть выключена; остальной диск по-прежнему недоступен на запись.
  const config = ["-c", "approval_policy=never", "-c", "sandbox_mode=workspace-write", "-c", "sandbox_workspace_write.network_access=false",
    "-c", "model_reasoning_summary=auto", "-c", "hide_agent_reasoning=false",
    "-c", "features.image_generation=true",
    "-c", `mcp_servers.shar.url=${absolute(job.mcp.url)}`, "-c", "mcp_servers.shar.bearer_token_env_var=SHAR_MCP_TOKEN",
    "-c", "mcp_servers.shar.tool_timeout_sec=120",
    // Codex сам просит подтверждение на инструменты, меняющие данные, а запуск без человека такие вызовы отклоняет
    // («requires approval, but approval policy is never»). Права решает сервер Шара (режим разрешений человека).
    "-c", "mcp_servers.shar.default_tools_approval_mode=approve",
    // Команды Codex (песочница только на чтение) — с базовым окружением: ключ MCP запуска и прочее им не видно.
    "-c", "shell_environment_policy.inherit=core",
    // Массив в TOML — с кавычками; через cmd.exe на Windows их не передать, поэтому браузер у Codex — только на Linux.
    ...(browser && process.platform !== "win32" ? ["-c", `mcp_servers.browser.command=${browser}`, "-c", 'mcp_servers.browser.args=["mcp"]', "-c", "mcp_servers.browser.default_tools_approval_mode=approve"] : []),
    ...codexExtra(job).flags];
  const args = resumeId
    ? ["exec", "resume", "--json", "--skip-git-repo-check", "--ignore-user-config", ...config]
    : ["exec", "--json", "--skip-git-repo-check", "--ignore-user-config", ...config, "-C", dirs.work];
  if (job.model) args.push("-m", job.model);
  if (["low", "medium", "high"].includes(job.effort)) args.push("-c", `model_reasoning_effort=${job.effort}`);
  for (const img of job.images || []) args.push("-i", img.path);
  if (resumeId) args.push(resumeId);
  args.push("-");
  const state = newState();
  state.model = job.model || "";
  const pending = new Map();
  const startedAt = Date.now();
  let deliveredImages = 0;
  // У Codex нет отдельного системного промпта в exec: правила — в начале первого сообщения сессии.
  const prompt = resumeId ? `${currentRules(job)}\n\n${promptText(job, true)}` : `${job.system}\n\n${OFFICE_GUIDE}\n\n---\n\n${promptText(job, false)}`;
  report.send({ type: "progress", phase: "запускается" });
  const toolName = (item) => (item.type === "file_change" ? "file_change"
    : item.tool ? toolLabel(item.tool) : item.type === "web_search" ? "web_search" : item.command ? "shell" : "");
  const handle = (event) => {
    if (!event.type && event.msg?.type) event = event.msg;
    if (event.type === "image_generation_begin") {
      event = { type: "item.started", item: { type: "image_generation", id: event.call_id, status: "in_progress" } };
    } else if (event.type === "image_generation_end") {
      event = { type: "item.completed", item: { type: "image_generation", id: event.call_id, status: event.status,
        image: event.image, saved_path: event.saved_path, failure: event.failure, revised_prompt: event.revised_prompt } };
    }
    // Прежний формат Codex: рассуждение и ответ — отдельными событиями, а не item.* (как в MBOX).
    if (event.type === "agent_reasoning" || event.type === "agent_reasoning_raw_content") {
      event = { type: "item.completed", item: { type: "reasoning", text: event.text } };
    } else if (event.type === "agent_message" && event.message && !event.item) {
      event = { type: "item.completed", item: { type: "agent_message", text: event.message } };
    }
    // Если CLI прислал дельты, показываем их; item.completed остаётся окончательным ответом.
    if (codexTextEvent(event, state, report)) return;
    if (event.type === "thread.started" && event.thread_id) { state.sessionId = String(event.thread_id); return; }
    if (event.type === "turn.started") { report.send({ type: "progress", phase: "думает" }); return; }
    if (event.type === "turn.completed") {
      const u = event.usage || {};
      state.work = {
        input_tokens: Number(u.input_tokens) || 0, cached_input_tokens: Number(u.cached_input_tokens) || 0,
        output_tokens: Number(u.output_tokens) || 0, thinking_tokens: Number(u.reasoning_output_tokens) || 0, turns: 1,
        context_tokens: Number(u.input_tokens) || 0,
      };
      state.contextTokens = state.work.context_tokens;
      return;
    }
    if ((event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") && event.item) {
      const item = event.item;
      if (event.type === "item.updated" && item.type !== "agent_message") return;
      if (item.type === "image_generation" || item.type === "imageGeneration") {
        const key = String(item.id || item.call_id || "image");
        if (event.type === "item.started") {
          const step = addStep(state, { kind: "tool", name: "image_gen", hint: "Создаёт картинку", input: clip(stringify({ prompt: item.revised_prompt || "" }), MAX_STEP_INPUT), at: Date.now() }, report, entry);
          if (step) pending.set(key, step);
          return;
        }
        const step = pending.get(key);
        if (step) {
          step.output = item.status === "failed" ? String(item.failure || "Генерация не удалась") : "Картинка готова";
          step.is_error = item.status === "failed";
          step.ms = step.at ? Date.now() - step.at : 0;
          delete step.at;
          pending.delete(key);
        }
        let data = typeof item.image === "string" ? item.image : item.image?.result || item.result || "";
        if (!data && item.saved_path) {
          // Codex может отдать image.file_id вместо inline-байтов. Тогда читаем saved_path, но только внутри
          // каталога этого человека; realpath не даст подменить его симлинком на чужой файл ноды.
          try {
            const file = fs.realpathSync(String(item.saved_path));
            const root = fs.realpathSync(dirs.base) + path.sep;
            if (file.startsWith(root)) data = fs.readFileSync(file).toString("base64");
          } catch { /* ниже сообщим, что готовую картинку не удалось получить */ }
        }
        if (typeof data === "string" && data && item.status !== "failed") {
          data = data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
          report.send({ type: "attachment", eventId: `${job.id}:${key}`, name: "картинка-gpt.png", data });
          deliveredImages += 1;
          report.send({ type: "progress", steps: state.steps, phase: "картинка готова" });
        } else if (item.status === "failed") {
          report.send({ type: "progress", steps: state.steps, reasoning: `GPT не создал картинку: ${stringify(item.failure || "неизвестная ошибка")}` });
        } else {
          state.failure = "GPT создал картинку, но нода не получила её байты. Повторите запрос или обновите Codex CLI на ноде.";
          report.send({ type: "progress", steps: state.steps, reasoning: state.failure });
        }
        return;
      }
      if (item.type === "reasoning" && event.type === "item.completed") {
        const text = reasoningText(item);
        if (text) addStep(state, { kind: "text", text: clip(text, MAX_STEP_TEXT) }, report);
        report.send({ type: "progress", phase: "думает" });
        return;
      }
      const name = toolName(item);
      if (!name) return;
      const key = String(item.id || item.call_id || "");
      const known = key ? pending.get(key) : null;
      if (event.type === "item.started" || !known) {
        const input = item.arguments ?? item.input ?? item.query ?? item.command ?? item.changes ?? "";
        const target = Array.isArray(item.changes) ? item.changes.map((change) => change.path).filter(Boolean).join(", ") : "";
        const step = known || addStep(state, { kind: "tool", name, hint: hintOf(name, target ? { name: target } : typeof input === "object" ? input : { query: input }), input: clip(stringify(input), MAX_STEP_INPUT), at: Date.now() }, report, entry);
        if (step && key && event.type === "item.started") pending.set(key, step);
        report.send({ type: "progress", phase: HINTS[name]?.toLowerCase() || "работает" });
        if (event.type === "item.started") return;
      }
      const step = known || state.steps[state.steps.length - 1];
      if (key) pending.delete(key);
      if (!step) return;
      if (item.type === "file_change" && Array.isArray(item.changes)) {
        const files = item.changes.map((change) => String(change.path || "")).filter(Boolean);
        step.hint = hintOf(name, { name: files.length === 1 ? files[0] : files.length ? `${files.length} файла` : "" });
        step.output = clip(item.changes.map((change) => `${change.kind || "изменён"}: ${change.path || "файл"}`).join("\n"), MAX_STEP_OUTPUT);
      } else {
        const result = item.result?.content ?? item.output ?? item.aggregated_output ?? item.error ?? item.status ?? "";
        step.output = clip(Array.isArray(result) ? result.map((p) => p.text || "").join("\n") : stringify(result), MAX_STEP_OUTPUT);
      }
      step.is_error = Boolean(item.error || item.status === "failed");
      step.ms = step.at ? Date.now() - step.at : 0;
      delete step.at;
      report.send({ type: "progress", steps: state.steps, phase: "думает" });
      return;
    }
    if (event.type === "error" || event.type === "turn.failed") {
      state.failure = String(event.message || event.error?.message || event.error || "Codex вернул ошибку");
    }
  };
  await streamCli(CLI.codex, args, { cwd: dirs.work, env: { ...userEnv(dirs), SHAR_MCP_TOKEN: job.mcp.token, ...codexExtra(job).env }, stdin: prompt, provider: "GPT" }, entry, handle, state);
  if (!entry.stopped) {
    const context = await codexSessionContext(dirs.codexHome, state.sessionId || resumeId, startedAt);
    if (context) Object.assign(state.work, context);
  }
  // Codex CLI may omit image_gen extension events from --json even though it saves the image.
  // Recover only files from this run's session, created during this run, before the job is marked done.
  if (!entry.stopped && !deliveredImages) {
    const sessionId = state.sessionId || resumeId;
    if (/^[a-f0-9-]{36}$/i.test(sessionId)) {
      const folder = path.join(dirs.codexHome, "generated_images", sessionId);
      let files = [];
      try { files = fs.readdirSync(folder).filter((name) => /^exec-[a-f0-9-]+\.(png|jpe?g|webp)$/i.test(name)); } catch { /* no images */ }
      for (const name of files) {
        const file = path.join(folder, name);
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.mtimeMs < startedAt - 1000 || stat.size > 32 * 1024 * 1024) continue;
          await report.send({ type: "attachment", eventId: `${job.id}:${name}`, name: `картинка-gpt${path.extname(name)}`, data: fs.readFileSync(file).toString("base64") });
          deliveredImages += 1;
        } catch (error) { log(`задача ${job.id}: картинка ${name} не доставлена: ${error.message}`); }
      }
      if (deliveredImages) {
        if (state.failure?.includes("не получила её байты")) state.failure = "";
        report.send({ type: "progress", phase: "картинка готова", steps: state.steps });
      }
    }
  }
  return state;
}

// ── Kimi Code (подписка Kimi) ────────────────────────────────────────────────

function kimiFiles(job, dirs) {
  // Kimi привязывает сессию к рабочему каталогу: он должен быть стабильным для диалога и отдельным от других диалогов.
  const cwd = path.join(dirs.work, ".shar-kimi", String(job.threadId).replace(/[^A-Za-z0-9_-]/g, "_"));
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  // TodoList — живой список дел в цепочке ответа; ExitPlanMode — завершение план-режима (/plan).
  const tools = ["WebSearch", "FetchURL", "ReadMediaFile", "TodoList", "ExitPlanMode", "mcp__shar__*", ...(browser ? ["mcp__browser__*"] : []),
    ...extraMcp(job).map((m) => `mcp__${m.name}__*`)];
  const agent = path.join(cwd, "shar-agent.md");
  // Встроенные файлы и оболочка ноды агенту не нужны: доступ к Шару — через MCP, картинки — через ReadMediaFile.
  fs.writeFileSync(agent, `---\nname: shar\ndescription: Агент Шара\ntools:\n${tools.map((name) => `  - ${name}`).join("\n")}\nsubagents: []\n---\n\n\${base_prompt}\n\n---\n\n${job.system || ""}\n\n${OFFICE_GUIDE}`, { mode: 0o600 });
  return { cwd, agent };
}

function kimiMcp(job) {
  const headers = (values) => Object.entries(values || {}).map(([name, value]) => ({ name, value: String(value) }));
  const env = (values) => Object.entries(values || {}).map(([name, value]) => ({ name, value: String(value) }));
  return [
    { name: "shar", type: "http", url: absolute(job.mcp.url), headers: headers({ Authorization: `Bearer ${job.mcp.token}` }) },
    ...(browser ? [{ name: "browser", type: "stdio", command: browser, args: ["mcp"], env: [] }] : []),
    ...extraMcp(job).map((m) => m.type === "http"
      ? { name: m.name, type: "http", url: m.url, headers: headers(m.headers) }
      : { name: m.name, type: "stdio", command: "npx", args: ["-y", m.package, ...(m.args || [])], env: env(m.env) }),
  ];
}

function kimiText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(kimiText).filter(Boolean).join("\n");
  if (value && typeof value === "object") return kimiText(value.text ?? value.content ?? value.output ?? "");
  return "";
}

// ACP, в отличие от stream-json, присылает ответ фрагментами: Шар показывает его по мере написания.
async function runKimi(job, dirs, resumeId, report, entry) {
  const files = kimiFiles(job, dirs);
  const state = newState();
  state.model = job.model || "";
  const child = run(CLI.kimi, ["--agent-file", files.agent, "acp"],
    { cwd: files.cwd, env: { ...userEnv(dirs), KIMI_CODE_TRUST_WORKSPACE: "1" } });
  entry.child = child;
  const pending = new Map();
  const toolSteps = new Map();
  const toolArgs = new Map(); // накопленные параметры вызовов Kimi по id
  let nextId = 0;
  let buffer = "";
  let tail = "";
  let restoring = Boolean(resumeId);
  let answering = false;
  let usageCommand = false;
  let usageText = "";
  const previous = resumeId ? readSessions(dirs)[`kimi:${job.threadId}`] : null;
  // План-режим Kimi (/plan): только чтение и план, без выполнения; человек решает, выполнять ли («Выполнить план» в чате).
  const planned = Boolean(job.plan);
  let thought = "";
  let thoughtAt = 0;
  let todoStep = null;
  const timer = setTimeout(() => { state.failure = `Агент работал дольше ${RUN_TIMEOUT_LABEL} — остановлен`; child.kill(); }, RUN_TIMEOUT_MS);
  const closed = new Promise((resolve) => child.once("close", resolve));
  const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    write({ jsonrpc: "2.0", id, method, params });
  });
  const failPending = (error) => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };
  child.on("error", (error) => failPending(error));
  child.on("close", () => failPending(new Error(stripAnsi(tail).trim() || "Kimi завершил процесс")));
  child.stderr.on("data", (chunk) => { tail = `${tail}${chunk}`.slice(-3000); });
  const update = (message) => {
    const u = message.params?.update || {};
    const kind = u.sessionUpdate;
    if (kind === "agent_thought_chunk") {
      // Ход рассуждения показываем, как у Claude и GPT: хвост накопленного, не чаще раза в полторы секунды.
      thought += kimiText(u.content);
      if (Date.now() - thoughtAt > 1500) {
        thoughtAt = Date.now();
        report.send({ type: "progress", phase: "думает", reasoning: clip(thought.slice(-2000), 2000) });
      } else report.send({ type: "progress", phase: "думает" });
      return;
    }
    if (kind === "agent_message_chunk") {
      const text = kimiText(u.content);
      if (!text) return;
      if (usageCommand) { usageText += text; return; }
      if (!answering) { state.text = ""; answering = true; }
      state.text += text;
      state.partial = state.text;
      report.send({ type: "progress", body: state.text, phase: "пишет" });
      return;
    }
    if (kind === "tool_call") {
      const id = String(u.toolCallId || u.id || "");
      // ACP может прислать тот же tool_call повторно по мере обновления состояния. Это один вызов,
      // а не новая задача в ленте.
      if (id && toolSteps.has(id)) return;
      if (answering && state.text) addStep(state, { kind: "text", text: clip(state.text, MAX_STEP_TEXT) }, report);
      answering = false;
      const name = toolLabel(u.toolName || u.name || u.title);
      const input = u.rawInput ?? u.input ?? {};
      if (/ExitPlanMode/i.test(name) && typeof input === "object" && input && typeof input.plan === "string") state.planText = input.plan;
      // Параметры вызова Kimi присылает не сразу (tool_call приходит с пустыми): их собирают промежуточные обновления.
      const known = input && typeof input === "object" ? Object.keys(input).length > 0 : Boolean(input);
      const step = addStep(state, { kind: "tool", name, hint: hintOf(name, input), input: known ? clip(stringify(input), MAX_STEP_INPUT) : "", at: Date.now() }, report);
      if (step && id) toolSteps.set(id, step);
      report.send({ type: "progress", phase: HINTS[name]?.toLowerCase() || "работает", body: "" });
      return;
    }
    if (kind === "tool_call_update") {
      const id = String(u.toolCallId || u.id || "");
      const step = toolSteps.get(id);
      if (!step) return;
      // Пока вызов идёт (pending / in_progress), content — это накопленные параметры JSON-ом, а не результат.
      // Раньше любое обновление считалось результатом: вызов закрывался на первом же куске параметров, в «Результат» попадал
      // обрывок JSON, а настоящий результат терялся.
      if (u.status !== "completed" && u.status !== "failed") {
        const args = kimiText(u.content) || (u.rawInput ? stringify(u.rawInput) : "");
        if (args) toolArgs.set(id, args);
        return;
      }
      toolSteps.delete(id);
      const raw = toolArgs.get(id) || "";
      toolArgs.delete(id);
      if (!step.input && raw) {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch { /* параметры не JSON — оставляем текстом */ }
        step.input = clip(typeof parsed === "string" ? parsed : stringify(parsed), MAX_STEP_INPUT);
        step.hint = hintOf(step.name, parsed);
        if (/ExitPlanMode/i.test(step.name) && parsed && typeof parsed === "object" && typeof parsed.plan === "string") state.planText = parsed.plan;
      }
      const output = u.rawOutput ?? u.content ?? u.output ?? "";
      step.output = clip(stringify(typeof output === "string" ? output : kimiText(output) || output), MAX_STEP_OUTPUT);
      step.is_error = u.status === "failed";
      step.ms = Date.now() - step.at;
      delete step.at;
      report.send({ type: "progress", steps: state.steps, phase: "думает" });
      return;
    }
    if (kind === "plan") {
      // Список дел агента (TodoList) — одной живой строкой цепочки: галочки обновляются по ходу работы.
      const entries = Array.isArray(u.entries) ? u.entries : [];
      if (entries.length) {
        const mark = { completed: "✓", in_progress: "▶", pending: "○" };
        const lines = entries.map((e) => `${mark[e.status] || "○"} ${kimiText(e.content)}`).join("\n");
        if (todoStep) todoStep.output = clip(lines, MAX_STEP_OUTPUT);
        else todoStep = addStep(state, { kind: "tool", name: "Список дел", hint: "План работы", input: "", output: clip(lines, MAX_STEP_OUTPUT) }, report);
        report.send({ type: "progress", steps: state.steps, phase: "планирует" });
      } else report.send({ type: "progress", phase: "планирует" });
      return;
    }
    if (kind === "usage_update") {
      state.contextTokens = Number(u.used ?? u.tokens) || 0;
      state.work = { ...state.work, context_tokens: state.contextTokens, context_window: Number(u.size ?? u.limit) || 0 };
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method === "session/update") { if (!restoring) update(message); continue; }
      if (message.method && message.id !== undefined) {
        if (message.method === "session/request_permission") {
          const options = message.params?.options || [];
          if (planned) {
            // Конец плана: Kimi просит одобрить выполнение. В план-режиме не одобряем — план уходит человеку.
            const call = message.params?.toolCall || {};
            const text = typeof call.rawInput?.plan === "string" ? call.rawInput.plan : kimiText(call.content);
            if (text && !state.planText) state.planText = text;
          }
          const option = planned
            ? options.find((o) => /reject/.test(o.kind || ""))
            : options.find((o) => o.kind === "allow_once") || options.find((o) => o.kind === "allow_always") || options[0];
          write({ jsonrpc: "2.0", id: message.id, result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
        } else write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Инструмент недоступен агенту Шара" } });
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || "Kimi вернул ошибку"));
      else waiter.resolve(message.result || {});
    }
  });
  try {
    report.send({ type: "progress", phase: "подключается" });
    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    report.send({ type: "progress", phase: "готовит диалог" });
    // load, в отличие от resume, заново подключает MCP; его replay истории отброшен выше.
    const session = await request(resumeId ? "session/load" : "session/new", {
      ...(resumeId ? { sessionId: resumeId } : {}), cwd: files.cwd, mcpServers: kimiMcp(job),
    });
    restoring = false;
    state.sessionId = String(session.sessionId || resumeId || "");
    if (job.model) await request("session/set_config_option", { sessionId: state.sessionId, configId: "model", value: job.model });
    const thinking = { low: "low", medium: "high", high: "max" }[job.effort];
    if (thinking) await request("session/set_config_option", { sessionId: state.sessionId, configId: "thinking", value: thinking });
    await request("session/set_mode", { sessionId: state.sessionId, modeId: planned ? "plan" : "auto" });
    report.send({ type: "progress", phase: "думает" });
    const base = promptText(job, Boolean(resumeId));
    // Kimi принимает картинки прямо в запросе (promptCapabilities.image) — модель видит их сразу, без отдельного чтения файла.
    const blocks = [{ type: "text", text: base }, ...(job.images || []).map((img) => ({ type: "image", data: img.data.toString("base64"), mimeType: img.mime }))];
    await request("session/prompt", { sessionId: state.sessionId, prompt: blocks });
    if (answering && state.text) addStep(state, { kind: "text", text: clip(state.text, MAX_STEP_TEXT) }, report);
    if (planned) {
      // План — это ответ: если он пришёл только через запрос на одобрение, кладём его в текст.
      const plan = String(state.planText || "").trim();
      if (plan && !state.text.includes(plan.slice(0, 40))) state.text = state.text ? `${state.text}\n\n${plan}` : plan;
      state.plan = Boolean(state.text);
    }
    if (thought.trim()) report.send({ type: "progress", reasoning: clip(thought.slice(-2000), 2000) });
    // Локальная команда Kimi: контекст и суммарные токены сессии, не новый запрос к модели.
    try {
      usageCommand = true;
      await request("session/prompt", { sessionId: state.sessionId, prompt: [{ type: "text", text: "/usage" }] });
      const context = usageText.match(/Context:\s*(\d+)\s*\/\s*(\d+)/i);
      if (context) {
        state.contextTokens = Number(context[1]);
        state.work = { ...state.work, context_tokens: state.contextTokens, context_window: Number(context[2]) };
      }
      const totals = usageText.match(/Session total:\s*(\d+) input,\s*(\d+) output/i);
      if (totals) {
        const input = Number(totals[1]);
        const output = Number(totals[2]);
        state.sessionUsage = { input, output };
        // До первой новой записи у старой сессии нет базы: показываем расход со следующего ответа, не всю историю сразу.
        if (!resumeId || (Number.isFinite(previous?.input) && Number.isFinite(previous?.output))) {
          state.work = { ...state.work, input_tokens: Math.max(0, input - (previous?.input || 0)),
            output_tokens: Math.max(0, output - (previous?.output || 0)) };
        }
      }
    } catch (error) {
      log(`задача ${job.id}: расход Kimi не получен — ${error.message || error}`);
    }
    return state;
  } catch (error) {
    if (entry.stopped) return state;
    if (resumeId && /session|conversation|thread|not found|different directory/i.test(String(error.message))) throw error;
    state.failure = state.failure || clip(humanError(error.message || error), 500);
    state.authExpired = authProblem(state.failure);
    return state;
  } finally {
    clearTimeout(timer);
    try { child.stdin.end(); } catch { /* процесс уже завершился */ }
    await Promise.race([closed, sleep(2000)]);
    if (child.exitCode === null) child.kill();
    fs.rmSync(files.cwd, { recursive: true, force: true });
  }
}

// ── Gemini CLI (ключ человека) ───────────────────────────────────────────────

// Встроенные инструменты Gemini CLI, которых у агента Шара быть не должно: оболочка и файлы ноды. Разрешены только
// веб-поиск и чтение страниц (tools.core), плюс MCP; этот список — вторая страховка (tools.exclude).
const GEMINI_DENIED = ["run_shell_command", "read_file", "read_many_files", "write_file", "replace", "list_directory", "glob",
  "search_file_content", "save_memory", "write_todos"];

function geminiSettings(job, dirs) {
  // Настройки — файлом рабочей папки человека (.gemini/settings.json). Системный файл (GEMINI_CLI_SYSTEM_SETTINGS_PATH)
  // CLI молча пропускает, если папкой владеет не root, — так ноде доставались оболочка и файлы и не было MCP Шара.
  // Токен запуска в файл не пишем: ${SHAR_MCP_TOKEN} подставляется из окружения процесса — параллельные ответы
  // одного человека не мешают друг другу, а файл без секретов Шара.
  const folder = path.join(dirs.work, ".gemini");
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "settings.json");
  fs.writeFileSync(file, JSON.stringify({
    mcpServers: {
      shar: { httpUrl: absolute(job.mcp.url), headers: { Authorization: "Bearer ${SHAR_MCP_TOKEN}" }, timeout: 120_000, trust: true },
      ...(browser ? { browser: { command: browser, args: ["mcp"], timeout: 120_000, trust: true } } : {}),
      ...geminiExtra(job),
    },
    general: { disableAutoUpdate: true, checkpointing: { enabled: false } },
    security: { auth: { selectedType: "gemini-api-key" }, folderTrust: { enabled: false } },
    privacy: { usageStatisticsEnabled: false },
    tools: { core: ["google_web_search", "web_fetch"], exclude: GEMINI_DENIED },
  }, null, 1), { mode: 0o600 });
  return file;
}

function runGemini(job, dirs, resumeId, report, entry) {
  const settings = geminiSettings(job, dirs);
  const system = secretFile(dirs, `gemini-system-${job.id}.md`, `${job.system || ""}\n\n${OFFICE_GUIDE}`);
  const args = ["--output-format", "stream-json", "--approval-mode", "yolo", "--allowed-mcp-server-names", "shar", ...(browser ? ["browser"] : []), ...extraMcp(job).map((m) => m.name)];
  if (job.model) args.push("-m", job.model);
  if (resumeId) args.push("--resume", resumeId);
  args.push("-p", "");
  const state = newState();
  state.model = job.model || "";
  const pending = new Map();
  report.send({ type: "progress", phase: "запускается" });
  const handle = (event) => {
    if (event.session_id) state.sessionId = String(event.session_id);
    if (event.type === "init") { state.model = event.model || state.model; report.send({ type: "progress", phase: "думает", model: state.model }); return; }
    if (event.type === "message" && event.role === "assistant") {
      state.partial = event.delta ? `${state.partial}${event.content || ""}` : String(event.content || "");
      state.text = state.partial.trim();
      report.send({ type: "progress", body: state.partial, phase: "пишет" });
      return;
    }
    if (event.type === "message" && event.role === "user") return;
    if (event.type === "tool_use") {
      if (state.partial.trim()) addStep(state, { kind: "text", text: clip(state.partial.trim(), MAX_STEP_TEXT) }, report);
      state.partial = "";
      const name = toolLabel(String(event.tool_name || "").replace(/^shar__|^mcp_shar_/, ""));
      const step = addStep(state, { kind: "tool", name, hint: hintOf(name, event.parameters), input: clip(stringify(event.parameters), MAX_STEP_INPUT), at: Date.now() }, report, entry);
      if (step && event.tool_id) pending.set(event.tool_id, step);
      report.send({ type: "progress", phase: HINTS[name]?.toLowerCase() || "работает", body: "" });
      return;
    }
    if (event.type === "tool_result") {
      const step = pending.get(event.tool_id);
      if (!step) return;
      pending.delete(event.tool_id);
      step.output = clip(event.output ?? event.error?.message ?? event.status, MAX_STEP_OUTPUT);
      step.is_error = event.status === "error";
      step.ms = Date.now() - step.at;
      delete step.at;
      report.send({ type: "progress", steps: state.steps, phase: "думает" });
      return;
    }
    if (event.type === "error") {
      if (/error|fatal/i.test(String(event.severity || "error"))) state.failure = String(event.message || "Gemini вернул ошибку");
      return;
    }
    if (event.type === "result") {
      const s = event.stats || {};
      state.work = {
        input_tokens: Number(s.input_tokens ?? s.input) || 0, cached_input_tokens: Number(s.cached ?? s.cached_input_tokens) || 0,
        output_tokens: Number(s.output_tokens ?? s.output) || 0, thinking_tokens: Number(s.thoughts ?? s.thinking_tokens) || 0,
        duration_ms: Number(s.duration_ms) || 0, turns: Number(s.tool_calls) || 0, context_tokens: Number(s.input_tokens ?? s.input) || 0,
      };
      state.contextTokens = state.work.context_tokens;
      if (event.status && event.status !== "success") state.failure = state.failure || String(event.error?.message || event.status);
    }
  };
  const env = { ...userEnv(dirs), GEMINI_API_KEY: job.apiKey || "", SHAR_MCP_TOKEN: job.mcp.token, GEMINI_SYSTEM_MD: "", GEMINI_CLI_NO_RELAUNCH: "true",
    // Рабочая папка человека на ноде — своя, её создаёт нода: доверяем (иначе Gemini CLI 0.66 молча гасит режим yolo).
    GEMINI_CLI_TRUST_WORKSPACE: "true" };
  // Правила Шара — в начале первого сообщения сессии: системный промпт Gemini CLI заменять целиком не нужно.
  const base = resumeId ? `${currentRules(job)}\n\n${promptText(job, true)}` : `${job.system}\n\n${OFFICE_GUIDE}\n\n---\n\n${promptText(job, false)}`;
  // Картинки — ссылками @файл: Gemini CLI сам подкладывает их модели.
  const prompt = job.images?.length ? `${base}\n\nКартинки из вложений: ${job.images.map((img) => `@${img.rel}`).join(" ")}` : base;
  return streamCli(CLI.gemini, args, { cwd: dirs.work, env, stdin: prompt, provider: "Gemini" }, entry, handle, state)
    .finally(() => { fs.rmSync(settings, { force: true }); fs.rmSync(system, { force: true }); });
}

// ── DeepSeek (ключ человека, HTTP API) ───────────────────────────────────────
// У DeepSeek нет CLI — только официальный API, совместимый с OpenAI. Значит, нода разговаривает с моделью сама:
// запрос потоком (SSE) и свой минимальный MCP-клиент для инструментов Шара. Человеку всё как у остальных агентов: те же
// шаги, текст по мере печати, ход работы; права те же — ключ MCP на один ответ, а решения по режиму разрешений
// по-прежнему принимает сервер (permissions.reason), журнал вызовов — у ключа.
// Ключ человека приходит в задаче (job.apiKey) и живёт только в памяти этого запроса: на диск не пишем, в журнал не печатаем.

// Адрес API читаем на каждый запрос: тесты и локальные прокси меняют SHAR_DEEPSEEK_API без перезапуска модуля.
const deepseekApi = () => process.env.SHAR_DEEPSEEK_API || "https://api.deepseek.com";
// Раунд — один ответ модели: либо финальный текст, либо пачка вызовов инструментов и продолжение. Повторные
// одинаковые вызовы не останавливают ответ — агент может перечитывать материал, пока ищет решение; есть только
// общий таймаут задачи. Отдельного предела числа раундов нет, чтобы долгие задачи вроде разбора таблиц не обрывались.
// Рассуждающие модели DeepSeek делят max_tokens между рассуждением и ответом. 8192 — предел ответа deepseek-chat;
// flash/reasoner/v4 на длинной задаче тратят больше на «ход мысли», и при 8192 ответ обрывался пустым.
const DEEPSEEK_CHAT_MAX_TOKENS = 8192;
const DEEPSEEK_REASONING_MAX_TOKENS = 32_768;
// Длинные ответы (отчёт, разбор таблицы) честно дописываются по частям, а не обрываются после двух продолжений.
const DEEPSEEK_CONTINUATIONS = Math.max(2, Number(process.env.SHAR_DEEPSEEK_CONTINUATIONS) || 4);
// Сеть и прокси DeepSeek иногда рвут долгий поток (ошибка undici «terminated»): повторяем тот же раунд, не теряя ход.
const DEEPSEEK_RETRIES = 3;
const DEEPSEEK_RETRY_DELAY_MS = process.env.SHAR_NODE_TEST === "1" ? 5 : 1000;
// DeepSeek не держит сессию (в отличие от CLI): историю разговора носим сами, файлом в каталоге человека.
// Вызовы инструментов в историю не пишем — модель перечитает нужное через MCP, а контекст от них раздувается.
const DEEPSEEK_HISTORY_TURNS = Math.max(10, Number(process.env.SHAR_DEEPSEEK_HISTORY_TURNS) || 120);
const DEEPSEEK_HISTORY_CHARS = Math.max(20_000, Number(process.env.SHAR_DEEPSEEK_HISTORY_CHARS) || 240_000);
// Результат инструмента модели отдаём целиком: страницы больших таблиц и файлов приходят из MCP до 250 000 знаков,
// поэтому запас ноды выше серверного предела — резать JSON посреди строки нельзя, страницы режет сам инструмент.
// В ленту человеку по-прежнему идёт выжимка MAX_STEP_OUTPUT: у CLI-агентов модель тоже получает полный результат.
const DEEPSEEK_TOOL_CHARS = Math.max(250_000, Number(process.env.SHAR_DEEPSEEK_TOOL_CHARS) || 500_000);
// Бюджет контекста одного запроса DeepSeek: когда история раунда перерастает его, старые результаты инструментов
// сворачиваются в короткие заглушки — так агент может часами читать и править большие материалы, не упираясь в окно модели.
const DEEPSEEK_CONTEXT_CHARS = Math.max(60_000, Number(process.env.SHAR_DEEPSEEK_CONTEXT_CHARS) || 260_000);

function deepseekMaxTokens(model) {
  return String(model || "").toLowerCase() === "deepseek-chat" ? DEEPSEEK_CHAT_MAX_TOKENS : DEEPSEEK_REASONING_MAX_TOKENS;
}

/** Новые рассуждающие модели понимают reasoning_effort; старым deepseek-chat/reasoner этот параметр не шлём. */
function deepseekReasoningEffort(model, effort) {
  if (!/^deepseek-(flash|v4)/i.test(String(model || ""))) return "";
  const value = String(effort || "").toLowerCase();
  return ["low", "medium", "high"].includes(value) ? value : "";
}

// Что сказать модели про инструменты: схема у неё одна и та же, а причина отсутствия инструментов — разная.
const DEEPSEEK_TOOLS = {
  ready: "Вам доступны ВСЕ инструменты Шара и подключённые MCP (включая браузер и чтение веб-страниц) — вызывайте нужные сразу, без предварительного tool_search. Для поиска в интернете используйте инструменты браузера/веб-поиска (browser__*) и чтения страниц (fetch__*).",
  none: "Инструменты Шара сейчас не подключились: отвечайте текстом, а если для задачи нужны «Офис», календарь или файлы — скажите, что доступ к ним сейчас недоступен, и не выдумывайте результат.",
  unsupported: "Выбранная модель не умеет вызывать инструменты: ответьте текстом и предложите DeepSeek Chat, если человеку нужна работа с «Офисом».",
};
// Оставлено для совместимости со старыми тестами/вызовами: DeepSeek теперь получает ВСЕ схемы сразу,
// включая браузер (Obscura) и личные MCP (http и npm/stdio), без отбора «первых» инструментов.
const DEEPSEEK_FIRST_TOOLS = new Set(["tool_search", "batch", "ask_user", "request_permission", "list_items", "read_item",
  "tasks_list", "files_list", "calendar_list",
  "task_agent_read", "task_agent_set", "task_agent_run",
  "tours_overview", "tours_search", "tour_get", "tours_directions"]);
const DEEPSEEK_WORK_TOOLS = {
  document: ["edit_document", "update_document", "create_document"],
  note: ["edit_note", "update_note", "create_note"],
  table: ["update_table", "create_table"],
  file: ["file_read", "file_edit", "file_write"],
  task: ["task_read", "task_edit", "task_update", "task_create", "task_agent_read", "task_agent_set", "task_agent_run"],
};
/** Узкая подборка для первого хода: правка не ждёт дополнительного tool_search, обычный чат не платит за эти схемы. */
function deepseekFirstTools(job) {
  const selected = new Set(DEEPSEEK_FIRST_TOOLS);
  for (const kind of job.workKinds || []) for (const name of DEEPSEEK_WORK_TOOLS[kind] || []) selected.add(name);
  return selected;
}
let sharToolCatalog = null;
let sharToolCatalogAt = 0;

/**
 * MCP-клиент поверх stdio (JSON-RPC 2.0, по строке на сообщение; понимаем и Content-Length): для браузера Obscura
 * и личных npm-MCP. Процесс живёт в рамках запуска и закрывается в finally.
 */
function mcpStdioServer(name, command, args, env, signal) {
  let nextId = 0;
  const pending = new Map();
  let child = null;
  let buffer = "";
  let dead = null;
  let stderrTail = "";
  const failAll = (error) => {
    dead = dead || error;
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };
  const handle = (message) => {
    if (!message || message.id === undefined || message.method !== undefined) return;
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    if (message.error) item.reject(new Error(String(message.error.message || "ошибка MCP")));
    else item.resolve(message.result || {});
  };
  const parse = (chunk) => {
    buffer += chunk;
    for (;;) {
      if (/^Content-Length:/i.test(buffer)) {
        const sep = buffer.indexOf("\r\n\r\n");
        const sep2 = sep >= 0 ? sep : buffer.indexOf("\n\n");
        if (sep2 < 0) return;
        const header = buffer.slice(0, sep2);
        const length = Number((/^Content-Length:\s*(\d+)/i.exec(header) || [])[1] || 0);
        const start = sep2 + (sep >= 0 ? 4 : 2);
        if (!length) { buffer = buffer.slice(start); continue; }
        if (buffer.length < start + length) return;
        const body = buffer.slice(start, start + length);
        buffer = buffer.slice(start + length);
        try { handle(JSON.parse(body)); } catch { /* не JSON — пропускаем */ }
        continue;
      }
      if (buffer.length < 16 && "Content-Length:".startsWith(buffer.trimStart())) return;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try { handle(JSON.parse(line)); } catch { /* лог сервера в stdout — не JSON */ }
    }
  };
  const start = () => {
    if (child) return;
    child = run(command, args, { env: env || {} });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", parse);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderrTail = `${stderrTail}${chunk}`.slice(-2000); });
    child.on("error", (error) => failAll(error));
    child.on("close", () => failAll(new Error(`MCP ${name} завершился${stderrTail ? `: ${stderrTail.trim().slice(-300)}` : ""}`)));
    if (signal) {
      if (signal.aborted) { try { child.kill(); } catch { /* уже */ } }
      else signal.addEventListener("abort", () => { try { child.kill(); } catch { /* уже */ } }, { once: true });
    }
  };
  const send = (message) => {
    if (!child || dead) throw dead || new Error(`MCP ${name} не запущен`);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const request = (method, params) => new Promise((resolve, reject) => {
    if (dead) { reject(dead); return; }
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP ${name}: нет ответа на ${method}`));
    }, 120_000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    try { send({ jsonrpc: "2.0", id, method, params }); }
    catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });
  return {
    name,
    async open() {
      start();
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "shar-node", version: VERSION } });
      send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    },
    async tools() {
      const out = [];
      let cursor = "";
      for (let page = 0; page < 20; page += 1) {
        const result = await request("tools/list", cursor ? { cursor } : {});
        out.push(...(result.tools || []));
        cursor = result.nextCursor || "";
        if (!cursor) break;
      }
      return out;
    },
    async call(tool, args) {
      return await request("tools/call", { name: tool, arguments: args });
    },
    close() {
      try { child?.kill(); } catch { /* уже закрыт */ }
    },
  };
}

/**
 * Минимальный MCP-клиент: JSON-RPC 2.0 поверх Streamable HTTP (MCP 2025-06-18). Именно так отвечает /api/mcp Шара —
 * без сессий и без потока событий; личные MCP человека могут ответить потоком SSE, поэтому понимаем оба вида ответа.
 * Протокол не выдумываем: initialize → notifications/initialized → tools/list → tools/call.
 */
function mcpServer(name, url, headers, signal) {
  let nextId = 0;
  const post = async (message) => {
    const res = await fetch(url, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(message),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!(res.headers.get("content-type") || "").includes("text/event-stream")) return res.json().catch(() => null);
    // Поток: ответ на наш id — строка data: с этим id, дальше сервер поток закрывает.
    const text = await res.text();
    let answer = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const message2 = JSON.parse(line.slice(5).trim());
        if (message2.id === message.id) answer = message2;
      } catch { /* строка потока не JSON — пропускаем */ }
    }
    return answer;
  };
  const request = async (method, params) => {
    const answer = await post({ jsonrpc: "2.0", id: ++nextId, method, params });
    if (!answer) throw new Error(`нет ответа на ${method}`);
    if (answer.error) throw new Error(String(answer.error.message || "ошибка MCP"));
    return answer.result || {};
  };
  return {
    name,
    async open() {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "shar-node", version: VERSION } });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined); // уведомление: ответа не ждём
    },
    async tools() {
      return (await request("tools/list", {})).tools || [];
    },
    async call(tool, args) {
      return await request("tools/call", { name: tool, arguments: args });
    },
  };
}

/** Результат инструмента → текст для модели и для шага в ленте. Картинки DeepSeek не читает: отмечаем их словами. */
function mcpResultText(result) {
  const parts = (Array.isArray(result?.content) ? result.content : []).map((part) =>
    part?.type === "text" ? String(part.text ?? "") : part?.type === "image" ? "[картинка — показана человеку]" : "");
  return parts.filter(Boolean).join("\n") || (result?.structuredContent ? JSON.stringify(result.structuredContent) : "");
}

function deepseekHistoryFile(dirs, threadId) {
  return path.join(dirs.base, "deepseek", `${String(threadId || "no-thread").replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

function readDeepseekHistory(dirs, threadId) {
  try {
    const data = JSON.parse(fs.readFileSync(deepseekHistoryFile(dirs, threadId), "utf8"));
    return Array.isArray(data?.messages) ? data.messages.filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string") : [];
  } catch {
    return [];
  }
}

/** Хвост разговора для следующего хода: обрезаем по числу реплик и по объёму — но всегда с реплики человека,
 *  иначе разговор начинался бы с ответа агента, и модель путалась бы, кому он отвечает. */
function saveDeepseekHistory(dirs, threadId, messages) {
  const trim = (list) => {
    let tail = list.slice(-DEEPSEEK_HISTORY_TURNS);
    while (tail.length && tail[0].role !== "user") tail = tail.slice(1);
    while (tail.length > 1 && tail.reduce((n, m) => n + m.content.length, 0) > DEEPSEEK_HISTORY_CHARS) {
      tail = tail.slice(1);
      while (tail.length && tail[0].role !== "user") tail = tail.slice(1);
    }
    return tail;
  };
  const file = deepseekHistoryFile(dirs, threadId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ messages: trim(messages) }), { mode: 0o600 });
}

function dropDeepseekHistory(dirs, threadId) {
  fs.rmSync(deepseekHistoryFile(dirs, threadId), { force: true });
}

/** Сообщение человека для DeepSeek: только само сообщение и вложения — без папки «Готовые картинки»: у модели нет ни
 *  оболочки, ни доступа к диску ноды, файлы ей доступны только вложениями-ссылками. */
function deepseekPrompt(job) {
  const parts = [];
  if (job.attachments?.length) {
    parts.push("## Вложения (ссылки в Шаре — их можно открыть инструментами)\n" + job.attachments.map((a) => `- ${a.name} (${a.type || "файл"}, ${a.size || 0} байт): ${absolute(a.url)}`).join("\n"));
  }
  parts.push(job.prompt || "");
  return parts.filter(Boolean).join("\n\n");
}

/** История из задачи: сервер отдаёт последние реплики чата (включая неудачные ходы) в формате {role, actor, text}. */
function deepseekJobHistory(job) {
  return (job.history || []).map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: String(m.text || "") }))
    .filter((m) => m.content.trim());
}

function sameHistoryMessage(a, b) {
  if (!a || !b || a.role !== b.role) return false;
  const clean = (text) => String(text || "").replace(/\n\[ответ человека: [\s\S]*\]\s*$/, "").trim();
  const x = clean(a.content);
  const y = clean(b.content);
  if (!x || !y) return false;
  if (x === y) return true;
  // Сервер режет реплику до HISTORY_CHARS, а локальная копия длиннее — сверяем по началу; у вопроса к агенту
  // локальная копия может начинаться с блока памяти или контекста, а сам вопрос идёт в конце.
  const shorter = x.length < y.length ? x : y;
  const longer = x.length < y.length ? y : x;
  if (a.role === "user" && shorter.length >= 20 && longer.endsWith(shorter)) return true;
  return shorter.length >= 200 && (longer.startsWith(shorter) || (a.role === "user" && longer.includes(shorter)));
}

/**
 * История для запроса: локальный файл хранит больше ходов, но после неудачи или ручной правки может отстать от чата.
 * Ищем, где его хвост стыкуется с серверной историей, и дописываем пропущенные реплики; не сошлось — берём серверную
 * (она авторитетнее и включает неудачные ходы, из-за которых модель раньше уходила в старую тему).
 */
function mergeDeepseekHistory(local, job) {
  const server = deepseekJobHistory(job);
  if (!server.length) return local;
  if (!local.length) return server;
  let bestK = 0;
  let bestEnd = -1;
  for (let end = 0; end < server.length; end += 1) {
    let k = 0;
    while (k < local.length && end - k >= 0 && sameHistoryMessage(local[local.length - 1 - k], server[end - k])) k += 1;
    if (k > bestK) { bestK = k; bestEnd = end; }
  }
  if (bestK >= 2) return [...local, ...server.slice(bestEnd + 1)];
  return server;
}

/** Записать ход в историю даже при ошибке или обрыве: иначе «Продолжай» не знает, о чём был разговор. */
function saveDeepseekTurn(dirs, threadId, history, prompt, answer) {
  const reply = String(answer || "").trim();
  if (!prompt || !reply) return;
  saveDeepseekHistory(dirs, threadId, [...history, { role: "user", content: prompt }, { role: "assistant", content: reply }]);
}

function deepseekSystem(job, tools) {
  // Схемы всех инструментов уже в запросе, а ToolSearch (его упоминает общий промпт, написанный под Claude) здесь нет:
  // без этой поправки модель ищет несуществующий инструмент вместо того, чтобы сразу вызвать нужный.
  //
  // DeepSeek кэширует только совпадающее начало запроса, а в общем промпте время идёт второй строкой и меняется
  // каждую минуту — из-за него кэш промахивался на всём тексте. Поэтому устойчивые правила и памятку ставим первыми,
  // а время, режим и память — хвостом: они меняются, но уже не портят кэш того, что перед ними.
  const source = String(job.system || "");
  const lines = source.split("\n");
  const memoryAt = lines.findIndex((line) => line.startsWith("## "));
  const cut = memoryAt >= 0 ? memoryAt : lines.length;
  const stable = [];
  const variable = [];
  for (const line of lines.slice(0, cut)) {
    if (/^Сейчас .+$/u.test(line) || /^- Режим разрешений человека: /u.test(line)) variable.push(line);
    else stable.push(line);
  }
  const memory = memoryAt >= 0 ? lines.slice(memoryAt).join("\n") : "";
  const head = stable.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return [head, OFFICE_GUIDE, tools, variable.join("\n"), memory].filter(Boolean).join("\n\n");
}

/** Оценка объёма сообщения в знаках: текст, аргументы вызовов и имена инструментов. */
function deepseekMessageChars(message) {
  let n = String(message.content || "").length + 40;
  for (const call of message.tool_calls || []) n += String(call.function?.arguments || "").length + String(call.function?.name || "").length + 24;
  return n;
}

/**
 * Ужать историю запроса под окно модели, не теряя ход работы. Порядок бережный:
 *  1) старые результаты инструментов текущего запуска → короткие заглушки (свежие keepRecent остаются целиком);
 *  2) старые раунды ассистента (длинные тексты и параметры вызовов) → коротко;
 *  3) прошлые ходы разговора (до текущего запуска) → начало и конец, середина скрыта;
 *  4) если всё ещё тесно — сворачиваем и оставшиеся старые результаты, а самый свежий честно обрезаем с пометкой.
 * Пары assistant(tool_calls) → tool не разрываются: иначе API отвергнет запрос. Возвращает true, если что-то свернули
 * (или total уже не превышает budget — тогда false).
 */
function compactDeepseekContext(messages, runStart, budget, keepRecent = 3) {
  const total = () => messages.reduce((n, m) => n + deepseekMessageChars(m), 0);
  if (total() <= budget) return false;
  const names = new Map();
  for (const m of messages) for (const call of m.tool_calls || []) names.set(call.id, call.function?.name || "tool");
  const stub = (m) => `[результат ${names.get(m.tool_call_id) || "tool"} скрыт для экономии контекста; при необходимости вызовите инструмент снова]`;
  const toolIdx = [];
  for (let i = runStart; i < messages.length; i += 1) if (messages[i].role === "tool") toolIdx.push(i);
  // 1. Старые результаты инструментов текущего запуска.
  for (let k = 0; k < toolIdx.length - keepRecent && total() > budget; k += 1) {
    const m = messages[toolIdx[k]];
    if (String(m.content || "").length > 120) m.content = stub(m);
  }
  // 2. Старые раунды ассистента: длинные тексты и большие параметры вызовов (append_rows и т. п.).
  for (let i = runStart; i < messages.length && total() > budget; i += 1) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    if (m.content && String(m.content).length > 400) m.content = `${String(m.content).slice(0, 400)}…`;
    for (const call of m.tool_calls || []) {
      if (String(call.function?.arguments || "").length > 300) call.function.arguments = JSON.stringify({ note: "параметры старого вызова скрыты" });
    }
  }
  // 3. История прошлых ходов: текущий вопрос (последнее сообщение до runStart) не трогаем.
  for (let i = 1; i < runStart - 1 && total() > budget; i += 1) {
    const m = messages[i];
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = String(m.content || "");
    if (text.length > 600) m.content = `${text.slice(0, 300)}\n[…часть прошлого сообщения скрыта для экономии контекста…]\n${text.slice(-200)}`;
  }
  // 4. Всё ещё тесно: сворачиваем оставшиеся старые результаты, затем режем самый свежий с честной пометкой.
  for (let k = Math.max(0, toolIdx.length - keepRecent); k < toolIdx.length - 1 && total() > budget; k += 1) {
    const m = messages[toolIdx[k]];
    if (String(m.content || "").length > 120) m.content = stub(m);
  }
  if (total() > budget && toolIdx.length) {
    const last = messages[toolIdx[toolIdx.length - 1]];
    const text = String(last.content || "");
    const room = Math.max(4000, budget - (total() - text.length));
    if (text.length > room) {
      last.content = `${text.slice(0, room)}\n… [результат обрезан по лимиту контекста: показано ${room} из ${text.length} знаков — запросите следующую часть меньшими страницами]`;
    }
  }
  return true;
}

/** Временный сбой DeepSeek или сети: обрыв потока («terminated»), сокет, таймаут, 5xx/429. */
function deepseekTransient(error) {
  if (!error) return false;
  const status = Number(error.status) || 0;
  if (status) return status === 408 || status === 429 || status >= 500;
  const detail = `${error.name || ""} ${error.message || ""} ${error.cause?.code || ""} ${error.cause?.message || ""}`;
  return /terminated|fetch failed|socket|econnreset|etimedout|epipe|econnrefused|eai_again|und_err|network/i.test(detail);
}

function deepseekNetworkText(error) {
  const cause = [error?.cause?.code, error?.cause?.message].filter(Boolean).join(": ");
  return `Связь с DeepSeek оборвалась${cause ? ` (${cause})` : ""} — попробуйте ещё раз.`;
}

/** Ошибка API — человеку одной фразой. Тело ответа разбираем: DeepSeek присылает {"error": {"message": …}}. */
function deepseekError(status, raw) {
  const text = stripAnsi(raw).trim();
  let detail = "";
  try {
    const data = JSON.parse(text);
    detail = String(data.error?.message || data.message || "");
  } catch {
    detail = text.slice(0, 200);
  }
  const known = {
    401: "Ключ DeepSeek не принят — проверьте его в Настройки → Ядро",
    402: "На счёте DeepSeek закончились деньги — пополните баланс или выберите другого агента",
    422: "DeepSeek не принял параметры запроса",
    429: "Слишком много запросов к DeepSeek — попробуйте через минуту",
    503: "DeepSeek перегружен — попробуйте через минуту",
  }[status];
  if (known) return known;
  return `DeepSeek ответил ${status}${detail ? `: ${detail}` : ""}`;
}

/**
 * Один ответ модели потоком: текст и рассуждения — в ленту по мере печати, вызовы инструментов — накопленными.
 * Возвращает { text, toolCalls, usage, finish }.
 */
async function deepseekChat(job, model, messages, tools, state, report, signal, maxTokensCap = 0) {
  // 8192 — предел ответа deepseek-chat; рассуждающим моделям нужен запас побольше, иначе весь лимит уходит на
  // рассуждение и ответ приходит пустым с finish_reason=length. Cap снижает запас, если окно контекста модели тесное.
  const options = { max_tokens: maxTokensCap ? Math.min(deepseekMaxTokens(model), maxTokensCap) : deepseekMaxTokens(model) };
  const effort = deepseekReasoningEffort(model, job.effort);
  if (effort) options.reasoning_effort = effort;
  if (tools.length) {
    options.tools = tools;
    options.tool_choice = "auto";
  }
  const send = (extra) => fetch(`${deepseekApi()}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${job.apiKey}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ model, messages, stream: true, ...options, ...extra }),
    signal,
  });
  // include_usage — расход в последнем событии потока; очень старый API этого поля не знает, тогда ответ важнее цифр.
  // Незнакомые параметры (reasoning_effort, увеличенный max_tokens) снимаем по ответу 400, не теряя сам запрос.
  let withStreamOptions = true;
  let res = await send({ stream_options: { include_usage: true } });
  while (res.status === 400) {
    const raw = await res.text().catch(() => "");
    if (withStreamOptions && /stream_options|include_usage/i.test(raw)) {
      withStreamOptions = false;
      res = await send({});
      continue;
    }
    if (options.reasoning_effort && /reasoning_effort|reasoning effort/i.test(raw)) {
      delete options.reasoning_effort;
      res = await send(withStreamOptions ? { stream_options: { include_usage: true } } : {});
      continue;
    }
    if (options.max_tokens > DEEPSEEK_CHAT_MAX_TOKENS && /max_tokens/i.test(raw)) {
      options.max_tokens = DEEPSEEK_CHAT_MAX_TOKENS;
      res = await send(withStreamOptions ? { stream_options: { include_usage: true } } : {});
      continue;
    }
    throw Object.assign(new Error(deepseekError(400, raw)), { status: 400, body: raw });
  }
  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    throw Object.assign(new Error(deepseekError(res.status, raw)), { status: res.status, body: raw });
  }
  const calls = []; // вызовы по index: параметры приходят кусками и склеиваются здесь
  let text = "";
  let reasoning = "";
  let usage = null;
  let finish = "";
  let thoughtAt = 0;
  let toolsAnnounced = false;
  const feed = (payload) => {
    if (!payload || payload === "[DONE]") return;
    const data = JSON.parse(payload);
    if (data.error) throw new Error(String(data.error.message || "DeepSeek вернул ошибку"));
    if (data.usage) usage = data.usage;
    const choice = (data.choices || [])[0];
    if (!choice) return;
    const delta = choice.delta || {};
    // deepseek-reasoner печатает рассуждение отдельно: человек видит «думает», как у Claude и GPT, но не чаще 1,5 с.
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      if (Date.now() - thoughtAt > 1500) {
        thoughtAt = Date.now();
        report.send({ type: "progress", phase: "думает", reasoning: clip(reasoning.slice(-2000), 2000) });
      }
    }
    if (delta.content) {
      text += delta.content;
      state.partial = text;
      state.text = text.trim();
      report.send({ type: "progress", body: state.partial, phase: "пишет" });
    }
    if (delta.tool_calls?.length && !toolsAnnounced) {
      toolsAnnounced = true;
      report.send({ type: "progress", phase: "готовит инструменты" });
    }
    for (const call of delta.tool_calls || []) {
      const index = Number(call.index) || 0;
      const item = calls[index] || (calls[index] = { id: "", name: "", arguments: "" });
      if (call.id) item.id = String(call.id);
      if (call.function?.name) item.name += call.function.name;
      if (call.function?.arguments) item.arguments += call.function.arguments;
    }
    if (choice.finish_reason) finish = String(choice.finish_reason);
  };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data:")) feed(trimmed.slice(5).trim());
    }
  }
  if (buffer.trim().startsWith("data:")) feed(buffer.trim().slice(5).trim());
  return { text, reasoning, toolCalls: calls.filter((call) => call.name), usage, finish };
}

async function runDeepSeek(job, dirs, resumeId, report, entry) {
  // resumeId не нужен: разговор продолжается файлом истории в каталоге человека, а не сессией на сервере.
  const model = job.model || "deepseek-chat";
  const state = newState();
  state.model = model;
  // Здесь нет запуска CLI: сервер уже показал «думает», а лишняя фаза «запускается» возвращала интерфейс назад.
  if (!job.apiKey) {
    state.failure = "Нет ключа DeepSeek — подключите его в Настройки → Ядро";
    return state;
  }
  // Отмена из чата и общий таймаут рвут тот же запрос: у CLI это процесс (entry.child.kill), здесь — сигнал fetch.
  const controller = new AbortController();
  entry.child = { kill: () => controller.abort() };
  const timer = setTimeout(() => { state.failure = `Агент работал дольше ${RUN_TIMEOUT_LABEL} — остановлен`; controller.abort(); }, RUN_TIMEOUT_MS);
  const startedAt = Date.now();
  let history = [];
  let prompt = "";
  let servers = [];
  try {
    // MCP: Шар, браузер Obscura (stdio) и все личные/общие MCP человека — и HTTP, и npm/stdio.
    // DeepSeek получает ВСЕ инструменты с первого запроса: без отбора «первых» и без ожидания tool_search.
    servers = [];
    if (job.mcp?.url && job.mcp?.token) {
      servers.push(mcpServer("shar", absolute(job.mcp.url), { Authorization: `Bearer ${job.mcp.token}` }, controller.signal));
    }
    if (browser) servers.push(mcpStdioServer("browser", browser, ["mcp"], {}, controller.signal));
    for (const m of extraMcp(job)) {
      if (m.type === "http" && m.url) servers.push(mcpServer(m.name, m.url, m.headers || {}, controller.signal));
      else if (m.package) servers.push(mcpStdioServer(m.name, "npx", ["-y", m.package, ...(m.args || [])], m.env || {}, controller.signal));
    }
    const tools = []; // все схемы — сразу в первом запросе
    const allTools = new Map(); // имя → схема (для статистики и повторного tool_search)
    const readOnly = new Set(); // инструменты с readOnlyHint — их безопасно запускать параллельно
    const owners = new Map(); // имя функции в запросе → { server, tool }: у личных серверов имена с префиксом
    const catalogs = await Promise.all(servers.map(async (server) => {
      try {
        if (server.name === "shar" && sharToolCatalog && Date.now() - sharToolCatalogAt < 5 * 60_000) return { server, items: sharToolCatalog };
        await server.open();
        const items = await server.tools();
        if (server.name === "shar") { sharToolCatalog = items; sharToolCatalogAt = Date.now(); }
        return { server, items };
      } catch (error) {
        log(`задача ${job.id}: MCP «${server.name}» не подключился — ${error.message || error}`);
        return { server, items: [] };
      }
    }));
    for (const { server, items } of catalogs) {
      for (const tool of items) {
        const name = (server.name === "shar" ? tool.name : `${server.name}__${tool.name}`).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
        if (owners.has(name)) continue;
        owners.set(name, { server, tool: tool.name });
        if (tool.annotations?.readOnlyHint) readOnly.add(name);
        const schema = { type: "function", function: { name, description: String(tool.description || tool.name),
          parameters: tool.inputSchema?.type ? tool.inputSchema : { type: "object", properties: {} } } };
        allTools.set(name, schema);
        tools.push(schema);
      }
    }
    let toolsOn = tools.length > 0;
    const setupMs = Date.now() - startedAt;
    history = mergeDeepseekHistory(readDeepseekHistory(dirs, job.threadId), job);
    prompt = deepseekPrompt(job);
    // Системную часть шлём на каждый ход: сессии у API нет, кэш DeepSeek считает сам по стабильному началу запроса.
    const messages = [{ role: "system", content: deepseekSystem(job, toolsOn ? DEEPSEEK_TOOLS.ready : DEEPSEEK_TOOLS.none) },
      ...history.map((m) => ({ role: m.role, content: m.content })), { role: "user", content: prompt }];
    // С этого места начинаются раунды текущего запуска: история прошлых ходов лежит до runStart - 1.
    const runStart = messages.length;
    let contextBudget = Math.max(60_000, Number(process.env.SHAR_DEEPSEEK_CONTEXT_CHARS) || DEEPSEEK_CONTEXT_CHARS);
    let contextRetries = 0;
    let maxTokensCap = 0;
    const totals = { input: 0, cached: 0, output: 0, thinking: 0, context: 0 };
    let rounds = 0;
    let continuations = 0;
    let answerPrefix = "";
    roundsLoop: for (;;) {
      if (entry.stopped || state.failure) break;
      rounds += 1;
      state.partial = ""; // текст этого раунда (прошлый уже лёг шагом в ленту)
      state.text = "";
      // Перед каждым запросом следим за объёмом: старые результаты сворачиваются, свежие остаются как есть.
      if (compactDeepseekContext(messages, runStart, contextBudget)) {
        log(`задача ${job.id}: контекст DeepSeek сжат до бюджета ${contextBudget} знаков (раунд ${rounds})`);
        report.send({ type: "progress", phase: "сжимает контекст" });
      }
      let turn;
      for (let attempt = 0; ; attempt += 1) {
        try {
          turn = await deepseekChat(job, model, messages, toolsOn ? tools : [], state, report, controller.signal, maxTokensCap);
          break;
        } catch (error) {
          // Окно контекста модели кончилось (даже если наша оценка была ниже): ужимаем историю сильнее и повторяем раунд.
          if (error.status === 400 && /context[ _-]?length|maximum context|context window|too many tokens|prompt is too long|tokens.*exceed/i.test(String(`${error.body || ""} ${error.message || ""}`))) {
            if (contextRetries < 3 && !entry.stopped && !state.failure) {
              contextRetries += 1;
              contextBudget = Math.max(40_000, Math.round(contextBudget * 0.55));
              const changed = compactDeepseekContext(messages, runStart, contextBudget, 2);
              if (!changed) maxTokensCap = DEEPSEEK_CHAT_MAX_TOKENS; // запрос и так короток — значит, дело в запасе вывода
              log(`задача ${job.id}: DeepSeek упёрся в контекст — сжимаю до ${contextBudget} знаков (попытка ${contextRetries})`);
              report.send({ type: "progress", phase: "сжимает контекст", body: "" });
              state.partial = "";
              state.text = "";
              continue;
            }
          }
          // Модель без вызовов инструментов (на tools DeepSeek Reasoner отвечает 400) — отвечаем текстом, разговор не рвём.
          if (toolsOn && error.status === 400 && /tool|function/i.test(String(error.body || ""))) {
            toolsOn = false;
            messages[0] = { role: "system", content: deepseekSystem(job, DEEPSEEK_TOOLS.unsupported) };
            log(`задача ${job.id}: ${model} без вызовов инструментов — продолжаю без них`);
            rounds -= 1;
            continue roundsLoop;
          }
          if (attempt < DEEPSEEK_RETRIES && deepseekTransient(error) && !entry.stopped && !state.failure) {
            const wait = DEEPSEEK_RETRY_DELAY_MS * (attempt + 1);
            const detail = [error.message || error, error.cause?.code || error.cause?.message].filter(Boolean).join(" / ");
            log(`задача ${job.id}: DeepSeek оборвал ответ (${detail}) — повтор ${attempt + 1}/${DEEPSEEK_RETRIES} через ${wait} мс`);
            report.send({ type: "progress", phase: "повторяет запрос", body: "" });
            state.partial = "";
            state.text = "";
            await sleep(wait);
            continue;
          }
          if (deepseekTransient(error) && !entry.stopped && !state.failure && !error.status) throw new Error(deepseekNetworkText(error));
          throw error;
        }
      }
      if (turn.usage) {
        const u = turn.usage;
        totals.input += Number(u.prompt_tokens) || 0;
        totals.cached += Number(u.prompt_cache_hit_tokens) || 0;
        totals.output += Number(u.completion_tokens) || 0;
        totals.thinking += Number(u.completion_tokens_details?.reasoning_tokens) || 0;
        totals.context = Number(u.prompt_tokens) || totals.context; // контекст — размер последнего запроса
      }
      if (state.failure) break; // ошибка остановила ответ во время вызова инструмента
      if (!turn.toolCalls.length) {
        const chunk = String(turn.text || "");
        const combined = answerPrefix + chunk;
        if (turn.finish === "length") {
          // Ответ оборван лимитом вывода: продолжаем с того же места (или просим короче, если лимит съело рассуждение),
          // вместо того чтобы отдавать человеку пустую строку как успешный ответ.
          if (continuations < DEEPSEEK_CONTINUATIONS) {
            const partial = combined.trim();
            if (partial) {
              answerPrefix = combined;
              messages.push({ role: "assistant", content: partial });
              messages.push({ role: "user", content: "Ответ оборвался по лимиту вывода. Продолжи его с того места, где он остановился: без повторения уже написанного и без вступления." });
            } else {
              const lastMessage = messages[messages.length - 1];
              const hint = "Ответ оборвался по лимиту вывода до начала текста. Дай ответ короче и по существу.";
              if (lastMessage?.role === "user") lastMessage.content = `${lastMessage.content}\n\n[${hint}]`;
              else messages.push({ role: "user", content: hint });
            }
            continuations += 1;
            report.send({ type: "progress", phase: partial ? "продолжает ответ" : "пишет короче" });
            continue;
          }
          state.text = combined.trim();
          if (state.text) {
            report.send({ type: "progress", phase: "ответ обрезан по лимиту" });
            break;
          }
          state.failure = "DeepSeek не смог написать ответ: весь лимит вывода ушёл на рассуждение. Попробуйте ещё раз или выберите «Обычно» вместо «Тщательно».";
          break;
        }
        state.text = combined.trim();
        if (!state.text) {
          state.failure = "DeepSeek вернул пустой ответ — попробуйте ещё раз.";
          break;
        }
        break;
      }
      if (String(turn.text || "").trim()) addStep(state, { kind: "text", text: clip(turn.text.trim(), MAX_STEP_TEXT) }, report);
      state.partial = "";
      for (const [i, call] of turn.toolCalls.entries()) call.id ||= `call_${rounds}_${i}`;
      // По протоколу OpenAI сообщение ассистента с вызовами идёт перед их результатами — иначе API отвергнет запрос.
      // Пустой content при вызовах не передаём: часть API такой текст отвергает.
      messages.push({ role: "assistant", ...(turn.text ? { content: turn.text } : {}),
        tool_calls: turn.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" } })) });
      if (entry.stopped || state.failure) break;
      // Вызовы одного ответа независимы: три чтения документа не должны ждать друг друга. Параллельно пускаем только
      // чтение (MCP помечает его readOnlyHint): две правки одного материала, наоборот, лучше делать по очереди, иначе
      // вторая пришла бы со старым base_updated_at. Спрашивающие инструменты тоже по очереди — их ответ меняет ход
      // разговора. Результаты кладём в messages в исходном порядке вызовов: API этого требует.
      const oneByOne = turn.toolCalls.some((call) => call.name === "ask_user" || call.name === "request_permission")
        || !turn.toolCalls.every((call) => readOnly.has(call.name));
      const runCall = async (call) => {
        const name = toolLabel(call.name);
        let args = {};
        try { args = call.arguments ? JSON.parse(call.arguments) : {}; } catch { /* параметры не JSON — скажет сам инструмент */ }
        const step = addStep(state, { kind: "tool", name, hint: hintOf(name, args), input: clip(call.arguments || "", MAX_STEP_INPUT), at: Date.now() }, report, entry);
        report.send({ type: "progress", phase: HINTS[name]?.toLowerCase() || "работает", body: "" });
        let output = "";
        let failed = false;
        try {
          const owner = owners.get(call.name);
          if (!owner) throw new Error(`инструмент ${name} в этом запуске не подключён`);
          const result = await owner.server.call(owner.tool, args);
          output = mcpResultText(result);
          failed = Boolean(result?.isError);
          if (!failed && owner.server.name === "shar" && owner.tool === "tool_search") {
            // Схемы найденного показываем модели уже на следующем раунде. Серверный поиск проверил права ключа;
            // полный каталог держим только внутри ноды и не посылаем модели без нужды. Повторную схему не добавляем:
            // два поиска в одном ответе могут найти один и тот же инструмент.
            const found = result?.structuredContent?.tools || [];
            for (const item of found) {
              const schema = allTools.get(item.name);
              if (schema && !tools.some((tool) => tool.function.name === item.name)) tools.push(schema);
            }
          }
        } catch (error) {
          // Ошибку инструмента модель должна увидеть и поправиться (как у CLI), а не получить оборванный ответ.
          output = `Не получилось: ${error?.message || error}`;
          failed = true;
        }
        if (step) {
          step.output = clip(output, MAX_STEP_OUTPUT);
          step.is_error = failed;
          step.ms = Date.now() - step.at;
          delete step.at;
        }
        report.send({ type: "progress", steps: state.steps, phase: "думает" });
        return { call, output };
      };
      const done = [];
      if (oneByOne) {
        for (const call of turn.toolCalls) {
          if (entry.stopped || state.failure) break;
          done.push(await runCall(call));
        }
      } else {
        done.push(...await Promise.all(turn.toolCalls.map(runCall)));
      }
      for (const { call, output } of done) {
        messages.push({ role: "tool", tool_call_id: call.id, content: clip(output || "(пусто)", DEEPSEEK_TOOL_CHARS) });
      }
    }
    state.contextTokens = totals.context;
    state.work = { input_tokens: totals.input, cached_input_tokens: totals.cached, output_tokens: totals.output,
      thinking_tokens: totals.thinking, context_tokens: totals.context, duration_ms: Date.now() - startedAt, turns: rounds,
      setup_ms: setupMs, initial_tools: allTools.size };
    // Разговор продолжается: храним текст обеих сторон, включая неудачные ходы и остановку. Иначе «Продолжай» после
    // ошибки не видит вопроса и уходит в старую переписку.
    saveDeepseekTurn(dirs, job.threadId, history, prompt, state.failure || state.text || (entry.stopped ? "Остановлено человеком." : ""));
    return state;
  } catch (error) {
    const stopped = entry.stopped || error?.name === "AbortError";
    // Отмена и таймаут уже объяснены в state — причину не подменяем, но ход в историю пишем.
    if (state.failure || stopped) {
      saveDeepseekTurn(dirs, job.threadId, history, prompt, state.failure || state.text || (stopped ? "Остановлено человеком." : "Запрос прерван."));
      return state;
    }
    saveDeepseekTurn(dirs, job.threadId, history, prompt, `Ошибка: ${String(error?.message || error).slice(0, 500)}`);
    throw error;
  } finally {
    clearTimeout(timer);
    for (const server of servers) {
      try { server.close?.(); } catch { /* уже закрыт */ }
    }
  }
}

// ── вход в подписки ──────────────────────────────────────────────────────────

const logins = new Map(); // `${user}:${provider}` → { child, done }
const CLI_URL = /https:\/\/[^\s"'<>\x1b]+/;
const USER_CODE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/;

function kimiCredentials(dirs) {
  const folder = path.join(dirs.kimiHome, "credentials");
  try {
    return fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => path.join(folder, entry.name));
  } catch {
    return [];
  }
}

async function accountOf(provider, dirs) {
  const env = userEnv(dirs);
  if (provider === "claude") {
    const res = await exec(CLI.claude, ["auth", "status"], { env, cwd: dirs.work }, 30_000);
    const text = stripAnsi(res.out);
    try {
      const data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      return { loggedIn: Boolean(data.loggedIn), account: String(data.email || data.orgName || data.authMethod || "") };
    } catch {
      return { loggedIn: res.code === 0 && !/not logged in|please log in/i.test(text), account: "" };
    }
  }
  if (provider === "kimi") {
    // У Kimi нет login status: наличие OAuth-файла проверяем без чтения самого токена.
    return { loggedIn: kimiCredentials(dirs).length > 0, account: "" };
  }
  const res = await exec(CLI.codex, ["login", "status"], { env, cwd: dirs.work }, 30_000);
  const text = stripAnsi(res.out).trim();
  const ok = res.code === 0 && !/not logged in/i.test(text);
  return { loggedIn: ok, account: ok ? text.split("\n")[0].slice(0, 120) : "" };
}

async function kimiModels(dirs) {
  const cwd = path.join(dirs.work, ".shar-kimi", "catalog");
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const child = run(CLI.kimi, ["acp"], { cwd, env: { ...userEnv(dirs), KIMI_CODE_TRUST_WORKSPACE: "1" } });
  const pending = new Map();
  let nextId = 0;
  let buffer = "";
  const timer = setTimeout(() => child.kill(), 30_000);
  const closed = new Promise((resolve) => child.once("close", resolve));
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || "Kimi вернул ошибку"));
      else waiter.resolve(message.result || {});
    }
  });
  child.on("close", () => {
    for (const item of pending.values()) item.reject(new Error("Kimi завершил процесс"));
    pending.clear();
  });
  let sessionId = "";
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const session = await request("session/new", { cwd, mcpServers: [] });
    sessionId = session.sessionId || "";
    const option = (session.configOptions || []).find((item) => item.id === "model");
    return (option?.options || []).map((item) => ({ id: String(item.value), label: String(item.name || item.value) }));
  } finally {
    if (sessionId) {
      try { await Promise.race([request("session/delete", { sessionId }), sleep(2000)]); } catch { /* каталог уже закрывается */ }
    }
    clearTimeout(timer);
    try { child.stdin.end(); } catch { /* процесс уже завершился */ }
    await Promise.race([closed, sleep(2000)]);
    if (child.exitCode === null) child.kill();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

/** Какие модели доступны подписке человека — у самого провайдера, а не выдуманный список.
 *  Claude: /v1/models с его токеном подписки (OAuth); GPT: каталог Codex (`codex debug models`, видимые). */
async function modelsOf(provider, dirs) {
  try {
    if (provider === "claude") {
      const creds = JSON.parse(fs.readFileSync(path.join(dirs.home, ".claude", ".credentials.json"), "utf8"));
      const token = creds?.claudeAiOauth?.accessToken;
      if (!token) return [];
      const res = await fetch("https://api.anthropic.com/v1/models?limit=100", {
        headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return (data.data || []).map((m) => ({ id: String(m.id), label: String(m.display_name || m.id).replace(/^Claude\s+/, "") }));
    }
    if (provider === "kimi") return await kimiModels(dirs);
    if (provider === "codex") {
      const res = await exec(CLI.codex, ["debug", "models"], { env: userEnv(dirs), cwd: dirs.work }, 30_000);
      const data = JSON.parse(stripAnsi(res.out).slice(stripAnsi(res.out).indexOf("{")));
      return (data.models || []).filter((m) => m.visibility === "list").map((m) => ({ id: String(m.slug), label: String(m.display_name || m.slug) }));
    }
  } catch (error) {
    log(`модели ${provider}: ${error.message || error}`);
  }
  return [];
}

/** Проверка: вошёл ли человек и какие модели ему доступны (Шар просит после входа и раз в несколько часов). */
async function checkJob(job) {
  const dirs = userDirs(job.userId);
  const acc = await accountOf(job.provider, dirs);
  const models = acc.loggedIn ? await modelsOf(job.provider, dirs) : [];
  // Окна подписки: сначала тем же запросом, что и /usage самого CLI (без траты лимита, у всех трёх провайдеров);
  // не вышло (токен истёк, ответ не узнан) — у Claude прежний способ, пробным запросом к Haiku.
  let limits = null;
  if (acc.loggedIn && job.limits) {
    limits = await usageLimits(job.provider, dirs).catch((error) => { log(`лимиты ${job.provider}: ${error.message || error}`); return null; });
    if (!limits?.length && job.provider === "claude") limits = await claudeLimits(dirs, job.model);
  }
  await reporter(job).send({ type: "account", loggedIn: acc.loggedIn, account: acc.account, models, ...(limits ? { limits } : {}) });
}

// ── окна подписки: прямой вопрос провайдеру (как /usage и /status в самих CLI) ──────────────────────────────
// Токен берём из входа CLI в каталоге человека и только читаем: обновлять его за спиной CLI нельзя — refresh-токены
// одноразовые, и CLI выбило бы из подписки. Истёк — ответа нет, CLI обновит токен на следующем запуске.

const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const epochSec = (v) => {
  if (typeof v === "number") return v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
  const t = Date.parse(String(v || ""));
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
};
const expired = (v) => { const at = epochSec(v); return at > 0 && at <= Date.now() / 1000 + 30; };
const windowKey = (minutes) => (minutes <= 360 ? "five_hour" : minutes <= 8 * 1440 ? "seven_day" : "month");
const limitOf = (type, used, resetsAt, family) => ({
  type, used: Math.max(0, Math.min(100, Math.round(Number(used) || 0))), resetsAt: epochSec(resetsAt), status: "", overage: false,
  ...(family ? { family } : {}),
});

async function getJson(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${new URL(url).host}: ${res.status}`);
  return res.json();
}

/** Окна подписки провайдера в форме лимитов Шара: [{type: five_hour|seven_day|seven_day_opus|…|month, used, resetsAt}]. */
async function usageLimits(provider, dirs) {
  if (provider === "claude") {
    const o = readJsonFile(path.join(dirs.home, ".claude", ".credentials.json"))?.claudeAiOauth;
    if (!o?.accessToken || expired(o.expiresAt)) return null;
    const v = await getJson("https://api.anthropic.com/api/oauth/usage", { Authorization: `Bearer ${o.accessToken}`, "anthropic-beta": "oauth-2025-04-20" });
    return ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"]
      .filter((k) => typeof v?.[k]?.utilization === "number")
      .map((k) => limitOf(k, v[k].utilization, v[k].resets_at, k.startsWith("seven_day_") ? k.slice(10) : ""));
  }
  if (provider === "codex") {
    const t = readJsonFile(path.join(dirs.codexHome, "auth.json"))?.tokens;
    if (!t?.access_token) return null;
    const v = await getJson("https://chatgpt.com/backend-api/wham/usage", { Authorization: `Bearer ${t.access_token}`, "ChatGPT-Account-Id": String(t.account_id || ""), "User-Agent": "codex_cli_rs" });
    return ["primary_window", "secondary_window"].map((w) => v?.rate_limit?.[w]).filter((x) => typeof x?.used_percent === "number")
      .map((x, i) => limitOf(x.limit_window_seconds ? windowKey(x.limit_window_seconds / 60) : i ? "seven_day" : "five_hour", x.used_percent, x.reset_at));
  }
  if (provider === "kimi") {
    const c = readJsonFile(path.join(dirs.kimiHome, "credentials", "kimi-code.json")) || readJsonFile(path.join(dirs.home, ".kimi", "credentials", "kimi-code.json"));
    if (!c?.access_token || expired(c.expires_at)) return null;
    const v = await getJson("https://api.kimi.com/coding/v1/usages", { Authorization: `Bearer ${c.access_token}` });
    const out = [];
    for (const [src, key] of [["limit_5h", "five_hour"], ["limit_month_total", "month"]]) {
      const u = v?.usages?.[src];
      if (typeof u?.used_ratio === "number") out.push(limitOf(key, u.used_ratio * 100, u.reset_time));
    }
    if (out.length) return out;
    // Прежняя форма ответа: limits[] с окном и {limit, used | remaining, resetTime}.
    for (const l of v?.limits || []) {
      const d = l.detail && typeof l.detail === "object" ? l.detail : l;
      const limit = Number(d.limit);
      const used = d.used != null ? Number(d.used) : limit - Number(d.remaining);
      if (!(limit > 0) || !Number.isFinite(used)) continue;
      const n = Number(l.window?.duration) || 0;
      const unit = String(l.window?.timeUnit || "");
      const minutes = unit.includes("HOUR") ? n * 60 : unit.includes("DAY") ? n * 1440 : unit.includes("SECOND") ? n / 60 : n;
      out.push(limitOf(minutes ? windowKey(minutes) : "five_hour", (used / limit) * 100, d.resetTime || d.reset_time || d.resetAt));
    }
    return out;
  }
  return null;
}

/**
 * Лимиты подписки Claude по кнопке «Проверить». Отдельного публичного способа узнать их нет — Claude Code присылает
 * rate_limit_event в ответ на любой запрос. Поэтому — самый дешёвый запрос: Haiku, одно слово, без инструментов и MCP.
 */
async function claudeLimits(dirs, model = "") {
  // Модель — выбранная в чате (у Opus и Sonnet недельные окна разные); не задана — самая дешёвая, Haiku.
  const asked = /^[A-Za-z0-9._:/-]{1,58}$/.test(model) ? model : "haiku";
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--input-format", "text", "--model", asked,
    "--setting-sources", "project", "--tools", "", "--disable-slash-commands", "--strict-mcp-config", "--max-turns", "1"];
  const { out } = await exec(CLI.claude, args, { env: userEnv(dirs), cwd: dirs.work, stdin: "Ответь одним словом: ок" }, 90_000);
  const limits = {};
  for (const line of out.split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    try {
      const info = JSON.parse(line).rate_limit_info;
      if (!info) continue;
      limits[info.rateLimitType || "five_hour"] = {
        type: String(info.rateLimitType || "five_hour"), used: Math.round((Number(info.utilization) || 0) * 100),
        resetsAt: Number(info.resetsAt) || 0, status: String(info.status || ""), overage: Boolean(info.isUsingOverage),
        family: modelFamily(asked),
      };
    } catch { /* строка не JSON */ }
  }
  return Object.values(limits);
}

async function loginJob(job) {
  const dirs = userDirs(job.userId);
  const report = reporter(job);
  const key = `${job.userId}:${job.provider}`;
  logins.get(key)?.child?.kill();
  if (SHARED_HOME) {
    // Разработка: вход общий с этой машиной — просто проверяем, что он есть.
    const acc = await accountOf(job.provider, dirs);
    return report.send(acc.loggedIn ? { type: "login", state: "done", account: acc.account, models: await modelsOf(job.provider, dirs) }
      : { type: "login", state: "failed", message: "На машине разработчика войдите в CLI вручную" });
  }
  const args = job.provider === "claude" ? ["auth", "login"] : job.provider === "codex" ? ["login", "--device-auth"] : ["login"];
  const child = run(CLI[job.provider], args, { env: { ...userEnv(dirs), BROWSER: "true" }, cwd: dirs.work, pty: true });
  const session = { child, url: "", code: "", buffer: "" };
  logins.set(key, session);
  const timer = setTimeout(() => { child.kill(); report.send({ type: "login", state: "failed", message: "Время входа вышло (10 минут) — нажмите «Войти» ещё раз" }); }, LOGIN_TIMEOUT_MS);
  const onData = (chunk) => {
    session.buffer = `${session.buffer}${stripAnsi(chunk.toString("utf8"))}`.slice(-6000);
    const url = session.buffer.match(CLI_URL)?.[0]?.replace(/[).,]+$/, "");
    const code = ["codex", "kimi"].includes(job.provider) ? session.buffer.match(USER_CODE)?.[1] || "" : "";
    if ((url && url !== session.url) || (code && code !== session.code)) {
      session.url = url || session.url;
      session.code = code || session.code;
      report.send({ type: "login", state: "waiting", url: session.url, code: session.code, needsCode: job.provider === "claude",
                    message: job.provider === "claude" ? "Откройте ссылку, подтвердите вход и вставьте код со страницы" : "Откройте ссылку и введите код" });
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", async () => {
    clearTimeout(timer);
    if (logins.get(key) === session) logins.delete(key);
    if (session.cancelled) return;
    report.send({ type: "login", state: "verifying", message: "Проверяю вход…" });
    const acc = await accountOf(job.provider, dirs);
    await report.send(acc.loggedIn ? { type: "login", state: "done", account: acc.account, models: await modelsOf(job.provider, dirs) }
      : { type: "login", state: "failed", message: "Вход не завершён — нажмите «Войти» ещё раз и подтвердите его в браузере" });
  });
}

function loginCode(job) {
  const session = logins.get(`${job.userId}:${job.provider}`);
  if (session?.child?.stdin?.writable) session.child.stdin.write(`${String(job.code).trim()}\r`);
}

function loginCancel(job) {
  const session = logins.get(`${job.userId}:${job.provider}`);
  if (session) { session.cancelled = true; session.child.kill(); }
  return reporter(job).send({ type: "done" });
}

async function logoutJob(job) {
  const dirs = userDirs(job.userId);
  const report = reporter(job);
  if (!SHARED_HOME) {
    if (job.provider === "claude") await exec(CLI.claude, ["auth", "logout"], { env: userEnv(dirs), cwd: dirs.work });
    if (job.provider === "codex") await exec(CLI.codex, ["logout"], { env: userEnv(dirs), cwd: dirs.work });
    // Kimi предлагает /logout только в интерактивном интерфейсе; в изолированном каталоге удаляем его OAuth-файлы.
    if (job.provider === "kimi") for (const file of kimiCredentials(dirs)) fs.rmSync(file, { force: true });
  }
  await report.send({ type: "done" });
}

// ── главный цикл ─────────────────────────────────────────────────────────────

let clis = {};

function handleJob(job) {
  log(`задача ${job.id}: ${job.kind} ${job.provider} (человек ${job.userId})`);
  const work = job.kind === "run" ? runJob(job)
    : job.kind === "login" ? loginJob(job)
      : job.kind === "login_code" ? Promise.resolve(loginCode(job))
        : job.kind === "login_cancel" ? loginCancel(job)
          : job.kind === "logout" ? logoutJob(job)
            : job.kind === "check" ? checkJob(job)
            : Promise.resolve();
  work.catch((error) => log(`задача ${job.id}: ${error.message || error}`));
}

async function main() {
  fs.mkdirSync(path.join(ROOT, "users"), { recursive: true, mode: 0o700 });
  clis = await detectClis();
  log(`нода Шара ${VERSION}: ${SHAR_URL}, CLI: ${Object.entries(clis).map(([k, v]) => `${k} ${v}`).join(", ") || "нет"}`);
  setInterval(async () => { clis = await detectClis(); }, 10 * 60_000).unref();
  let failures = 0;
  for (;;) {
    try {
      const slots = Math.max(0, PARALLEL - running.size);
      const res = await shar("/api/core/node/poll", { version: VERSION, host: os.hostname(), clis: { ...clis, ...(browser ? { browser: "obscura" } : {}) }, running: [...running.keys()], slots, caps: WARM ? ["warm"] : [], wait: slots > 0 }, 45_000);
      failures = 0;
      // Самообновление: Шар раздаёт новую версию агента ноды. В простое выходим — systemd перезапускает службу,
      // и она перед стартом забирает свежий файл с Шара (ExecStartPre в install.sh). На машине разработчика не нужно.
      if (res.agent && OWN_HASH && res.agent !== OWN_HASH && !running.size && !SHARED_HOME) {
        log("на Шаре новая версия агента ноды — перезапускаюсь за ней");
        process.exit(0);
      }
      for (const id of res.cancel || []) running.get(String(id))?.stop();
      for (const job of res.jobs || []) handleJob(job);
      if (running.size >= PARALLEL) await sleep(2000);
    } catch (error) {
      failures += 1;
      log(`Шар недоступен: ${error.message || error}`);
      if (error.status === 401) await sleep(60_000);
      await sleep(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)));
    }
  }
}

if (process.env.SHAR_NODE_TEST !== "1") main();

export { runDeepSeek, deepseekSystem, deepseekFirstTools, compactDeepseekContext, codexTextEvent, codexSessionContext, mcpStdioServer };
