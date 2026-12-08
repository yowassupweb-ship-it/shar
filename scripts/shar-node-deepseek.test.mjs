// Проверки DeepSeek-раннера ноды: порядок системного промпта (кэш префикса), предел ответа и параллельные
// вызовы инструментов. Сеть подменена: API DeepSeek и MCP Шара — локальные HTTP-заглушки, поэтому тест не ходит
// наружу и не требует ключа.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Модуль ноды на импорте требует адрес Шара и токен, а main() запускает только без SHAR_NODE_TEST.
process.env.SHAR_NODE_TEST = '1';
process.env.SHAR_URL = 'http://127.0.0.1:1';
process.env.SHAR_NODE_TOKEN = 'test-token';

// ── заглушки ─────────────────────────────────────────────────────────────────

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end('data: [DONE]\n\n');
}

/** Ответ OpenAI-совместимого API: текст и usage. */
function textStream(res, text) {
  sse(res, [
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4 } },
  ]);
}

/** Ответ с двумя вызовами инструментов в одном раунде. */
function callsStream(res) {
  sse(res, [
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call_a', type: 'function', function: { name: 'read_item', arguments: '{"id":"1"}' } },
      { index: 1, id: 'call_b', type: 'function', function: { name: 'tasks_list', arguments: '{}' } },
    ] }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);
}

// ── системный промпт ────────────────────────────────────────────────────────

test('DeepSeek: схемы правки подгружаются сразу только для запрошенного вида', async () => {
  const { deepseekFirstTools } = await import('../server/app/modules/core_agents/kit/shar-node.mjs');
  const ordinary = deepseekFirstTools({ workKinds: [] });
  assert.ok(ordinary.has('read_item'));
  assert.ok(!ordinary.has('edit_document'));
  const focused = deepseekFirstTools({ workKinds: ['document', 'task'] });
  assert.ok(focused.has('edit_document') && focused.has('update_document'));
  assert.ok(focused.has('task_read') && focused.has('task_edit'));
  assert.ok(!focused.has('edit_note'));
});

test('DeepSeek: устойчивые правила первыми, время и память — хвостом', async () => {
  const { deepseekSystem } = await import('../server/app/modules/core_agents/kit/shar-node.mjs');
  const system = [
    'Вы — личный агент сотрудника в Шаре.',
    'Сейчас вторник, 08.12.2026 15:40 МСК.',
    '',
    'Как работать:',
    '- Отвечайте по-русски.',
    '- Режим разрешений человека: осторожный.',
    '',
    '## Профиль человека',
    'Любит краткость.',
  ].join('\n');
  const out = deepseekSystem({ system }, 'Частые инструменты уже доступны.');
  // Кэш DeepSeek — это общий префикс: правила и памятка должны идти до всего, что меняется.
  assert.ok(out.indexOf('Отвечайте по-русски') < out.indexOf('Актуальные возможности Шара'));
  assert.ok(out.indexOf('Актуальные возможности Шара') < out.indexOf('Сейчас'));
  assert.ok(out.indexOf('Сейчас') < out.indexOf('## Профиль человека'));
  assert.ok(out.indexOf('Режим разрешений человека') < out.indexOf('## Профиль человека'));
  assert.ok(out.startsWith('Вы — личный агент'), 'промпт должен начинаться с устойчивой части');

  // Другое время, режим и память не должны менять начало запроса — тогда DeepSeek попадёт в кэш.
  const other = deepseekSystem({
    system: system.replace('08.12.2026 15:40', '08.12.2026 15:41').replace('осторожный', 'свободный').replace('краткость', 'подробность'),
  }, 'Частые инструменты уже доступны.');
  const prefix = (value) => value.slice(0, value.indexOf('Сейчас'));
  assert.equal(prefix(out), prefix(other));
});

// ── запрос к API ────────────────────────────────────────────────────────────

