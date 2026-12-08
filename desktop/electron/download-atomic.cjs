const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

/** Не показывать человеку недокачанный файл: целевой путь появляется только после конца ответа. */
async function saveDownloadResponse(response, target) {
  if (!response.ok || !response.body) throw new Error(`Сервер не отдал файл (HTTP ${response.status})`);
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.part`);
  let bytes = 0;
  const count = new Transform({ transform(chunk, _encoding, done) { bytes += chunk.length; done(null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(response.body), count, fs.createWriteStream(temp, { flags: 'wx' }));
    const expected = Number(response.headers.get('content-length'));
    // У сжатого HTTP-ответа Content-Length относится к сети, а поток fetch уже распакован.
    if (!response.headers.get('content-encoding') && Number.isFinite(expected) && expected > 0 && bytes !== expected) {
      throw new Error(`Файл пришёл не полностью: ${bytes} из ${expected} байт`);
    }
    fs.renameSync(temp, target);
    return bytes;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { saveDownloadResponse };
