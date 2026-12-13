import test from 'node:test';
import assert from 'node:assert/strict';
import { orderedCards, restoreLayout, wouldLoop } from '../src/features/studio/boardWorkflow.ts';
import { connectBoardEdge, edgePoints, worldPoint, zoomBetween } from '../src/features/studio/boardGeometry.ts';

const promptEdge = { id: 'existing', from: 'prompt', to: 'model', kind: 'prompt', toPort: 'prompt' };

test('connecting an image keeps the prompt and duplicate connections do nothing', () => {
  const edges = [promptEdge];
  const source = { id: 'image', kind: 'image' };
  const target = { id: 'model', port: 'image' };
  const connected = connectBoardEdge(edges, source, target, 'new');
  assert.deepEqual(connected, [promptEdge, { id: 'new', from: 'image', to: 'model', kind: 'image', toPort: 'image' }]);
  assert.strictEqual(connectBoardEdge(connected, source, target, 'duplicate'), connected);
  assert.strictEqual(connectBoardEdge(edges, source, { id: 'model', port: 'prompt' }, 'bad'), edges);

  const switched = connectBoardEdge(connected, { id: 'second', kind: 'prompt' }, { id: 'model', port: 'prompt' }, 'replace');
  assert.equal(switched.length, 2);
  assert.equal(switched.find((edge) => edge.kind === 'prompt').from, 'second');
});

test('legacy edges resolve their port and zoom keeps the same point under the fingers', () => {
  const { toPort: _port, ...legacy } = promptEdge;
  assert.deepEqual(edgePoints(legacy, { id: 'prompt', kind: 'prompt', x: 10, y: 30 }, { id: 'model', kind: 'model', x: 410, y: 110 }),
    { start: { x: 330, y: 106 }, end: { x: 410, y: 168 } });
  const view = { x: 80, y: -50, zoom: 1.5 };
  const from = { x: 235, y: 125 };
  const to = { x: 270, y: 140 };
  const zoomed = zoomBetween(view, 8, from, to);
  assert.equal(zoomed.zoom, 2);
  assert.deepEqual(worldPoint(zoomed, to), worldPoint(view, from));
});

test('card order keeps shared inputs before the outputs and survives an old cycle', () => {
  const nodes = ['model', 'image', 'prompt', 'model2', 'note'].map(id => ({ id }));
  const edges = [
    { from: 'image', to: 'model', kind: 'image' },
    promptEdge,
    { from: 'model', to: 'model2', kind: 'chain' },
    { from: 'image', to: 'model2', kind: 'image' },
  ];
  const order = orderedCards(nodes, edges).map(n => n.id);
  assert.deepEqual(order, ['prompt', 'image', 'model', 'model2', 'note']);
  assert.equal(wouldLoop(edges, 'model2', 'model'), true);
  assert.equal(wouldLoop(edges, 'model', 'model2'), false);
  assert.equal(new Set(orderedCards(nodes, [...edges, { from: 'model2', to: 'model' }])).size, nodes.length);
});

test('layout undo cannot discard a completed run or disconnect its newly created prompt', () => {
  const prompt = { id: 'prompt', kind: 'prompt', text: 'Обложка' };
  const draft = { id: 'model', kind: 'model', x: 10, y: 30 };
  const result = { ...draft, x: 900, runIds: ['r'], activeRunId: 'r', runComments: { r: 'Зима' } };
  const current = { nodes: [prompt, result], edges: [promptEdge] };
  const restored = restoreLayout({ nodes: [prompt, draft], edges: [promptEdge] }, current);
  assert.deepEqual(restored.nodes[1].runIds, ['r']);
  assert.equal(restored.nodes[1].runComments.r, 'Зима');
  assert.equal(restored.nodes[1].x, 10);
  assert.deepEqual(restoreLayout({ nodes: [], edges: [] }, current), current);
});
