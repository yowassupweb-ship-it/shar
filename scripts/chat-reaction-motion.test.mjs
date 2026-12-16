import test from 'node:test';
import assert from 'node:assert/strict';
import { flight, neck } from '../src/features/chat/motion/sharChatMotion.ts';

test('реакция стартует в центре кнопки и попадает в текущее положение эмодзи после прокрутки', () => {
  const start = flight(0, 420, 160, 92, 520, -1);
  assert.deepEqual([start.x, start.y, start.alpha], [420, 160, 1]);
  const end = flight(232, 420, 160, 92, 462, -1);
  assert.deepEqual([end.x, end.y, end.alpha], [92, 462, 0]);
});

test('реакции слева и справа летят симметрично, без рывка на старте', () => {
  for (let t = 0; t <= 232; t += 4) {
    const left = flight(t, 500, 60, 200, 320, -1);
    const right = flight(t, 500, 60, 800, 320, 1);
    assert.ok(Math.abs(left.x + right.x - 1000) < 1e-6);
    assert.equal(left.y, right.y);
    assert.equal(left.angle, -right.angle);
  }
});

test('из дальней ячейки палитры не тянутся полосы через всю переписку', () => {
  for (let t = 0; t <= 232; t++) {
    const f = flight(t, 1200, 30, 50, 720, -1);
    if (Math.hypot(f.x - 1200, f.y - 30) > 58) {
      assert.equal(neck(1200, 30, 15, f.x, f.y, f.radius, f.lift), '');
    }
    if (Math.hypot(f.x - 50, f.y - 720) > 48) {
      assert.equal(neck(f.x, f.y, f.radius, 50, 720, 12, f.sink), '');
    }
  }
});
