/**
 * Автоматическая раскладка доски Шара: связанные карточки выстраиваются
 * цепочками слева направо, независимые компоненты — компактными рядами.
 * Вход не меняется, порядок массива прежний, повторный запуск даёт те же
 * координаты; циклы и висячие связи не ломают проход.
 */
import type { BoardEdge, BoardNode } from './board';

const GAP_X = 92;
const GAP_Y = 48;
/** Запас высоты для блоков без измерения: такая карточка ещё не отрисована. */
const DEFAULT_HEIGHT: Record<BoardNode['kind'], number> = {
  prompt: 234, model: 395, image: 240, note: 175, file: 122, task: 122, folder: 110,
};

interface Size { w: number; h: number }
interface Seat { x: number; y: number }

const heightOf = (node: BoardNode, heights: ReadonlyMap<string, number>): number => {
  const stored = heights.get(node.id);
  return typeof stored === 'number' && Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_HEIGHT[node.kind] || 160;
};

/** Слой узла — длина самого длинного пути; узлы циклов уходят в конец и не зацикливают обход. */
function layersOf(group: string[], links: Array<[string, string]>): Map<string, number> {
  const children = new Map<string, string[]>(group.map((id) => [id, []]));
  const indegree = new Map<string, number>(group.map((id) => [id, 0]));
  for (const [from, to] of links) {
    children.get(from)!.push(to);
    indegree.set(to, indegree.get(to)! + 1);
  }
  const queue = group.filter((id) => indegree.get(id) === 0);
  const placed = new Set<string>();
  const sequence: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    placed.add(id);
    sequence.push(id);
    for (const next of children.get(id)!) {
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  sequence.push(...group.filter((id) => !placed.has(id)));
  const layer = new Map<string, number>(group.map((id) => [id, 0]));
  for (const id of sequence) for (const next of children.get(id)!) layer.set(next, Math.max(layer.get(next)!, layer.get(id)! + 1));
  return layer;
}

/** Один компонент: колонки по слоям, внутри колонки — плотная стопка по порядку входов. */
function layoutOfGroup(group: string[], links: Array<[string, string]>, sizes: Map<string, Size>) {
  const inside = new Set(group);
  const own = links.filter(([from, to]) => inside.has(from) && inside.has(to));
  const layer = layersOf(group, own);
  const parents = new Map<string, string[]>(group.map((id) => [id, []]));
  for (const [from, to] of own) parents.get(to)!.push(from);
  const columns = new Map<number, string[]>();
  for (const id of group) {
    const depth = layer.get(id)!;
    if (columns.has(depth)) columns.get(depth)!.push(id);
    else columns.set(depth, [id]);
  }
  const order = new Map<string, number>(group.map((id, index) => [id, index]));
  const seat = new Map<string, Seat>();
  const middle = new Map<string, number>();
  let left = 0;
  let bottom = 0;
  for (const depth of [...columns.keys()].sort((a, b) => a - b)) {
    const column = columns.get(depth)!;
    const weight = new Map(column.map((id) => {
      const tops = parents.get(id)!.map((parent) => middle.get(parent)).filter((value) => value !== undefined);
      return [id, tops.length ? tops.reduce((sum, value) => sum + value, 0) / tops.length : 0];
    }));
    column.sort((a, b) => weight.get(a)! - weight.get(b)! || order.get(a)! - order.get(b)!);
    let top = 0;
    let widest = 0;
    for (const id of column) {
      const { w, h } = sizes.get(id)!;
      seat.set(id, { x: left, y: top });
      middle.set(id, top + h / 2);
      top += h + GAP_Y;
      widest = Math.max(widest, w);
    }
    bottom = Math.max(bottom, top - GAP_Y);
    left += widest + GAP_X;
  }
  return { seat, w: left - GAP_X, h: bottom };
}

export function arrangeNodes(
  nodes: BoardNode[],
  edges: BoardEdge[],
  heights: ReadonlyMap<string, number>,
  widths: Record<BoardNode['kind'], number>,
): BoardNode[] {
  if (!nodes.length) return [];

  const sizes = new Map<string, Size>();
  for (const node of nodes) {
    if (sizes.has(node.id)) continue;
    const width = widths[node.kind];
    sizes.set(node.id, { w: typeof width === 'number' && width > 0 ? width : 280, h: heightOf(node, heights) });
  }
  const ids = [...sizes.keys()];
  const known = new Set(ids);

  const near = new Map<string, string[]>(ids.map((id) => [id, []]));
  const links: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const edge of edges) {
    if (!known.has(edge.from) || !known.has(edge.to) || edge.from === edge.to) continue;
    const key = `${edge.from}>${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push([edge.from, edge.to]);
    near.get(edge.from)!.push(edge.to);
    near.get(edge.to)!.push(edge.from);
  }

  const groups: string[][] = [];
  const groupOf = new Set<string>();
  for (const id of ids) {
    if (groupOf.has(id)) continue;
    const group = [id];
    groupOf.add(id);
    for (let cursor = 0; cursor < group.length; cursor += 1) {
      for (const next of near.get(group[cursor])!) {
        if (groupOf.has(next)) continue;
        groupOf.add(next);
        group.push(next);
      }
    }
    groups.push(group);
  }

  const boxes = groups.map((group) => ({ group, ...layoutOfGroup(group, links, sizes) }));
  const area = boxes.reduce((sum, box) => sum + box.w * box.h, 0);
  const rowLimit = Math.max(...boxes.map((box) => box.w), Math.round(Math.sqrt(area * 1.8)));
  const placed = new Map<string, Seat>();
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const box of [...boxes].sort((a, b) => b.h - a.h)) {
    if (x > 0 && x + box.w > rowLimit) {
      x = 0;
      y += rowHeight + GAP_Y;
      rowHeight = 0;
    }
    for (const id of box.group) {
      const point = box.seat.get(id)!;
      placed.set(id, { x: x + point.x, y: y + point.y });
    }
    x += box.w + GAP_X;
    rowHeight = Math.max(rowHeight, box.h);
  }
  return nodes.map((node) => ({ ...node, ...placed.get(node.id)! }));
}
