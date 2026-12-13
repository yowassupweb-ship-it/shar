import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePrompt, templates } from '../src/features/studio/promptTemplates.ts';

test('substitution trims names, keeps appearance order and deduplicates', () => {
  const result = resolvePrompt('Сцена: {{ место }} у {{света}}. Ещё {{место}}.', { 'место': ' реки ', 'света': 'мягкого' });
  assert.equal(result.text, 'Сцена: реки у мягкого. Ещё реки.');
  assert.deepEqual(result.variables, ['место', 'света']);
  assert.deepEqual(result.missing, []);
  assert.equal(result.error, '');
  assert.equal(resolvePrompt('{{x}}', { x: '$& $1' }).text, '$& $1');
  assert.deepEqual(resolvePrompt('{{ }} {{}}').variables, []);
});

test('empty, blank and prototype names are missing, not inherited', () => {
  const result = resolvePrompt('{{a}} {{b}} {{__proto__}} {{constructor}}', { a: '', b: '   ' });
  assert.deepEqual(result.variables, ['a', 'b', '__proto__', 'constructor']);
  assert.deepEqual(result.missing, ['a', 'b', '__proto__', 'constructor']);
  assert.equal(result.text, '{{a}} {{b}} {{__proto__}} {{constructor}}');
  assert.match(result.error, /^Заполните: /);

  const inherited = Object.assign(Object.create({ b: 'чужое' }), { a: 'своё' });
  const safe = resolvePrompt('{{a}} {{b}}', inherited);
  assert.equal(safe.text, 'своё {{b}}');
  assert.deepEqual(safe.missing, ['b']);
});

test('limits give one short Russian reason', () => {
  assert.equal(resolvePrompt('   ').error, 'Введите текст промпта.');
  assert.equal(resolvePrompt('а'.repeat(4001)).error, 'Текст длиннее 4000 символов.');

  const names = Array.from({ length: 21 }, (_, i) => `v${i}`);
  const values = Object.fromEntries(names.map((name) => [name, 'значение']));
  const tooMany = resolvePrompt(names.map((name) => `{{${name}}}`).join(' '), values);
  assert.equal(tooMany.error, 'Переменных больше 20.');
  assert.equal(resolvePrompt(names.slice(0, 20).map((name) => `{{${name}}}`).join(' '), values).error, '');

  const long = resolvePrompt('{{x}}', { x: 'я'.repeat(4001) });
  assert.equal(long.error, 'Готовый текст длиннее 4000 символов.');
  assert.deepEqual(long.missing, []);
});

test('five ready templates resolve without gaps', () => {
  assert.equal(templates.length, 5);
  assert.equal(new Set(templates.map((item) => item.id)).size, 5);
  for (const item of templates) {
    assert.match(item.title, /[А-Яа-я]/);
    assert.ok(item.aspect.length > 0);
    assert.ok(item.text.length <= 4000 && item.text.includes(item.aspect));
    const result = resolvePrompt(item.text, item.values);
    assert.equal(result.error, '', item.title);
    assert.deepEqual(result.missing, [], item.title);
    assert.ok(result.variables.length > 0 && result.variables.length <= 20);
    for (const name of result.variables) {
      assert.equal(typeof item.values[name], 'string');
      assert.ok(item.values[name].trim().length > 0);
    }
  }
});