test('DeepSeek: предел ответа 8192 и usage из потока', async () => {
  const bodies = [];
  const api = await listen(async (req, res) => {
    bodies.push(JSON.parse(await readBody(req)));
    textStream(res, 'Привет');
  });
  process.env.SHAR_DEEPSEEK_API = api.url;
  // Модуль запомнил адрес при импорте — импортируем после того, как заглушка поднялась.
  const { runDeepSeek } = await import(`../server/app/modules/core_agents/kit/shar-node.mjs?api=${api.url}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shar-deepseek-'));
  const events = [];
  const state = await runDeepSeek(
    { id: 'job-1', provider: 'deepseek', userId: 'u1', threadId: 't1', apiKey: 'sk-test', model: 'deepseek-chat', prompt: 'Привет', system: 'Ты агент.' },
    { base },
    '',
    { send: async (event) => { events.push(event); } },
    { child: null, stopped: false, kill() {} },
  );
  api.server.close();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].max_tokens, 8192);
  assert.equal(bodies[0].stream, true);
  assert.equal(bodies[0].messages[0].role, 'system');
  assert.equal(bodies[0].messages.at(-1).content, 'Привет');
  assert.equal(state.text, 'Привет');
  assert.deepEqual(state.work && [state.work.input_tokens, state.work.cached_input_tokens, state.work.output_tokens], [10, 4, 2]);
  assert.ok(events.some((event) => event.type === 'progress'));
  fs.rmSync(base, { recursive: true, force: true });
});

test('DeepSeek: вызовы одного ответа идут параллельно и не теряют порядок', async () => {
  const apiBodies = [];
  const mcpCalls = [];
  const api = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    apiBodies.push(body);
    if (apiBodies.length === 1) callsStream(res);
    else textStream(res, 'Готово');
  });
  const mcp = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    if (body.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'shar' } } }));
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [
        { name: 'read_item', description: 'Читает материал', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
        { name: 'tasks_list', description: 'Список задач', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
      ] } }));
      return;
    }
    if (body.method === 'tools/call') {
      mcpCalls.push({ name: body.params?.name, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 400));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  process.env.SHAR_DEEPSEEK_API = api.url;
  const { runDeepSeek } = await import(`../server/app/modules/core_agents/kit/shar-node.mjs?api=${api.url}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'shar-deepseek-'));
  const progress = [];
  const state = await runDeepSeek(
    { id: 'job-2', provider: 'deepseek', userId: 'u1', threadId: 't2', apiKey: 'sk-test', model: 'deepseek-chat', prompt: 'Прочитай два материала',
      system: 'Ты агент.', mcp: { url: mcp.url, token: 'test' } },
    { base },
    '',
    { send: async (event) => { if (event.phase) progress.push(event.phase); } },
    { child: null, stopped: false, kill() {} },
  );
  api.server.close();
  mcp.server.close();
  assert.equal(mcpCalls.length, 2);
  // Параллельно — оба вызова стартуют почти одновременно; по очереди разница была бы не меньше 400 мс.
  assert.ok(Math.abs(mcpCalls[1].at - mcpCalls[0].at) < 150, `разница старта ${mcpCalls[1].at - mcpCalls[0].at} мс`);
  assert.equal(state.text, 'Готово');
  assert.ok(progress.includes('готовит инструменты'), 'до вызова инструментов виден промежуточный этап');
  // По протоколу после assistant.tool_calls идут tool-сообщения в том же порядке, что и вызовы.
  const messages = apiBodies[1].messages;
  const assistant = messages.find((message) => message.role === 'assistant' && message.tool_calls);
  const toolMessages = messages.filter((message) => message.role === 'tool');
  assert.deepEqual(assistant.tool_calls.map((call) => call.id), ['call_a', 'call_b']);
  assert.deepEqual(toolMessages.map((message) => message.tool_call_id), ['call_a', 'call_b']);
  assert.deepEqual(state.steps.filter((step) => step.kind === 'tool').map((step) => step.ms >= 350), [true, true]);
  fs.rmSync(base, { recursive: true, force: true });
});
