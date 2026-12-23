import test from 'node:test';
import assert from 'node:assert/strict';
import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { EMPTY_LINE_MARK, insertBlocks } from '../src/shared/markdown/paragraphs.ts';

const paragraph = (...parts) => ({ type: 'paragraph', content: parts.map(text => text === '\n' ? { type: 'hardBreak' } : { type: 'text', text }) });
const file = { type: 'taskFile' };
function setup(t, content, cursor) {
  const editor = new Editor({
    element: null,
    extensions: [StarterKit, Node.create({ name: 'taskFile', group: 'block', atom: true })],
    content: { type: 'doc', content },
  });
  t.after(() => editor.destroy());
  editor.commands.setTextSelection(cursor);
  return editor;
}

test('Вставка файлов заменяет перенос строки и оставляет курсор за последним вложением', t => {
  const editor = setup(t, [paragraph('А', '\n', 'Б')], 2);
  insertBlocks(editor, 2, [file, file]);
  editor.commands.insertContent({ type: 'text', text: 'В' });
  assert.deepEqual(editor.getJSON().content, [paragraph('А'), file, file, paragraph('ВБ')]);
});

test('Вложение на пустой строке не создаёт лишний абзац после открытия задачи', t => {
  const editor = setup(t, [paragraph('А'), paragraph(EMPTY_LINE_MARK), paragraph('Б')], 4);
  insertBlocks(editor, 4, [file]);
  assert.deepEqual(editor.getJSON().content, [paragraph('А'), file, paragraph('Б')]);
});

test('После файла в конце описания можно сразу писать', t => {
  const editor = setup(t, [paragraph('А')], 2);
  insertBlocks(editor, 2, [file]);
  editor.commands.insertContent({ type: 'text', text: 'Б' });
  assert.deepEqual(editor.getJSON().content, [paragraph('А'), file, paragraph('Б')]);
});

test('Загрузка завершилась после перехода в другой абзац — курсор остаётся там', t => {
  const editor = setup(t, [paragraph('А'), paragraph('Б')], 5);
  insertBlocks(editor, 2, [file]);
  editor.commands.insertContent({ type: 'text', text: 'В' });
  assert.deepEqual(editor.getJSON().content, [paragraph('А'), file, paragraph('БВ')]);
});
