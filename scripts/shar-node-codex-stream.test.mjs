import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.SHAR_NODE_TEST = '1';
process.env.SHAR_URL = 'http://127.0.0.1:1';
process.env.SHAR_NODE_TOKEN = 'test-token';

const { codexSessionContext, codexTextEvent } = await import('../server/app/modules/core_agents/kit/shar-node.mjs');

test('GPT: заполнение контекста берётся из последнего замера текущего запуска старой сессии', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'shar-codex-context-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const created = new Date(2026, 9, 15, 12);
  const started = new Date(2026, 11, 9, 12).getTime();
  const timestamp = created.getTime().toString(16).padStart(12, '0');
  const id = `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7000-8000-000000000001`;
  const folder = join(home, 'sessions', '2026', '10', '15');
  await mkdir(folder, { recursive: true });
  const count = (time, totalTokens, capacity) => JSON.stringify({
    timestamp: new Date(time).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: {
      model_context_window: capacity,
      last_token_usage: { total_tokens: totalTokens },
      total_token_usage: { total_tokens: 700_000 },
    } },
  });
  await writeFile(join(folder, `rollout-2026-10-15T12-00-00-${id}.jsonl`), [
    count(started - 1000, 30_000, 100_000),
    count(started + 10, 42_000, 100_000),
    count(started + 20, 50_000, 100_000),
    count(started + 30, 52_000, null),
    '{"incomplete":',
  ].join('\n'));
  assert.deepEqual(await codexSessionContext(home, id, started), { context_tokens: 50_000, context_window: 100_000 });
  assert.equal(await codexSessionContext(home, id, started + 40), null);
});

test('GPT: промежуточный текст виден до завершения и окончательный ответ не теряется', () => {
  const state = { text: '', partial: '', steps: [] };
  const events = [];
  const report = { send: (event) => events.push(structuredClone(event)) };
  assert.equal(codexTextEvent({ type: 'item.updated', item: { type: 'agent_message', text: 'Прив' } }, state, report), true);
  assert.equal(events.at(-1).body, 'Прив');
  assert.equal(codexTextEvent({ type: 'item.completed', item: { type: 'agent_message', text: 'Привет!' } }, state, report), true);
  assert.equal(state.text, 'Привет!');
  assert.equal(state.partial, '');
  assert.equal(state.steps.at(-1).text, 'Привет!');
});

test('GPT: порции текста склеиваются, события инструмента остаются для обработчика шагов', () => {
  const state = { text: '', partial: '', steps: [] };
  const events = [];
  const report = { send: (event) => events.push(structuredClone(event)) };
  codexTextEvent({ type: 'agent_message.delta', delta: 'Первый ' }, state, report);
  codexTextEvent({ type: 'agent_message.delta', delta: { text: 'ответ' } }, state, report);
  assert.equal(events.at(-1).body, 'Первый ответ');
  assert.equal(codexTextEvent({ type: 'item.updated', item: { type: 'command_execution', output: 'ok' } }, state, report), false);
});
