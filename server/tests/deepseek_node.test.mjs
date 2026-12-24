import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("DeepSeek gets all Shar tools at once and reuses the catalog", async () => {
  const requests = [];
  const calls = [];
  const catalog = ["tool_search", "batch", "ask_user", "request_permission", "list_items", "read_item", "tasks_list",
    "files_list", "calendar_list", "special_tool", ...Array.from({ length: 82 }, (_, i) => `unused_${i}`)]
    .map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } }));
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      const parts = [];
      req.on("data", (part) => { parts.push(part); });
      req.on("end", () => resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))));
    });
    if (req.url === "/api/mcp") {
      requests.push(body.method);
      const result = body.method === "tools/list" ? { tools: catalog }
        : body.method === "tools/call" ? body.params.name === "tool_search"
          ? { content: [{ type: "text", text: JSON.stringify({ tools: [{ name: "special_tool" }] }) }],
              structuredContent: { tools: [{ name: "special_tool" }] } }
          : { content: [{ type: "text", text: "found" }] } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    calls.push(body.tools?.map((t) => t.function.name) || []);
    const turn = calls.length;
    const delta = turn === 1 ? { tool_calls: [{ index: 0, id: "search", function: { name: "tool_search", arguments: '{"query":"special"}' } }] }
      : turn === 2 ? { tool_calls: [{ index: 0, id: "action", function: { name: "special_tool", arguments: "{}" } }] }
      : { content: "Готово" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn < 3 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "shar-deepseek-test-"));
  process.env.SHAR_NODE_TEST = "1";
  process.env.SHAR_URL = url;
  process.env.SHAR_NODE_TOKEN = "test";
  process.env.SHAR_DEEPSEEK_API = url;
  try {
    const { runDeepSeek } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const job = { id: "1", userId: "u", threadId: "t1", model: "deepseek-chat", apiKey: "test", prompt: "Сделай дело",
      mcp: { url: `${url}/api/mcp`, token: "test" } };
    const report = { send: () => undefined };
    const first = await runDeepSeek(job, { base: temp }, "", report, { stopped: false, child: null });
    assert.equal(first.text, "Готово");
    assert.equal(first.failure, "");
    assert.equal(calls[0].length, catalog.length);
    assert.ok(calls[0].includes("special_tool"));
    assert.ok(calls[0].includes("unused_0"));
    assert.ok(calls[1].includes("special_tool"));
    assert.ok(requests.includes("tools/list"));
    assert.ok(requests.includes("tools/call"));
    const before = requests.length;
    const second = await runDeepSeek({ ...job, id: "2", threadId: "t2" }, { base: temp }, "", report, { stopped: false, child: null });
    assert.equal(second.text, "Готово");
    assert.equal(requests.length, before); // второй ход не делает initialize и tools/list
  } finally {
    server.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("DeepSeek stdio MCP: браузер и npm-серверы дают инструменты и ответы", async () => {
  const { writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "shar-mcp-stdio-"));
  const fake = path.join(dir, "fake-mcp.mjs");
  writeFileSync(fake, `
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    rl.on("line", (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } } });
      else if (msg.method === "tools/list") send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "web_search", description: "Ищет в интернете", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] } });
      else if (msg.method === "tools/call") send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "найдено: " + (msg.params.arguments.query || "") }] } });
      else if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
    });
  `);
  process.env.SHAR_NODE_TEST = "1";
  try {
    const { mcpStdioServer } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const server = mcpStdioServer("browser", process.execPath, [fake], {});
    await server.open();
    const tools = await server.tools();
    assert.equal(tools[0].name, "web_search");
    const result = await server.call("web_search", { query: "туры Карелия" });
    assert.match(result.content[0].text, /туры Карелия/);
    server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DeepSeek compacts old tool results during a long multi-page tool loop", async () => {
  const page = "строка;".repeat(8000); // ~56 000 знаков — как большая страница таблицы
  const seen = [];
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      const parts = [];
      req.on("data", (part) => { parts.push(part); });
      req.on("end", () => resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))));
    });
    if (req.url === "/api/mcp") {
      const result = body.method === "tools/list"
        ? { tools: [{ name: "read_item", description: "read", inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true } }] }
        : body.method === "tools/call" ? { content: [{ type: "text", text: page }] } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    seen.push(body);
    const turn = seen.length;
    const delta = turn <= 4
      ? { tool_calls: [{ index: 0, id: `p${turn}`, function: { name: "read_item", arguments: JSON.stringify({ offset: turn * 100 }) } }] }
      : { content: "Готово" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn <= 4 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "shar-deepseek-loop-"));
  const prev = { SHAR_URL: process.env.SHAR_URL, SHAR_DEEPSEEK_API: process.env.SHAR_DEEPSEEK_API, SHAR_DEEPSEEK_CONTEXT_CHARS: process.env.SHAR_DEEPSEEK_CONTEXT_CHARS };
  process.env.SHAR_NODE_TEST = "1";
  process.env.SHAR_URL = url;
  process.env.SHAR_NODE_TOKEN = "test";
  process.env.SHAR_DEEPSEEK_API = url;
  process.env.SHAR_DEEPSEEK_CONTEXT_CHARS = "70000";
  try {
    const { runDeepSeek } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const job = { id: "loop1", userId: "u", threadId: "loop-t1", model: "deepseek-chat", apiKey: "test", prompt: "обойди всю таблицу",
      mcp: { url: `${url}/api/mcp`, token: "test" } };
    const state = await runDeepSeek(job, { base: temp }, "", { send: () => undefined }, { stopped: false, child: null });
    assert.equal(state.text, "Готово");
    assert.equal(state.failure, "");
    const last = seen[seen.length - 1].messages;
    const toolMessages = last.filter((m) => m.role === "tool");
    assert.equal(toolMessages.length, 4);
    assert.match(toolMessages[0].content, /^\[результат read_item скрыт/);
    assert.equal(toolMessages[3].content, page, "последняя страница остаётся в контексте целиком");
    assert.ok(JSON.stringify(last).length < 130_000, "старые страницы не тащатся в каждый запрос");
  } finally {
    server.close();
    rmSync(temp, { recursive: true, force: true });
    for (const [key, value] of Object.entries(prev)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("DeepSeek gets full large tool results and compacts old context instead of cutting JSON", async () => {
  const { compactDeepseekContext, deepseekFirstTools } = await import("../app/modules/core_agents/kit/shar-node.mjs");
  // Рабочие виды «таблица» и «файл» сразу дают инструменты правки, без отдельного tool_search.
  const tools = deepseekFirstTools({ workKinds: ["table", "file"] });
  assert.ok(tools.has("update_table") && tools.has("create_table"));
  assert.ok(tools.has("file_read") && tools.has("file_edit"));
  // Поиск туров по vs-travel.ru доступен сразу, как и остальным моделям.
  assert.ok(tools.has("tours_search") && tools.has("tours_overview") && tools.has("tour_get") && tools.has("tours_directions"));
  // 1) Компакт: старые результаты сворачиваются, свежие целы, пары tool_call_id → tool не разорваны.
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "старый вопрос" },
    { role: "assistant", content: "старый ответ" },
    { role: "user", content: "новый вопрос" },
  ];
  const runStart = messages.length;
  for (let i = 1; i <= 5; i += 1) {
    messages.push({ role: "assistant", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_item", arguments: JSON.stringify({ offset: i }) } }] });
    messages.push({ role: "tool", tool_call_id: `c${i}`, content: `${i}:` + "x".repeat(50_000) });
  }
  assert.equal(compactDeepseekContext(messages, runStart, 120_000, 2), true);
  const total = messages.reduce((n, m) => n + String(m.content || "").length, 0);
  assert.ok(total <= 120_000, `контекст ужат до бюджета (${total})`);
  assert.ok(messages[messages.length - 1].content.length > 50_000, "свежий результат инструмента остался целым");
  assert.match(messages[5].content, /^\[результат read_item скрыт/);
  assert.equal(messages[5].tool_call_id, "c1");
  // 2) Живой прогон: MCP отдаёт 60 000 знаков — модель получает их целиком (раньше нода резала на 40 000).
  const big = "строка таблицы;".repeat(4300);
  const seen = [];
  const bigServer = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      // Копим байты, а не строки: иначе многобайтовая кириллица на стыке кусков портится (U+FFFD) и длина запроса влияет на тест.
      const parts = [];
      req.on("data", (part) => { parts.push(part); });
      req.on("end", () => resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))));
    });
    if (req.url === "/api/mcp") {
      const result = body.method === "tools/list"
        ? { tools: [{ name: "read_item", description: "read", inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true } }] }
        : body.method === "tools/call" ? { content: [{ type: "text", text: big }] } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    seen.push(body);
    const turn = seen.length;
    const delta = turn === 1
      ? { tool_calls: [{ index: 0, id: "r1", function: { name: "read_item", arguments: "{}" } }] }
      : { content: "Готово" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => bigServer.listen(0, "127.0.0.1", resolve));
  const bigUrl = `http://127.0.0.1:${bigServer.address().port}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "shar-deepseek-big-"));
  const env = { SHAR_URL: process.env.SHAR_URL, SHAR_DEEPSEEK_API: process.env.SHAR_DEEPSEEK_API };
  process.env.SHAR_NODE_TEST = "1";
  process.env.SHAR_URL = bigUrl;
  process.env.SHAR_NODE_TOKEN = "test";
  process.env.SHAR_DEEPSEEK_API = bigUrl;
  try {
    const { runDeepSeek } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const job = { id: "big1", userId: "u", threadId: "big-t1", model: "deepseek-chat", apiKey: "test", prompt: "прочитай таблицу",
      mcp: { url: `${bigUrl}/api/mcp`, token: "test" } };
    const state = await runDeepSeek(job, { base: temp }, "", { send: () => undefined }, { stopped: false, child: null });
    assert.equal(state.text, "Готово");
    assert.equal(state.failure, "");
    const toolMessage = seen[1].messages.find((m) => m.role === "tool");
    assert.equal(toolMessage.content, big, "результат инструмента дошёл до модели целиком");
  } finally {
    bigServer.close();
    rmSync(temp, { recursive: true, force: true });
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("DeepSeek keeps going after identical repeated tool calls", async () => {
  const seen = [], calls = [];
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      const parts = [];
      req.on("data", (part) => { parts.push(part); });
      req.on("end", () => resolve(JSON.parse(Buffer.concat(parts).toString("utf8"))));
    });
    if (req.url === "/api/mcp") {
      if (body.method === "tools/call") calls.push(body.params);
      const result = body.method === "tools/list"
        ? { tools: [{ name: "read_item", description: "read", inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true } }] }
        : body.method === "tools/call" ? { content: [{ type: "text", text: "один и тот же документ" }] } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      return;
    }
    seen.push(body);
    const turn = seen.length;
    const delta = turn <= 5
      ? { tool_calls: [{ index: 0, id: `same-${turn}`, function: { name: "read_item", arguments: '{"id":"doc1"}' } }] }
      : { content: "Готово" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: turn <= 5 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "shar-deepseek-repeat-"));
  const env = { SHAR_URL: process.env.SHAR_URL, SHAR_DEEPSEEK_API: process.env.SHAR_DEEPSEEK_API };
  process.env.SHAR_NODE_TEST = "1";
  process.env.SHAR_URL = url;
  process.env.SHAR_NODE_TOKEN = "test";
  process.env.SHAR_DEEPSEEK_API = url;
  try {
    const { runDeepSeek } = await import("../app/modules/core_agents/kit/shar-node.mjs");
    const job = { id: "rep1", userId: "u", threadId: "rep-t1", model: "deepseek-chat", apiKey: "test", prompt: "прочитай документ",
      mcp: { url: `${url}/api/mcp`, token: "test" } };
    const state = await runDeepSeek(job, { base: temp }, "", { send: () => undefined }, { stopped: false, child: null });
    assert.equal(state.text, "Готово");
    assert.equal(state.failure, "");
    assert.equal(seen.length, 6, "пять одинаковых вызовов и финальный ответ — без остановки на четвёртом");
    assert.equal(calls.length, 5);
    assert.equal(state.steps.filter((s) => s.kind === "tool" && s.name === "read_item").length, 5);
  } finally {
    server.close();
    rmSync(temp, { recursive: true, force: true });
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
