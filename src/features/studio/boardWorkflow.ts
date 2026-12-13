import type { BoardEdge, BoardNode, ModelBoardNode, StudioBoard } from './board';

/** Соседние промпт и модель в ленте всегда вместе, даже если на холсте их добавили в разное время. */
export function orderedCards(nodes: BoardNode[], edges: BoardEdge[]): BoardNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const inputs = new Map<string, string[]>();
  const sources = new Set<string>();
  for (const edge of edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    const list = inputs.get(edge.to) ?? [];
    if (edge.kind === 'prompt') list.unshift(edge.from);
    else list.push(edge.from);
    inputs.set(edge.to, list);
    sources.add(edge.from);
  }
  const seen = new Set<string>();
  const result: BoardNode[] = [];
  function visit(node: BoardNode) {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    for (const source of inputs.get(node.id) ?? []) visit(byId.get(source)!);
    result.push(node);
  }
  for (const node of nodes) if (!sources.has(node.id)) visit(node);
  for (const node of nodes) visit(node);
  return result;
}

/** На доске с версиями Ctrl+Z отменяет раскладку, но не реальный запрос к агенту. */
export function restoreLayout(snapshot: StudioBoard, current: StudioBoard): StudioBoard {
  const known = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const recorded = new Map<string, ModelBoardNode>();
  for (const node of current.nodes) {
    if (node.kind === 'model' && (node.runIds?.length || node.runId)) recorded.set(node.id, node);
  }
  if (!recorded.size) return snapshot;
  const nodes = snapshot.nodes.map((node) => {
    const live = recorded.get(node.id);
    if (!live || node.kind !== 'model') return node;
    return { ...node, runIds: live.runIds, runId: live.runId, activeRunId: live.activeRunId,
      prompt: live.prompt, runComments: live.runComments, editParentId: live.editParentId };
  });
  const retained = new Set([...recorded.keys()].filter((id) => !known.has(id)));
  if (!retained.size) return { ...snapshot, nodes };
  const attached = current.edges.filter((edge) => retained.has(edge.to));
  const add = new Set([...retained, ...attached.map((edge) => edge.from)]);
  return {
    ...snapshot,
    nodes: [...nodes, ...current.nodes.filter((node) => add.has(node.id) && !known.has(node.id))],
    edges: [...snapshot.edges, ...attached],
  };
}

/** Запрещаем циклы в новых цепочках. Старые доски с циклом остаются доступны. */
export function wouldLoop(edges: BoardEdge[], from: string, to: string) {
  const successors = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== 'chain') continue;
    const next = successors.get(edge.from) ?? [];
    next.push(edge.to);
    successors.set(edge.from, next);
  }
  const seen = new Set([to]);
  for (const id of seen) {
    if (id === from) return true;
    for (const next of successors.get(id) ?? []) seen.add(next);
  }
  return false;
}
