import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { saveDownloadResponse } = require('../desktop/electron/download-atomic.cjs');

test('скачивание показывает целевой файл только после получения всех байтов', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shar-download-'));
  const target = path.join(dir, 'high.png');
  fs.writeFileSync(target, 'previous image');
  const first = Buffer.alloc(800_000, 1);
  const second = Buffer.alloc(800_000, 2);
  let finish;
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(first);
    finish = () => { controller.enqueue(second); controller.close(); };
  } });
  const saving = saveDownloadResponse(new Response(body, { headers: { 'content-length': String(first.length + second.length) } }), target);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.readFileSync(target, 'utf8'), 'previous image');
  finish();
  assert.equal(await saving, first.length + second.length);
  assert.deepEqual(fs.readFileSync(target), Buffer.concat([first, second]));
  assert.deepEqual(fs.readdirSync(dir), ['high.png']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('оборванный ответ не оставляет частичную картинку в загрузках', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shar-download-'));
  const target = path.join(dir, 'high.png');
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(512)); controller.close(); } });
  await assert.rejects(saveDownloadResponse(new Response(body, { headers: { 'content-length': '1024' } }), target), /не полностью/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
