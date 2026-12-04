import test from 'node:test';
import assert from 'node:assert/strict';
import { appendSnapshot, emptySnapshot, parseSnapshot } from '../src/features/workspace/lib/docSnapshot.ts';
import { pmToUniver } from '../src/features/workspace/lib/pmToUniver.ts';
import { univerToHtml } from '../src/features/workspace/lib/univerHtml.ts';

const paragraph = (text, ps = {}) => ({ type: 'paragraph', attrs: { ps }, content: [{ type: 'text', text }] });
const convert = (content, base = emptySnapshot()) => pmToUniver({ type: 'doc', content }, base);

test('section breaks retain position and page details, including after appending a document', () => {
  const section = { sectionId: 'landscape', pageSize: { width: 1120, height: 790 }, marginRight: 85 };
  const doc = convert([paragraph('До', { __section: section }), paragraph('После')]);
  assert.equal(doc.body.dataStream, 'До\r\nПосле\r\n');
  assert.deepEqual(doc.body.sectionBreaks[0], { ...section, startIndex: 3 });
  assert.match(univerToHtml(doc, { editor: true }), /__section.*landscape/);
  const added = convert([paragraph('Следом')]);
  const appended = appendSnapshot(doc, added);
  assert.deepEqual(parseSnapshot(JSON.stringify(appended)), JSON.parse(JSON.stringify(appended)));
  assert.deepEqual(appended.body.sectionBreaks.map((entry) => entry.startIndex), [3, 10, 18]);
});

test('tabs, explicit black and 11 pt survive canonical HTML; page breaks do not add an empty paragraph', () => {
  const formatted = { type: 'paragraph', content: [{ type: 'text', text: 'a\tb', marks: [
    { type: 'textStyle', attrs: { color: '#000000', fontSize: '11pt' } },
  ] }] };
  const doc = convert([formatted, { type: 'horizontalRule' }, paragraph('next')]);
  const html = univerToHtml(doc, { editor: true });
  assert.equal(doc.body.dataStream, 'a\tb\r\fnext\r\n');
  assert.match(html, /color:#000000;font-size:11pt">a\tb/);
  assert.match(html, /<\/p><hr data-page-break="true"><p/);
});

test('editing a picture updates the resource read by Univer and retains other drawing resources', () => {
  const existing = convert([{ type: 'paragraph', content: [{ type: 'image', attrs: { src: '/api/uploads/p.png', width: 120, height: 60 } }] }]);
  const id = existing.body.customBlocks[0].blockId;
  existing.resources.push({ name: 'another-plugin', data: '{}' });
  const doc = convert([{ type: 'paragraph', content: [{ type: 'image', attrs: { blockId: id, width: 200, height: 100 } }] }], existing);
  const resource = doc.resources.find((entry) => entry.name === 'DOC_DRAWING_PLUGIN');
  assert.equal(JSON.parse(resource.data).data[id].docTransform.size.height, 100);
  assert.equal(doc.resources.find((entry) => entry.name === 'another-plugin')?.data, '{}');
});

test('page number fields retain their cached value and range after editing', () => {
  const field = { type: 'wordField', attrs: { field: { rangeId: 'page', properties: { fieldType: 'PAGE', cachedResult: '4' } } } };
  const doc = convert([{ type: 'paragraph', content: [{ type: 'text', text: 'Стр. ' }, field] }]);
  const range = doc.body.customRanges[0];
  assert.equal(doc.body.dataStream.slice(range.startIndex, range.endIndex + 1), '\x1f4\x1e');
  assert.equal(range.rangeId, 'page');
  assert.match(univerToHtml(doc, { editor: true }), /data-word-field=.*>4<\/span>/);
});

test('ordered list format and continuation after a paragraph survive conversion', () => {
  const bullet = { listType: 'ORDER_LIST', listId: 'original', nestingLevel: 0 };
  const doc = convert([
    paragraph('Первый', { __bullet: { ...bullet, startNumber: 4 } }),
    paragraph('Отдельный абзац'),
    paragraph('Продолжение', { __bullet: bullet }),
  ], { ...emptySnapshot(), lists: { original: { nestingLevel: [{ glyphType: 7, glyphFormat: '%1)' }] } } });
  assert.match(univerToHtml(doc, { editor: true }), /<ol start="4" type="i" data-list-glyph="%1\)"/);
  assert.match(univerToHtml(doc, { editor: true }), /<ol start="5" type="i" data-list-glyph="%1\)"/);
  const edited = convert([{ type: 'orderedList', attrs: { start: 5, type: 'i', glyphFormat: '%1)' }, content: [{ type: 'listItem', content: [paragraph('Продолжение')] }] }]);
  assert.match(univerToHtml(edited), /<ol start="5" type="i" data-list-glyph="%1\)"/);
});
