import test from 'node:test';
import assert from 'node:assert/strict';
import { contextUsage, DEEPSEEK_V4_WINDOW } from '../src/features/core/contextUsage.ts';

test('DeepSeek V4 считает окно 1M, даже если в work остался чужой context_window', () => {
  const usage = contextUsage({ context_tokens: 21_590, context_window: 258_400 }, 'deepseek-flash');
  assert.equal(usage.capacity, DEEPSEEK_V4_WINDOW);
  assert.equal(usage.percent, '2%');
});

test('без замера DeepSeek показывает известное окно, но не выдумывает токены', () => {
  const usage = contextUsage(undefined, 'deepseek-v4-pro');
  assert.equal(usage.tokens, undefined);
  assert.equal(usage.capacity, DEEPSEEK_V4_WINDOW);
  assert.equal(usage.percent, null);
});

test('для остальных моделей окно остаётся тем, что измерил агент', () => {
  const usage = contextUsage({ context_tokens: 21_590, context_window: 258_400 }, 'gpt-6-luna');
  assert.equal(usage.capacity, 258_400);
  assert.equal(usage.percent, '8%');
});

test('неизвестная модель без замера не получает выдуманное окно', () => {
  const usage = contextUsage(undefined, 'deepseek-chat');
  assert.equal(usage.capacity, undefined);
  assert.equal(usage.percent, null);
});
