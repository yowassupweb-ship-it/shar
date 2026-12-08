import assert from 'node:assert/strict';
import test from 'node:test';

process.env.SHAR_NODE_TEST = '1';
process.env.SHAR_URL = 'http://127.0.0.1:1';
process.env.SHAR_NODE_TOKEN = 'test-token';

const { codexTextEvent } = await import('../server/app/modules/core_agents/kit/shar-node.mjs');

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
