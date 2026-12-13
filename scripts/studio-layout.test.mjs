import test from 'node:test';
import assert from 'node:assert/strict';
import { arrangeNodes } from '../src/features/studio/boardLayout.ts';

const WIDTHS = { prompt: 320, model: 460, image: 300, note: 260, file: 280, task: 280, folder: 240 };
const HEIGHTS = { prompt: 234, model: 395, image: 240, note: 175, file: 122, task: 122, folder: 110 };

const prompt = (id, x = 0, y = 0) => ({ id, kind: 'prompt', x, y, text: 'тёплый свет у окна' });
const model = (id, x = 0, y = 0) => ({ id, kind: 'model', x, y, model: 'gpt-image', effort: 'high', aspect: '1:1', useStyle: false });
const image = (id, x = 0, y = 0) => ({ id, kind: 'image', x, y, imageId: `img-${id}` });
const note = (id, x = 0, y = 0) => ({ id, kind: 'note', x, y, title: 'идея' });
const edge = (from, to, kind = 'chain') => ({ id: `${from}>${to}`, from, to, kind, toPort: kind === 'prompt' ? 'prompt' : 'image' });

const box = (node, heights) => {
  const height = heights.get(node.id) ?? HEIGHTS[node.kind];
  return { id: node.id, left: node.x, right: node.x + WIDTHS[node.kind], top: node.y, bottom: node.y + height };
};

/** Любая пара блоков: либо зазор 92 по X, либо 48 по Y — иначе они перекрылись бы. */
function assertSpaced(nodes, heights = new Map(), label = 'доска') {
  const boxes = nodes.map((node) => box(node, heights));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const gapX = Math.max(a.left, b.left) - Math.min(a.right, b.right);
      const gapY = Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom);
      assert.ok(gapX >= 92 - 1e-6 || gapY >= 48 - 1e-6, `${label}: ${a.id} и ${b.id} слишком близко (X ${gapX}, Y ${gapY})`);
    }
  }
  for (const node of nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), `${label}: у ${node.id} нечисловые координаты`);
  }
  return boxes;
}

test('пустая доска остаётся пустой', () => {
  assert.deepEqual(arrangeNodes([], [], new Map(), WIDTHS), []);
});

test('цепочка промпт → модель → модель идёт слева направо без наложений', () => {
  const nodes = [prompt('p'), model('m1'), model('m2')];
  const edges = [edge('p', 'm1', 'prompt'), edge('m1', 'm2')];
  const laid = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  assert.deepEqual(laid.map((node) => node.id), ['p', 'm1', 'm2']);
  assert.ok(laid[0].x + WIDTHS.prompt + 92 <= laid[1].x, 'модель правее своего промпта');
  assert.ok(laid[1].x + WIDTHS.model + 92 <= laid[2].x, 'результат модели идёт следующей');
  assertSpaced(laid);
});

test('входы модели (промпт и изображения) стоят столбцом слева от неё', () => {
  const nodes = [prompt('p'), image('i1'), image('i2'), model('m')];
  const edges = [edge('p', 'm', 'prompt'), edge('i1', 'm', 'image'), edge('i2', 'm', 'image')];
  const laid = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  const byId = new Map(laid.map((node) => [node.id, node]));
  const target = byId.get('m');
  for (const id of ['p', 'i1', 'i2']) {
    const input = byId.get(id);
    assert.ok(input.x + WIDTHS[input.kind] + 92 <= target.x, `${id} должен быть слева от модели`);
  }
  assert.equal(new Set(['p', 'i1', 'i2'].map((id) => byId.get(id).x)).size, 1, 'входы делят один столбец');
  assertSpaced(laid);
});

test('независимые карточки укладываются несколькими рядами', () => {
  const nodes = Array.from({ length: 9 }, (_, index) => note(`n${index}`));
  const laid = arrangeNodes(nodes, [], new Map(), WIDTHS);
  assert.deepEqual(laid.map((node) => node.id), nodes.map((node) => node.id));
  const rows = new Set(laid.map((node) => node.y));
  assert.ok(rows.size > 1, 'должно получиться несколько рядов');
  assert.ok(laid.some((node) => node.y > 0), 'второй ряд ниже первого');
  assertSpaced(laid);
});

