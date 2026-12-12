import type { BoardEdge, BoardNode, BoardView } from './board';

export const NODE_WIDTH = { prompt: 320, model: 460, image: 300, note: 260, file: 280, task: 280, folder: 240 } as const;
const NODE_HEIGHT = { prompt: 234, model: 395, image: 240, note: 175, file: 122, task: 122, folder: 110 } as const;
export const OUT_Y = { prompt: 76, image: 150, model: 174 } as const;
export const IN_Y = { prompt: 58, image: 174 } as const;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2;

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export interface Point { x: number; y: number }
export interface CanvasSize { width: number; height: number }
export type LinkSource = Pick<BoardNode, 'id'> & { kind: keyof typeof OUT_Y };
export type LinkTarget = { id: string; port: 'prompt' | 'image' };

export const isLinkSource = (node: BoardNode): node is BoardNode & LinkSource =>
  node.kind === 'prompt' || node.kind === 'image' || node.kind === 'model';

export function outputPoint(node: BoardNode & LinkSource): Point {
  return { x: node.x + NODE_WIDTH[node.kind], y: node.y + OUT_Y[node.kind] };
}

export function linkCurve(from: Point, to: Point): string {
  const bend = Math.max(70, Math.abs(to.x - from.x) * 0.42);
  return `M ${from.x} ${from.y} C ${from.x + bend} ${from.y}, ${to.x - bend} ${to.y}, ${to.x} ${to.y}`;
}

export function edgePoints(edge: BoardEdge, from: BoardNode | undefined, to: BoardNode | undefined) {
  if (!from || !isLinkSource(from) || to?.kind !== 'model') return null;
  const port = edge.toPort ?? (edge.kind === 'prompt' ? 'prompt' : 'image');
  return { start: outputPoint(from), end: { x: to.x, y: to.y + IN_Y[port] } };
}

export function worldPoint(view: BoardView, point: Point): Point {
  return { x: (point.x - view.x) / view.zoom, y: (point.y - view.y) / view.zoom };
}

export function zoomBetween(view: BoardView, zoom: number, from: Point, to = from): BoardView {
  const next = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const anchor = worldPoint(view, from);
  return { zoom: next, x: to.x - anchor.x * next, y: to.y - anchor.y * next };
}

export function fitBoard(nodes: BoardNode[], size: CanvasSize, heights: ReadonlyMap<string, number>, compact: boolean): BoardView | null {
  if (!nodes.length || !size.width || !size.height) return null;
  const left = Math.min(...nodes.map((node) => node.x));
  const top = Math.min(...nodes.map((node) => node.y));
  const width = Math.max(...nodes.map((node) => node.x + NODE_WIDTH[node.kind])) - left;
  const height = Math.max(...nodes.map((node) => node.y + (heights.get(node.id) || NODE_HEIGHT[node.kind]))) - top;
  const padding = compact ? 28 : 64;
  const above = compact ? 66 : 60;
  const below = compact ? 84 : 76;
  const zoom = clamp(Math.min((size.width - padding * 2) / width, (size.height - above - below) / height), MIN_ZOOM, 1);
  return {
    zoom,
    x: (size.width - width * zoom) / 2 - left * zoom,
    y: above + Math.max(0, (size.height - above - below - height * zoom) / 2) - top * zoom,
  };
}

export function focusBoardNode(node: BoardNode, size: CanvasSize, height: number | undefined, currentZoom: number): BoardView {
  const width = NODE_WIDTH[node.kind];
  const zoom = clamp(Math.min(Math.max(currentZoom, 0.85), (size.width - 36) / width), MIN_ZOOM, MAX_ZOOM);
  const availableHeight = size.height - 140;
  const padding = 64 + Math.max(0, (availableHeight - (height || NODE_HEIGHT[node.kind]) * zoom) / 2);
  return { zoom, x: (size.width - width * zoom) / 2 - node.x * zoom, y: padding - node.y * zoom };
}

export function connectBoardEdge(edges: BoardEdge[], source: LinkSource, target: LinkTarget, edgeId: string): BoardEdge[] {
  const kind = source.kind === 'prompt' ? 'prompt' : source.kind === 'model' ? 'chain' : 'image';
  if (!target.id || target.id === source.id || (kind === 'prompt') !== (target.port === 'prompt')) return edges;
  if (edges.some((edge) => edge.from === source.id && edge.to === target.id && edge.kind === kind)) return edges;
  const keep = kind === 'prompt' ? edges.filter((edge) => edge.to !== target.id || edge.kind !== 'prompt') : edges;
  return [...keep, { id: edgeId, from: source.id, to: target.id, kind, toPort: target.port }];
}