test('цикл и взаимные связи не ломают раскладку', () => {
  const nodes = [prompt('p'), model('a'), model('b')];
  const edges = [edge('p', 'a', 'prompt'), edge('a', 'b'), edge('b', 'a')];
  const laid = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  assert.deepEqual(laid.map((node) => node.id), ['p', 'a', 'b']);
  assertSpaced(laid);
  const boxes = assertSpaced(laid);
  assert.ok(Math.max(...boxes.map((entry) => entry.right)) < 4000, 'цикл не разносит блоки в бесконечность');

  const self = arrangeNodes([model('solo')], [edge('solo', 'solo')], new Map(), WIDTHS);
  assert.deepEqual(self, [{ ...model('solo'), x: 0, y: 0 }]);
});

test('висячие связи игнорируются, как и повторные', () => {
  const nodes = [note('a'), note('b')];
  const loose = [edge('a', 'ghost'), edge('ghost', 'b'), edge('a', 'b'), edge('a', 'b')];
  const withGhosts = arrangeNodes(nodes, loose, new Map(), WIDTHS);
  assert.deepEqual(withGhosts, arrangeNodes(nodes, [edge('a', 'b')], new Map(), WIDTHS));
  assertSpaced(withGhosts);
});

test('неизвестная высота получает запас, измеренная — учитывается', () => {
  const nodes = [model('tall'), model('short')];
  const edges = [edge('tall', 'short')];
  const known = new Map([['tall', 900]]);
  const laid = arrangeNodes(nodes, edges, known, WIDTHS);
  const tall = laid.find((node) => node.id === 'tall');
  const short = laid.find((node) => node.id === 'short');
  assert.ok(short.x >= tall.x + WIDTHS.model + 92);
  assertSpaced(laid, known, 'измеренные высоты');
  assertSpaced(laid, new Map(), 'высоты по умолчанию');
});

test('повторный запуск не сдвигает и не меняет вход', () => {
  const nodes = [prompt('p', 40, 90), image('i', 500, 700), model('m', -20, 15), note('free', 900, 900)];
  const edges = [edge('p', 'm', 'prompt'), edge('i', 'm', 'image')];
  const snapshot = JSON.parse(JSON.stringify({ nodes, edges }));
  const first = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  const second = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  assert.deepEqual(first, second);
  assert.deepEqual({ nodes, edges }, snapshot);
  assert.deepEqual(first.map((node) => node.id), nodes.map((node) => node.id));
  assert.notDeepEqual(first.map((node) => [node.x, node.y]), nodes.map((node) => [node.x, node.y]));
  assertSpaced(first);
});

test('свои ширины и высоты уважаются', () => {
  const widths = { ...WIDTHS, prompt: 500, model: 640 };
  const heights = new Map([['p', 300], ['m', 700]]);
  const laid = arrangeNodes([prompt('p'), model('m')], [edge('p', 'm', 'prompt')], heights, widths);
  const [start, target] = laid;
  assert.ok(target.x >= start.x + widths.prompt + 92);
  assert.equal(start.y, 0);
  assert.equal(target.y, 0);
});

test('двести блоков раскладываются без наложений и остаются на месте', () => {
  const nodes = [];
  const edges = [];
  for (let chain = 0; chain < 50; chain += 1) {
    const base = `c${chain}`;
    nodes.push(prompt(`${base}-p`), model(`${base}-m1`), model(`${base}-m2`), image(`${base}-i`));
    edges.push(edge(`${base}-p`, `${base}-m1`, 'prompt'), edge(`${base}-m1`, `${base}-m2`), edge(`${base}-i`, `${base}-m1`, 'image'));
  }
  assert.equal(nodes.length, 200);
  const laid = arrangeNodes(nodes, edges, new Map(), WIDTHS);
  assert.deepEqual(laid.map((node) => node.id), nodes.map((node) => node.id));
  assert.deepEqual(laid, arrangeNodes(nodes, edges, new Map(), WIDTHS));
  const boxes = assertSpaced(laid);
  assert.ok(Math.min(...boxes.map((entry) => entry.left)) >= 0, 'отрицательных координат нет');
});
