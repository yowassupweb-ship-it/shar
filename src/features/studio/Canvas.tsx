import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronLeft, ChevronDown, CheckSquare, File, Folder, FolderKanban, FolderOpen, Hand, History, Image as ImageIcon, ImagePlus, LayoutGrid, ListChecks, Maximize, MessageSquare,
  Minus, MousePointer2, Plus, Redo2, StickyNote, Undo2, Wand2, X,
} from 'lucide-react';
import { CoreContour } from '@/shared/ui/CoreIcon';
import { coreApi, modelLabel, openCorePanel } from '@/features/core';
import { FileGlyph, kindOf, loadFolder, type CloudFile, type CloudFolder } from '@/features/files';
import { loadTasks, useTasks, type Task } from '@/features/tasks';
import { Menu, MenuItem, Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import { showToast } from '@/shared/ui/Toast';
import { boardId, normalizeBoard, type BoardEdge, type BoardNode, type FileBoardNode, type FolderBoardNode, type ImageBoardNode, type ModelBoardNode, type NoteBoardNode, type PromptBoardNode, type StudioBoard, type TaskBoardNode } from './board';
import { FileNodeView, FolderNodeView, ImageNodeView, ModelNodeView, NoteNodeView, PromptNodeView, TaskNodeView, type NodeActions } from './CanvasNodes';
import { studioApi, type StudioImage, type StudioMark, type StudioRef, type StudioRunBlock, type StudioState } from './api';

const W = { prompt: 320, image: 300, model: 460, note: 260, file: 280, task: 280, folder: 240 } as const;
const OUT_Y = { prompt: 76, image: 150, model: 174, note: 76, file: 76, task: 76, folder: 76 } as const;
const IN_Y = { prompt: 58, image: 174 } as const;
const LS_BOARD = 'nst:board:v2';
const lsBoardKey = (id: string) => `${LS_BOARD}:${id}`;
const STATUS_LABEL = { working: 'Рисует', done: 'Готово', failed: 'Ошибка' } as const;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const readLocal = (id: string): StudioBoard | null => {
  try { const raw = localStorage.getItem(lsBoardKey(id)); return raw ? normalizeBoard(JSON.parse(raw)) : null; } catch { return null; }
};
const persistBoard = (id: string, payload: StudioBoard) => {
  try { localStorage.setItem(lsBoardKey(id), JSON.stringify(payload)); } catch { /* без памяти */ }
  // Локальная копия — только на этом устройстве. Старый /api/studio/board
  // теперь означает активную доску, и писать туда из аварийного режима нельзя:
  // иначе стартовая заготовка затрёт настоящую раскладку.
  if (id === 'local') return;
  void studioApi.saveBoardDoc(id, payload).catch(() => undefined);
};
const stored = (key: string) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
const replaceVars = (text: string, values?: Record<string, string>) =>
  text.replace(/\{\{\s*([^{}]{1,60}?)\s*\}\}/g, (_all, name: string) => values?.[name.trim()] ?? '');

export interface RunInput {
  prompt: string;
  aspect: string;
  refs: string[];
  imageRefs: string[];
  parent: StudioImage | null;
  useStyle: boolean;
  model: string;
  effort: string;
  /** Чат цепочки: следующий вариант продолжает ту же переписку с памятью. */
  threadId?: string;
}

interface CanvasDefaults { model: string; effort: string }

function defaultsFor(state: StudioState): CanvasDefaults {
  const agent = state.agents[0];
  const models = agent?.models ?? [];
  const savedModel = stored('nst:model');
  const model = models.some((m) => m.id === savedModel) ? savedModel : (agent?.model || models[0]?.id || '');
  const savedEffort = stored('nst:effort');
  return { model, effort: ['low', 'medium', 'high'].includes(savedEffort) ? savedEffort : '' };
}

function starterBoard(defaults: CanvasDefaults): StudioBoard {
  const promptId = boardId('p');
  const modelId = boardId('m');
  return {
    nodes: [
      { id: promptId, kind: 'prompt', x: 100, y: 170, text: '' },
      { id: modelId, kind: 'model', x: 540, y: 210, model: defaults.model, effort: defaults.effort, aspect: '', useStyle: true },
    ],
    edges: [{ id: boardId('e'), from: promptId, to: modelId, kind: 'prompt', toPort: 'prompt' }],
    view: { x: 0, y: 0, zoom: 1 },
  };
}

const promptKey = (text: string) => text.trim().replace(/\s+/g, ' ');

/** Одна задача — одна цепочка: все генерации с одинаковым промптом собираются в один блок. */
function runGroups(runs: StudioRunBlock[]): Array<{ prompt: string; runs: StudioRunBlock[] }> {
  const map = new Map<string, StudioRunBlock[]>();
  for (const run of [...runs].sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))) {
    const key = promptKey(run.prompt) || run.id;
    const list = map.get(key) ?? [];
    list.push(run);
    map.set(key, list);
  }
  return Array.from(map.entries()).map(([prompt, list]) => ({ prompt: list[list.length - 1].prompt || (prompt === list[0].id ? '' : prompt), runs: list }));
}

function chainNodes(prompt: string, group: StudioRunBlock[], defaults: CanvasDefaults, x: number, y: number): { prompt: PromptBoardNode; model: ModelBoardNode; edges: BoardEdge[] } {
  const latest = group[group.length - 1];
  const promptNode: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x, y, text: prompt };
  const model: ModelBoardNode = {
    id: boardId('m'), kind: 'model', x: x + 40, y: y + 340,
    runIds: group.map((run) => run.id), activeRunId: latest.id, model: latest.model || defaults.model,
    effort: latest.effort || defaults.effort, aspect: latest.aspect, useStyle: latest.useStyle,
    refs: latest.refs.filter((r) => r.kindLabel !== 'Изображение').map((r) => r.id),
  };
  return {
    prompt: promptNode, model,
    edges: [{ id: boardId('e'), from: promptNode.id, to: model.id, kind: 'prompt', toPort: 'prompt' }],
  };
}

/** Старая история — на доску: одна цепочка на задачу (промпт), версии — галереей. */
function historyBoard(runs: StudioRunBlock[], defaults: CanvasDefaults): StudioBoard {
  const nodes: BoardNode[] = [];
  const edges: BoardEdge[] = [];
  const groups = runGroups(runs).slice(-16);
  groups.forEach((group, index) => {
    const col = index % 4;
    const row = Math.floor(index / 4);
    const chain = chainNodes(group.prompt, group.runs, defaults, 80 + col * 560, 100 + row * 780);
    nodes.push(chain.prompt, chain.model);
    edges.push(...chain.edges);
  });
  return { nodes, edges, view: { x: 0, y: 0, zoom: 0.8 } };
}

/**
 * На доске всегда остаются все запуски: если раскладка потерялась, очистилась
 * или пришла с другого устройства — блоки и промпты возвращаются из истории.
 * Запуски с одинаковым промптом считаются одной задачей и одной цепочкой.
 */
function mergeRuns(board: StudioBoard, runs: StudioRunBlock[], defaults: CanvasDefaults): { board: StudioBoard; changed: boolean } {
  const known = new Set<string>();
  for (const node of board.nodes) {
    if (node.kind !== 'model') continue;
    for (const id of node.runIds ?? (node.runId ? [node.runId] : [])) known.add(id);
  }
  const missing = runs.filter((run) => !known.has(run.id));
  if (!missing.length) return { board, changed: false };

  const nodes = [...board.nodes];
  const edges = [...board.edges];
  const chainByPrompt = new Map<string, number>();
  board.nodes.forEach((node, index) => {
    if (node.kind !== 'model') return;
    const edge = board.edges.find((e) => e.to === node.id && e.kind === 'prompt');
    const promptNode = edge ? board.nodes.find((n) => n.id === edge.from && n.kind === 'prompt') as PromptBoardNode | undefined : undefined;
    const key = promptKey(promptNode?.text || node.prompt || '');
    if (key) chainByPrompt.set(key, index);
  });

  const baseX = nodes.length ? Math.max(...nodes.map((n) => n.x + W[n.kind])) + 140 : 80;
  let created = 0;
  for (const group of runGroups(missing)) {
    const existingIndex = chainByPrompt.get(promptKey(group.prompt));
    if (existingIndex !== undefined) {
      const existing = nodes[existingIndex];
      if (existing.kind === 'model') {
        const ids = Array.from(new Set([...(existing.runIds ?? (existing.runId ? [existing.runId] : [])), ...group.runs.map((r) => r.id)]));
        nodes[existingIndex] = { ...existing, runIds: ids, activeRunId: group.runs[group.runs.length - 1].id };
      }
      continue;
    }
    const chain = chainNodes(group.prompt, group.runs, defaults, baseX + (created % 3) * 560, 120 + Math.floor(created / 3) * 800);
    nodes.push(chain.prompt, chain.model);
    edges.push(...chain.edges);
    chainByPrompt.set(promptKey(group.prompt), nodes.length - 1);
    created += 1;
  }
  return { board: { ...board, nodes, edges }, changed: true };
}

export function StudioCanvas({ state, runs, startRun, refineSeed, onRefineSeed, onOpenImage, onSaveMarks, onImageAdded, onRate, onFavorite, onRefresh, boardId: boardKey, boardTitle, mergeHistory, onOpenBoards }: {
  state: StudioState;
  runs: StudioRunBlock[];
  startRun: (input: RunInput) => Promise<StudioRunBlock>;
  refineSeed: { image: StudioImage; nonce: number } | null;
  onRefineSeed: () => void;
  onOpenImage: (id: string) => void;
  onSaveMarks: (image: StudioImage, marks: StudioMark[]) => Promise<void>;
  onImageAdded: (image: StudioImage) => void;
  onRate: (image: StudioImage, value: 1 | -1) => void;
  onFavorite: (image: StudioImage) => void;
  onRefresh: () => void;
  boardId: string;
  boardTitle: string;
  /** Только главная доска подхватывает все запуски из истории; у остальных своя раскладка. */
  mergeHistory: boolean;
  onOpenBoards: () => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [board, setBoard] = useState<StudioBoard>({ nodes: [], edges: [], view: { x: 0, y: 0, zoom: 1 } });
  const boardRef = useRef(board);
  const [view, setViewState] = useState<StudioBoard['view']>({ x: 0, y: 0, zoom: 1 });
  const viewRef = useRef(view);
  const [loaded, setLoaded] = useState(false);
  const [shouldFit, setShouldFit] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [past, setPast] = useState<StudioBoard[]>([]);
  const [future, setFuture] = useState<StudioBoard[]>([]);
  const [tool, setTool] = useState<'select' | 'hand'>('select');
  const [selected, setSelected] = useState<{ type: 'node' | 'edge'; id: string } | null>(null);
  const [panel, setPanel] = useState<'history' | null>(null);
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ nodeId: string; element: HTMLElement } | null>(null);
  const [galleryPick, setGalleryPick] = useState<null | { mode: 'new' | 'replace' | 'attach'; nodeId?: string }>(null);
  const [filePick, setFilePick] = useState<null | { folderOnly: boolean }>(null);
  const [taskPick, setTaskPick] = useState<null | { folderOnly: boolean }>(null);
  const [refsPickId, setRefsPickId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [connectFrom, setConnectFrom] = useState<{ nodeId: string; kind: BoardNode['kind'] } | null>(null);
  const [connectPoint, setConnectPoint] = useState<{ x: number; y: number } | null>(null);
  const [space, setSpace] = useState(false);
  const [starting, setStarting] = useState<Set<string>>(new Set());

  boardRef.current = board;
  viewRef.current = view;
  const dragRef = useRef<{ id: string; sx: number; sy: number; ox: number; oy: number; before: StudioBoard; moved: boolean } | null>(null);
  const panRef = useRef<{ sx: number; sy: number; vx: number; vy: number } | null>(null);
  const connectRef = useRef<{ nodeId: string; kind: BoardNode['kind'] } | null>(null);
  const fileMode = useRef<null | { mode: 'new' | 'replace' | 'attach'; nodeId?: string }>(null);
  const spaceRef = useRef(false);

  const models = state.agents[0]?.models ?? [];
  const agentOnline = Boolean(state.agents[0]?.nodeOnline);
  const agent = state.agents[0] ?? null;
  const defaults = useMemo(() => defaultsFor(state), [state]);
  const imagesById = useMemo(() => new Map(state.images.map((i) => [i.id, i])), [state.images]);
  const runsById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);
  const chainOf = (node: ModelBoardNode): StudioRunBlock[] =>
    (node.runIds ?? (node.runId ? [node.runId] : [])).map((id) => runsById.get(id)).filter((r): r is StudioRunBlock => Boolean(r));
  const activeOf = (node: ModelBoardNode): StudioRunBlock | undefined => {
    const ids = node.runIds ?? (node.runId ? [node.runId] : []);
    return runsById.get(node.activeRunId || ids[ids.length - 1] || '');
  };
  const selectedNode = selected?.type === 'node' ? board.nodes.find((n) => n.id === selected.id) : undefined;
  const selectedRun = selectedNode?.kind === 'model' ? activeOf(selectedNode) : undefined;
  const chatThread = selectedRun?.threadId || runs[0]?.threadId || state.threadId;

  // ── загрузка и сохранение доски ───────────────────────────────────────────
  useEffect(() => {
    if (!boardKey) return undefined;
    let alive = true;
    setLoaded(false);
    setPast([]);
    setFuture([]);
    setSelected(null);
    void (async () => {
      let server: StudioBoard | null = null;
      try {
        if (boardKey !== 'local') {
          const got = await studioApi.boardDoc(boardKey);
          server = normalizeBoard(got.board);
        }
      } catch { /* доска ещё не готова — локальная копия */ }
      if (!alive) return;
      const local = readLocal(boardKey);
      let next: StudioBoard;
      let fit = false;
      if (server && (server.nodes.length || server.edges.length)) next = server;
      else if (local && (local.nodes.length || local.edges.length)) next = local;
      else {
        next = mergeHistory && runs.length ? historyBoard(runs, defaults) : starterBoard(defaults);
        fit = true;
      }
      const merged = mergeHistory ? mergeRuns(next, runs, defaults) : { board: next, changed: false };
      if (merged.changed) next = merged.board;
      boardRef.current = next;
      setBoard(next);
      setViewState(next.view);
      setLoaded(true);
      setShouldFit(fit);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardKey]);

  // Запуски, пришедшие с другого устройства или из старой истории, всегда
  // возвращаются на главную доску: задача и её версии не теряются.
  useEffect(() => {
    if (!loaded || !mergeHistory) return undefined;
    const timer = window.setTimeout(() => {
      const merged = mergeRuns(boardRef.current, runs, defaults);
      if (merged.changed) {
        boardRef.current = merged.board;
        setBoard(merged.board);
      }
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [runs, loaded, mergeHistory, defaults]);

  useEffect(() => {
    if (!loaded || !shouldFit) return undefined;
    let tries = 0;
    let raf = 0;
    const attempt = () => {
      const rect = wrap.current?.getBoundingClientRect();
      if ((!rect || rect.width < 240 || rect.height < 240) && tries++ < 30) {
        raf = window.requestAnimationFrame(attempt);
        return;
      }
      setShouldFit(false);
      fitView();
    };
    raf = window.requestAnimationFrame(attempt);
    return () => window.cancelAnimationFrame(raf);
  }, [loaded, shouldFit]);

  useEffect(() => {
    if (!loaded || !boardKey) return undefined;
    const timer = window.setTimeout(() => {
      persistBoard(boardKey, { ...boardRef.current, view: viewRef.current });
    }, 700);
    return () => window.clearTimeout(timer);
  }, [board, view, loaded, boardKey]);

  // Ушли на другую доску — не теряем последние 700 мс правок.
  useEffect(() => {
    if (!boardKey) return undefined;
    return () => persistBoard(boardKey, { ...boardRef.current, view: viewRef.current });
  }, [boardKey]);

  // «Доработать» из галереи или листа картинки: находим цепочку, которой
  // принадлежит результат, и помечаем её следующую генерацию как правку.
  useEffect(() => {
    if (!refineSeed) return;
    const image = refineSeed.image;
    const owner = boardRef.current.nodes.find((n) => n.kind === 'model' && (n.runIds ?? (n.runId ? [n.runId] : [])).some((id) => runsById.get(id)?.image?.id === image.id)) as ModelBoardNode | undefined;
    if (owner) {
      const promptEdge = boardRef.current.edges.find((e) => e.to === owner.id && e.kind === 'prompt');
      const ownerRun = runs.find((r) => r.image?.id === image.id && (owner.runIds ?? (owner.runId ? [owner.runId] : [])).includes(r.id));
      mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === owner.id && n.kind === 'model' ? { ...n, activeRunId: ownerRun?.id ?? n.activeRunId, editParentId: image.id } : n)) }), false);
      setSelected({ type: 'node', id: owner.id });
      if (promptEdge) setFocusId(promptEdge.from);
      showToast('Следующая генерация станет правкой этой версии', 'info');
      onRefineSeed();
      window.requestAnimationFrame(() => focusNode(owner.id));
      return;
    }
    const center = viewCenter();
    const model: ModelBoardNode = {
      id: boardId('m'), kind: 'model', x: center.x, y: center.y,
      model: defaults.model, effort: defaults.effort, aspect: image.aspect || '', useStyle: true, editParentId: image.id,
    };
    const prompt: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x: model.x - 380, y: model.y - 30, text: '' };
    const edge: BoardEdge = { id: boardId('e'), from: prompt.id, to: model.id, kind: 'prompt', toPort: 'prompt' };
    mutate((b) => ({ ...b, nodes: [...b.nodes, model, prompt], edges: [...b.edges, edge] }));
    setSelected({ type: 'node', id: model.id });
    setFocusId(prompt.id);
    onRefineSeed();
    window.requestAnimationFrame(() => focusNode(model.id));
  }, [refineSeed?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── жесты: перетаскивание, панорама, соединение ──────────────────────────
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (panRef.current) {
        const p = panRef.current;
        setViewState((v) => ({ ...v, x: p.vx + (e.clientX - p.sx), y: p.vy + (e.clientY - p.sy) }));
      }
      if (dragRef.current) {
        const d = dragRef.current;
        const dx = (e.clientX - d.sx) / viewRef.current.zoom;
        const dy = (e.clientY - d.sy) / viewRef.current.zoom;
        if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
        const prev = boardRef.current;
        const next = { ...prev, nodes: prev.nodes.map((n) => (n.id === d.id ? { ...n, x: d.ox + dx, y: d.oy + dy } : n)) };
        boardRef.current = next;
        setBoard(next);
      }
      if (connectRef.current) {
        const rect = wrap.current?.getBoundingClientRect();
        if (rect) setConnectPoint({ x: (e.clientX - rect.left - viewRef.current.x) / viewRef.current.zoom, y: (e.clientY - rect.top - viewRef.current.y) / viewRef.current.zoom });
      }
    };
    const up = (e: PointerEvent) => {
      if (dragRef.current) {
        const d = dragRef.current;
        dragRef.current = null;
        if (d.moved) {
          setPast((p) => [...p.slice(-49), d.before]);
          setFuture([]);
        }
      }
      panRef.current = null;
      if (connectRef.current) {
        const source = connectRef.current;
        connectRef.current = null;
        setConnectFrom(null);
        setConnectPoint(null);
        const target = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-input-node]');
        if (!target) return;
        const to = target.dataset.inputNode || '';
        const port = target.dataset.inputPort === 'prompt' ? 'prompt' : 'image';
        if (!to || to === source.nodeId) return;
        if ((source.kind === 'prompt') !== (port === 'prompt')) {
          showToast(source.kind === 'prompt' ? 'Промпт входит только в порт «Промпт»' : 'Изображение входит только в порт «Изображение»', 'info');
          return;
        }
        mutate((b) => {
          let edges = b.edges.filter((edge) => !(edge.to === to && edge.kind === 'prompt'));
          edges = edges.filter((edge) => !(edge.from === source.nodeId && edge.to === to));
          const kind: BoardEdge['kind'] = source.kind === 'prompt' ? 'prompt' : source.kind === 'model' ? 'chain' : 'image';
          return { ...b, edges: [...edges, { id: boardId('e'), from: source.nodeId, to, kind, toPort: port }] };
        });
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable) return;
      e.preventDefault();
      spaceRef.current = true;
      setSpace(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      spaceRef.current = false;
      setSpace(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selected) {
        e.preventDefault();
        if (selected.type === 'edge') removeEdge(selected.id);
        else removeNode(selected.id);
        return;
      }
      if (e.key === 'Escape') { setSelected(null); setPanel(null); setConnectFrom(null); setConnectPoint(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // подписка на каждое изменение selected/past — обработчик всегда свежий

  function fitView() {
    const el = wrap.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nodes = boardRef.current.nodes;
    if (!nodes.length || rect.width < 240 || rect.height < 240) return;
    const minX = Math.min(...nodes.map((n) => n.x));
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + W[n.kind]));
    const maxY = Math.max(...nodes.map((n) => n.y + 420));
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const zoom = clamp(Math.min((rect.width - 150) / width, (rect.height - 150) / height), 0.3, 1);
    setViewState({ zoom, x: (rect.width - width * zoom) / 2 - minX * zoom, y: (rect.height - height * zoom) / 2 - minY * zoom });
  }

  function zoomAt(factor: number, px?: number, py?: number) {
    const rect = wrap.current?.getBoundingClientRect();
    if (!rect) return;
    const cx = px ?? rect.width / 2;
    const cy = py ?? rect.height / 2;
    const next = clamp(viewRef.current.zoom * factor, 0.25, 2);
    const wx = (cx - viewRef.current.x) / viewRef.current.zoom;
    const wy = (cy - viewRef.current.y) / viewRef.current.zoom;
    setViewState({ zoom: next, x: cx - wx * next, y: cy - wy * next });
  }

  useEffect(() => {
    const el = wrap.current;
    if (!el) return undefined;
    const handler = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const next = clamp(viewRef.current.zoom * Math.exp(-e.deltaY * 0.0015), 0.25, 2);
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const wx = (px - viewRef.current.x) / viewRef.current.zoom;
        const wy = (py - viewRef.current.y) / viewRef.current.zoom;
        setViewState({ zoom: next, x: px - wx * next, y: py - wy * next });
      } else {
        setViewState((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
      }
    };
    el.addEventListener('wheel', handler, { passive: false });
    return () => el.removeEventListener('wheel', handler);
  }, []);

  function canvasDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button === 1 || tool === 'hand' || spaceRef.current) {
      e.preventDefault();
      panRef.current = { sx: e.clientX, sy: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y };
      return;
    }
    if (e.target === e.currentTarget || (e.target as HTMLElement).closest('.nst-grid-svg')) setSelected(null);
  }

  // ── мутации доски ────────────────────────────────────────────────────────
  const mutate = useCallback((fn: (b: StudioBoard) => StudioBoard, history = true) => {
    const prev = boardRef.current;
    const next = fn(prev);
    if (next === prev) return;
    if (history) {
      setPast((p) => [...p.slice(-49), prev]);
      setFuture([]);
    }
    boardRef.current = next;
    setBoard(next);
  }, []);

  function undo() {
    if (!past.length) return;
    const prev = past[past.length - 1];
    setPast(past.slice(0, -1));
    setFuture((f) => [boardRef.current, ...f].slice(0, 50));
    boardRef.current = prev;
    setBoard(prev);
  }
  function redo() {
    if (!future.length) return;
    const next = future[0];
    setFuture(future.slice(1));
    setPast((p) => [...p.slice(-49), boardRef.current]);
    boardRef.current = next;
    setBoard(next);
  }

  const viewCenter = () => {
    const rect = wrap.current?.getBoundingClientRect();
    const cx = rect ? rect.width / 2 : 500;
    const cy = rect ? rect.height / 2 : 300;
    return { x: (cx - viewRef.current.x) / viewRef.current.zoom - 190, y: (cy - viewRef.current.y) / viewRef.current.zoom - 180 };
  };

  function focusNode(id: string) {
    const rect = wrap.current?.getBoundingClientRect();
    const node = boardRef.current.nodes.find((n) => n.id === id);
    if (!node || !rect) return;
    const zoom = Math.max(viewRef.current.zoom, 0.65);
    setViewState({ zoom, x: rect.width / 2 - (node.x + W[node.kind] / 2) * zoom, y: rect.height / 2 - (node.y + 180) * zoom });
    setSelected({ type: 'node', id });
  }

  const addPromptNode = (at: { x: number; y: number }, text = '') => {
    const node: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x: at.x, y: at.y, text };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    setSelected({ type: 'node', id: node.id });
    setFocusId(node.id);
    return node.id;
  };

  const addPromptFor = (model: ModelBoardNode) => {
    const id = addPromptNode({ x: model.x - 380, y: model.y - 30 });
    mutate((b) => ({ ...b, edges: [...b.edges, { id: boardId('e'), from: id, to: model.id, kind: 'prompt', toPort: 'prompt' }] }));
  };

  const addNoteNode = (at = viewCenter(), note?: { noteId: string; title: string; snippet?: string; updatedAt?: string }) => {
    const node: NoteBoardNode = { id: boardId('n'), kind: 'note', x: at.x, y: at.y, ...(note ?? {}) };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    setSelected({ type: 'node', id: node.id });
    setFocusId(node.id);
    return node.id;
  };

  const addFileNode = (file: CloudFile) => {
    const node: FileBoardNode = {
      id: boardId('f'), kind: 'file', x: viewCenter().x, y: viewCenter().y, fileId: file.id, name: file.name,
      url: file.url, fileType: file.fileType, mime: file.mimeType,
    };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    setSelected({ type: 'node', id: node.id });
  };

  const addTaskNode = (task: Task) => {
    const node: TaskBoardNode = {
      id: boardId('t'), kind: 'task', x: viewCenter().x, y: viewCenter().y, taskId: task.id, title: task.title,
      status: task.status, priority: task.priority, listId: task.listId || undefined,
    };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    setSelected({ type: 'node', id: node.id });
  };

  const addFolderNode = (folderKind: 'files' | 'tasks', folderId: string, name: string, count?: number) => {
    const node: FolderBoardNode = { id: boardId('d'), kind: 'folder', x: viewCenter().x, y: viewCenter().y, folderKind, folderId, name, count };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    setSelected({ type: 'node', id: node.id });
  };

  const addModelNode = (at = viewCenter()) => {
    const prompt: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x: at.x - 430, y: at.y - 40, text: '' };
    const model: ModelBoardNode = { id: boardId('m'), kind: 'model', x: at.x, y: at.y, model: defaults.model, effort: defaults.effort, aspect: '', useStyle: true };
    mutate((b) => ({
      ...b,
      nodes: [...b.nodes, prompt, model],
      edges: [...b.edges, { id: boardId('e'), from: prompt.id, to: model.id, kind: 'prompt', toPort: 'prompt' }],
    }));
    setSelected({ type: 'node', id: model.id });
    setFocusId(prompt.id);
  };

  const addImageNode = (image: StudioImage, at = viewCenter(), attachTo?: string) => {
    const node: ImageBoardNode = { id: boardId('i'), kind: 'image', x: at.x, y: at.y, imageId: image.id, label: image.name || undefined };
    mutate((b) => ({
      ...b,
      nodes: [...b.nodes, node],
      edges: attachTo ? [...b.edges, { id: boardId('e'), from: node.id, to: attachTo, kind: 'image', toPort: 'image' }] : b.edges,
    }));
    setSelected({ type: 'node', id: node.id });
  };

  function removeEdge(id: string) {
    mutate((b) => ({ ...b, edges: b.edges.filter((e) => e.id !== id) }));
    if (selected?.type === 'edge' && selected.id === id) setSelected(null);
  }

  function removeNode(id: string) {
    const node = boardRef.current.nodes.find((n) => n.id === id);
    if (node?.kind === 'model' && (node.runIds?.length || node.runId)) {
      showToast('Блок с результатами остаётся на доске — историю не удаляем', 'info');
      return;
    }
    if (node?.kind === 'prompt' && boardRef.current.edges.some((e) => e.from === id && boardRef.current.nodes.find((n) => n.id === e.to)?.kind === 'model')) {
      showToast('Промпт связан с задачей — сначала отключите его от модели', 'info');
      return;
    }
    mutate((b) => ({ ...b, nodes: b.nodes.filter((n) => n.id !== id), edges: b.edges.filter((e) => e.from !== id && e.to !== id) }));
    setSelected(null);
  }

  function duplicateNode(node: BoardNode) {
    if (node.kind === 'prompt') addPromptNode({ x: node.x + 40, y: node.y + 40 }, node.text);
    else if (node.kind === 'note') addNoteNode({ x: node.x + 40, y: node.y + 40 }, node.noteId ? { noteId: node.noteId, title: node.title || '', snippet: node.snippet, updatedAt: node.updatedAt } : undefined);
    else if (node.kind === 'file' || node.kind === 'task' || node.kind === 'folder') {
      const copy = { ...node, id: boardId(node.kind === 'file' ? 'f' : node.kind === 'task' ? 't' : 'd'), x: node.x + 40, y: node.y + 40 };
      mutate((b) => ({ ...b, nodes: [...b.nodes, copy] }));
      setSelected({ type: 'node', id: copy.id });
    }
    else if (node.kind === 'image') {
      const copy: ImageBoardNode = { ...node, id: boardId('i'), x: node.x + 40, y: node.y + 40 };
      mutate((b) => ({ ...b, nodes: [...b.nodes, copy] }));
      setSelected({ type: 'node', id: copy.id });
    } else {
      const copy: ModelBoardNode = {
        ...node, id: boardId('m'), x: node.x + 80, y: node.y + 100,
        runIds: undefined, activeRunId: undefined, runId: undefined, editParentId: undefined, prompt: undefined,
      };
      mutate((b) => ({ ...b, nodes: [...b.nodes, copy] }));
      setSelected({ type: 'node', id: copy.id });
    }
  }

  // ── запуск и окружение модели ────────────────────────────────────────────
  function inputsFor(node: ModelBoardNode) {
    const b = boardRef.current;
    const edges = b.edges.filter((e) => e.to === node.id);
    const promptNode = b.nodes.find((n) => n.kind === 'prompt' && edges.some((e) => e.kind === 'prompt' && e.from === n.id)) as PromptBoardNode | undefined;
    const prompt = promptNode ? replaceVars(promptNode.text, promptNode.values).trim() : '';
    const inputs = edges
      .filter((e) => e.kind === 'image' || e.kind === 'chain')
      .map((edge) => {
        const source = b.nodes.find((n) => n.id === edge.from);
        if (!source) return null;
        if (source.kind === 'image') {
          const image = imagesById.get(source.imageId);
          return image ? { edge, image, parent: false } : null;
        }
        if (source.kind === 'model') {
          const image = activeOf(source)?.image;
          return image ? { edge, image, parent: true } : null;
        }
        return null;
      })
      .filter((x): x is { edge: BoardEdge; image: StudioImage; parent: boolean } => Boolean(x));
    return { prompt, promptNode, inputs };
  }

  async function execute(node: ModelBoardNode, comment = '') {
    const { prompt, inputs } = inputsFor(node);
    if (!prompt) { showToast('Подключите промпт: потяните связь от узла «Промпт»', 'info'); return; }
    if (!agentOnline) { showToast('Нода не на связи — проверьте «Настройки → Ядро»', 'error'); return; }
    if (starting.has(node.id)) return;
    setStarting((s) => new Set(s).add(node.id));
    const editImage = node.editParentId ? imagesById.get(node.editParentId) : undefined;
    const parent = editImage ?? inputs.find((i) => i.parent)?.image ?? null;
    const imageRefs = inputs.filter((i) => !i.parent).map((i) => i.image.id).filter((id) => id !== parent?.id).slice(0, 6);
    const note = comment.trim();
    const finalPrompt = note ? `${prompt}\n\nЧто изменить в этом варианте: ${note}` : prompt;
    const chain = chainOf(node);
    const chainThread = chain.length ? chain[chain.length - 1].threadId : undefined;
    try {
      const run = await startRun({
        prompt: finalPrompt, aspect: node.aspect, refs: node.refs ?? [], imageRefs, parent, useStyle: true,
        model: node.model, effort: node.effort, threadId: chainThread,
      });
      mutate((b) => ({
        ...b,
        nodes: b.nodes.map((n) => (n.id === node.id && n.kind === 'model' ? {
          ...n,
          runIds: [...(n.runIds ?? (n.runId ? [n.runId] : [])), run.id],
          activeRunId: run.id,
          editParentId: undefined,
          prompt: finalPrompt,
          runComments: { ...(n.runComments || {}), [run.id]: note },
        } : n)),
      }));
      setSelected({ type: 'node', id: node.id });
      focusNode(node.id);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не получилось запустить', 'error');
    } finally {
      setStarting((s) => { const next = new Set(s); next.delete(node.id); return next; });
    }
  }

  function runNode(node: ModelBoardNode, comment = '') {
    void execute(node, comment);
  }

  function refineNode(node: ModelBoardNode) {
    const run = activeOf(node);
    if (!run?.image) { showToast('Сначала дождитесь результата', 'info'); return; }
    mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === node.id ? { ...n, editParentId: run.image!.id } : n)) }));
    const promptEdge = boardRef.current.edges.find((e) => e.to === node.id && e.kind === 'prompt');
    if (promptEdge) setFocusId(promptEdge.from);
    setSelected({ type: 'node', id: node.id });
    showToast('Следующая генерация станет правкой выбранной версии — опишите изменение в промпте', 'info');
  }

  function cancelEdit(node: ModelBoardNode) {
    mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === node.id ? { ...n, editParentId: undefined } : n)) }));
  }

  function selectRun(nodeId: string, runId: string) {
    mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === nodeId ? { ...n, activeRunId: runId } : n)) }), false);
    setSelected({ type: 'node', id: nodeId });
  }

  async function stopNode(node: ModelBoardNode) {
    const run = chainOf(node).find((r) => r.status === 'working') ?? activeOf(node);
    if (!run?.agentMessageId) return;
    try {
      await coreApi.cancel(run.agentMessageId);
      showToast('Останавливаю', 'info');
      window.setTimeout(onRefresh, 1200);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не получилось остановить', 'error');
    }
  }

  function ensureRunNode(run: StudioRunBlock): string {
    const existing = boardRef.current.nodes.find((n) => n.kind === 'model' && (n.runIds ?? (n.runId ? [n.runId] : [])).includes(run.id));
    if (existing) return existing.id;
    const key = promptKey(run.prompt);
    const sameTask = boardRef.current.nodes.find((n) => {
      if (n.kind !== 'model') return false;
      const edge = boardRef.current.edges.find((e) => e.to === n.id && e.kind === 'prompt');
      const promptNode = edge ? boardRef.current.nodes.find((p) => p.id === edge.from && p.kind === 'prompt') as PromptBoardNode | undefined : undefined;
      return promptKey(promptNode?.text || n.prompt || '') === key;
    }) as ModelBoardNode | undefined;
    if (sameTask) {
      mutate((b) => ({
        ...b,
        nodes: b.nodes.map((n) => (n.id === sameTask.id && n.kind === 'model' ? {
          ...n, runIds: [...(n.runIds ?? (n.runId ? [n.runId] : [])), run.id], activeRunId: run.id,
        } : n)),
      }), false);
      return sameTask.id;
    }
    const b = boardRef.current;
    const maxX = b.nodes.length ? Math.max(...b.nodes.map((n) => n.x + W[n.kind])) : 0;
    const x = Math.max(80, maxX + 140);
    const prompt: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x, y: 140, text: run.prompt };
    const model: ModelBoardNode = {
      id: boardId('m'), kind: 'model', x: x + 40, y: 430, runIds: [run.id], activeRunId: run.id,
      model: run.model || defaults.model, effort: run.effort || defaults.effort, aspect: run.aspect, useStyle: run.useStyle,
      refs: run.refs.filter((r) => r.kindLabel !== 'Изображение').map((r) => r.id),
    };
    const edges: BoardEdge[] = [{ id: boardId('e'), from: prompt.id, to: model.id, kind: 'prompt', toPort: 'prompt' }];
    mutate((prev) => ({ ...prev, nodes: [...prev.nodes, prompt, model], edges: [...prev.edges, ...edges] }), false);
    return model.id;
  }

  function openHistoryRun(run: StudioRunBlock) {
    const id = ensureRunNode(run);
    setSelected({ type: 'node', id });
    window.requestAnimationFrame(() => focusNode(id));
  }

  // ── загрузка картинки ────────────────────────────────────────────────────
  // Файл, брошенный на холст из проводника, — тот же путь, что и «с диска»:
  // загружаем в Шар и кладём узлом в точку, куда его отпустили.
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  function askFile(mode: 'new' | 'replace' | 'attach', nodeId?: string) {
    fileMode.current = { mode, nodeId };
    fileInput.current?.click();
  }

  function placementFor(nodeId?: string) {
    if (!nodeId) return viewCenter();
    const node = boardRef.current.nodes.find((n) => n.id === nodeId);
    if (!node || node.kind !== 'model') return viewCenter();
    return { x: node.x - 360, y: node.y + 70 };
  }

  async function uploadImageFile(file: File): Promise<StudioImage> {
    const { uploadFileWithProgress } = await import('@/shared/api/uploadFile');
    const up = await uploadFileWithProgress(file, () => undefined);
    const got = await studioApi.uploadPhoto(up.key, file.name);
    onImageAdded(got.image);
    return got.image;
  }

  async function uploadFile(file: File | undefined) {
    const target = fileMode.current;
    fileMode.current = null;
    if (!file || !target) return;
    try {
      const image = await uploadImageFile(file);
      if (target.mode === 'replace' && target.nodeId) {
        mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === target.nodeId && n.kind === 'image' ? { ...n, imageId: image.id, label: file.name } : n)) }));
      } else {
        addImageNode(image, placementFor(target.mode === 'attach' ? target.nodeId : undefined), target.mode === 'attach' ? target.nodeId : undefined);
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не загрузилось', 'error');
    }
  }

  const isImageFile = (file: File) => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name);
  const dragHasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

  function onDragOver(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  }

  function onDragEnter(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    setDropping(true);
  }

  function onDragLeave(e: React.DragEvent) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropping(false);
  }

  async function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropping(false);
    const files = Array.from(e.dataTransfer.files).filter(isImageFile);
    if (!files.length) {
      showToast('Нужна картинка: PNG, JPEG, WebP или GIF', 'info');
      return;
    }
    const rect = wrap.current?.getBoundingClientRect();
    const v = viewRef.current;
    const at = rect
      ? { x: (e.clientX - rect.left - v.x) / v.zoom, y: (e.clientY - rect.top - v.y) / v.zoom }
      : viewCenter();
    let added = 0;
    for (const [index, file] of files.entries()) {
      try {
        const image = await uploadImageFile(file);
        addImageNode(image, { x: at.x - 150 + index * 34, y: at.y - 110 + index * 34 });
        added += 1;
      } catch (err) {
        showToast(err instanceof Error ? err.message : `Не загрузилось: ${file.name}`, 'error');
      }
    }
    if (added) showToast(added === 1 ? 'Картинка добавлена на доску' : `Добавлено картинок: ${added}`, 'success');
  }

  function pickGallery(mode: 'new' | 'replace' | 'attach', nodeId?: string) {
    setGalleryPick({ mode, nodeId });
  }

  function chooseGalleryImage(image: StudioImage) {
    const target = galleryPick;
    setGalleryPick(null);
    if (!target) return;
    if (target.mode === 'replace' && target.nodeId) {
      mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === target.nodeId && n.kind === 'image' ? { ...n, imageId: image.id } : n)) }));
    } else {
      addImageNode(image, placementFor(target.mode === 'attach' ? target.nodeId : undefined), target.mode === 'attach' ? target.nodeId : undefined);
    }
  }

  // ── действия узлов ───────────────────────────────────────────────────────
  const actions: NodeActions = {
    select: (id) => setSelected({ type: 'node', id }),
    dragStart: (e, node) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('button,input,textarea,select,[data-no-drag]')) return;
      e.preventDefault();
      e.stopPropagation();
      dragRef.current = { id: node.id, sx: e.clientX, sy: e.clientY, ox: node.x, oy: node.y, before: boardRef.current, moved: false };
      setSelected({ type: 'node', id: node.id });
    },
    connectStart: (e, node) => {
      e.preventDefault();
      e.stopPropagation();
      connectRef.current = { nodeId: node.id, kind: node.kind };
      setConnectFrom({ nodeId: node.id, kind: node.kind });
      const p = { x: node.x + W[node.kind], y: node.y + OUT_Y[node.kind] };
      setConnectPoint(p);
    },
    menu: (e, node) => setNodeMenu({ nodeId: node.id, element: e.currentTarget as HTMLElement }),
    updatePrompt: (id, text) => mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === id && n.kind === 'prompt' ? { ...n, text } : n)) }), false),
    setNote: (id, note) => mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === id && n.kind === 'note' ? { ...n, noteId: note.id, title: note.title, snippet: note.snippet, updatedAt: note.updatedAt ?? undefined } : n)) }), false),
    updatePromptValue: (id, name, value) => mutate((b) => ({
      ...b, nodes: b.nodes.map((n) => (n.id === id && n.kind === 'prompt' ? { ...n, values: { ...(n.values || {}), [name]: value } } : n)),
    }), false),
    updateModel: (id, patch) => mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === id && n.kind === 'model' ? { ...n, ...patch } : n)) }), false),
    run: runNode,
    stop: (node) => void stopNode(node),
    refine: refineNode,
    cancelEdit,
    addPrompt: addPromptFor,
    addImage: (node) => pickGallery('attach', node.id),
    pickRefs: (node) => setRefsPickId(node.id),
    removeEdge,
    selectRun,
    rate: (image, value) => onRate(image, value),
    favorite: (image) => onFavorite(image),
    openImage: onOpenImage,
    saveMarks: (image, marks) => onSaveMarks(image, marks),
    chat: (threadId) => openCorePanel(threadId),
    replaceImage: (node) => askFile('replace', node.id),
    pickImage: (node) => pickGallery('replace', node.id),
  };

  // ── история и проверка ───────────────────────────────────────────────────

  return (
    <div className="nst-canvas-wrap" ref={wrap} data-tool={tool} data-space={space || undefined}
      onPointerDown={canvasDown} onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} tabIndex={-1}>
      <svg className="nst-grid-svg" aria-hidden="true">
        <defs>
          <pattern id="nst-grid-dots" width={24} height={24} patternUnits="userSpaceOnUse"
            x={view.x % 24} y={view.y % 24}>
            <circle cx={1.1} cy={1.1} r={1.1} fill="var(--border-color)" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#nst-grid-dots)" />
      </svg>

      {dropping && (
        <div className="nst-dropzone" role="status">
          <span className="nst-dropzone-icon"><ImagePlus size={22} aria-hidden="true" /></span>
          <b>Отпустите картинку на доску</b>
          <span>PNG, JPEG, WebP или GIF</span>
        </div>
      )}

      <div className="nst-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
        <svg className="nst-edges" width="1" height="1" aria-hidden="true">
          {board.edges.map((edge) => {
            const from = board.nodes.find((n) => n.id === edge.from);
            const to = board.nodes.find((n) => n.id === edge.to);
            if (!from || !to || to.kind !== 'model') return null;
            const p1 = { x: from.x + W[from.kind], y: from.y + OUT_Y[from.kind] };
            const p2 = { x: to.x, y: to.y + (edge.toPort === 'prompt' ? IN_Y.prompt : IN_Y.image) };
            const bend = Math.max(70, Math.abs(p2.x - p1.x) * 0.42);
            const d = `M ${p1.x} ${p1.y} C ${p1.x + bend} ${p1.y}, ${p2.x - bend} ${p2.y}, ${p2.x} ${p2.y}`;
            return (
              <g key={edge.id} className="nst-edge" data-kind={edge.kind} data-selected={selected?.type === 'edge' && selected.id === edge.id || undefined}>
                <path className="nst-edge-hit" d={d} onPointerDown={(e) => { e.stopPropagation(); setSelected({ type: 'edge', id: edge.id }); }} />
                <path className="nst-edge-line" d={d} />
                {selected?.type === 'edge' && selected.id === edge.id && (
                  <g className="nst-edge-del" onPointerDown={(e) => { e.stopPropagation(); removeEdge(edge.id); }} role="button" aria-label="Удалить связь">
                    <circle cx={(p1.x + p2.x) / 2} cy={(p1.y + p2.y) / 2} r="10" />
                    <path d={`M ${(p1.x + p2.x) / 2 - 3.5} ${(p1.y + p2.y) / 2 - 3.5} L ${(p1.x + p2.x) / 2 + 3.5} ${(p1.y + p2.y) / 2 + 3.5} M ${(p1.x + p2.x) / 2 + 3.5} ${(p1.y + p2.y) / 2 - 3.5} L ${(p1.x + p2.x) / 2 - 3.5} ${(p1.y + p2.y) / 2 + 3.5}`} />
                  </g>
                )}
              </g>
            );
          })}
          {connectFrom && connectPoint && (() => {
            const from = board.nodes.find((n) => n.id === connectFrom.nodeId);
            if (!from) return null;
            const p1 = { x: from.x + W[from.kind], y: from.y + OUT_Y[from.kind] };
            const bend = Math.max(70, Math.abs(connectPoint.x - p1.x) * 0.42);
            return <path className="nst-edge-temp" d={`M ${p1.x} ${p1.y} C ${p1.x + bend} ${p1.y}, ${connectPoint.x - bend} ${connectPoint.y}, ${connectPoint.x} ${connectPoint.y}`} />;
          })()}
        </svg>

        {board.nodes.map((node) => {
          if (node.kind === 'prompt') {
            return <PromptNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} focus={focusId === node.id} />;
          }
          if (node.kind === 'note') {
            return <NoteNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} focus={focusId === node.id} />;
          }
          if (node.kind === 'file') {
            return <FileNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} />;
          }
          if (node.kind === 'task') {
            return <TaskNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} />;
          }
          if (node.kind === 'folder') {
            return <FolderNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} />;
          }
          if (node.kind === 'image') {
            return <ImageNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions} image={imagesById.get(node.imageId)} />;
          }
          const run = activeOf(node);
          const chain = chainOf(node);
          const edges = board.edges.filter((e) => e.to === node.id);
          const promptNode = board.nodes.find((n) => n.kind === 'prompt' && edges.some((e) => e.kind === 'prompt' && e.from === n.id)) as PromptBoardNode | undefined;
          const inputs = edges.filter((e) => e.kind === 'image' || e.kind === 'chain').map((edge) => {
            const source = board.nodes.find((n) => n.id === edge.from);
            if (!source) return { edge };
            if (source.kind === 'image') return { edge, image: imagesById.get(source.imageId) };
            const sourceRun = source.kind === 'model' ? activeOf(source) : undefined;
            return { edge, image: sourceRun?.image ?? undefined };
          });
          return (
            <ModelNodeView key={node.id} node={node} selected={selected?.type === 'node' && selected.id === node.id} actions={actions}
              run={run} chainRuns={chain} promptNode={promptNode} inputs={inputs} refCount={node.refs?.length ?? 0}
              starting={starting.has(node.id)} agentOnline={agentOnline} models={models} />
          );
        })}
      </div>

      <div className="nst-canvas-top">
        <button type="button" className="nst-canvas-title" onClick={onOpenBoards} title="Список досок">
          <LayoutGrid size={14} aria-hidden="true" />
          <span className="nst-canvas-title-name">{boardTitle || 'Доска'}</span>
          <ChevronDown size={13} aria-hidden="true" />
          <span>{board.nodes.length}</span>
        </button>
        <div className="nst-canvas-top-actions">
          <button type="button" className="nst-tool-btn" onClick={() => setPanel('history')}><History size={14} aria-hidden="true" /> История</button>
          {chatThread && <button type="button" className="nst-tool-btn" onClick={() => openCorePanel(chatThread)} title="Открыть чат выбранной задачи в боковой панели «Ядра»"><MessageSquare size={14} aria-hidden="true" /> Чат</button>}
        </div>
      </div>

      <div className="nst-toolbar" role="toolbar" aria-label="Инструменты доски">
        <button type="button" className="nst-tool" aria-pressed={tool === 'select'} aria-label="Выбор" title="Выбор (V)" onClick={() => setTool('select')}><MousePointer2 size={16} /></button>
        <button type="button" className="nst-tool" aria-pressed={tool === 'hand'} aria-label="Рука" title="Рука (H, или пробел)" onClick={() => setTool('hand')}><Hand size={16} /></button>
        <span className="nst-tool-sep" />
        <button type="button" className="nst-tool" aria-label="Добавить узел" title="Добавить узел" onClick={(e) => setAddMenu(e.currentTarget)}><Plus size={17} /></button>
        <button type="button" className="nst-tool" aria-label="Заметка" title="Добавить заметку" onClick={() => addNoteNode()}><StickyNote size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Отменить" title="Отменить (Ctrl+Z)" disabled={!past.length} onClick={undo}><Undo2 size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Повторить" title="Повторить (Ctrl+Shift+Z)" disabled={!future.length} onClick={redo}><Redo2 size={16} /></button>
        <span className="nst-tool-sep" />
        <button type="button" className="nst-tool" aria-label="Уменьшить" title="Уменьшить" onClick={() => zoomAt(1 / 1.2)}><Minus size={16} /></button>
        <button type="button" className="nst-zoom" aria-label="Сбросить масштаб" title="Сбросить масштаб" onClick={() => zoomAt(1 / view.zoom)}>{Math.round(view.zoom * 100)}%</button>
        <button type="button" className="nst-tool" aria-label="Увеличить" title="Увеличить" onClick={() => zoomAt(1.2)}><Plus size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Показать всё" title="Показать всё" onClick={fitView}><Maximize size={16} /></button>
      </div>

      {addMenu && (
        <Menu anchor={{ element: addMenu, align: 'start', side: 'above' }} onClose={() => setAddMenu(null)} label="Добавить узел" compact>
          <MenuItem icon={<CoreContour size={15} />} onSelect={() => { setAddMenu(null); addModelNode(); }}>Модель и промпт</MenuItem>
          <MenuItem icon={<Plus size={15} />} onSelect={() => { setAddMenu(null); addPromptNode(viewCenter()); }}>Промпт</MenuItem>
          <MenuItem icon={<StickyNote size={15} />} onSelect={() => { setAddMenu(null); addNoteNode(); }}>Заметка</MenuItem>
          <div className="nx-menu-sep" />
          <div className="nx-menu-label">Файлы</div>
          <MenuItem icon={<File size={15} />} onSelect={() => { setAddMenu(null); setFilePick({ folderOnly: false }); }}>Файл</MenuItem>
          <MenuItem icon={<Folder size={15} />} onSelect={() => { setAddMenu(null); setFilePick({ folderOnly: true }); }}>Папка</MenuItem>
          <div className="nx-menu-label">Задачи</div>
          <MenuItem icon={<CheckSquare size={15} />} onSelect={() => { setAddMenu(null); setTaskPick({ folderOnly: false }); }}>Задача</MenuItem>
          <MenuItem icon={<Folder size={15} />} onSelect={() => { setAddMenu(null); setTaskPick({ folderOnly: true }); }}>Папка задач</MenuItem>
          <div className="nx-menu-sep" />
          <MenuItem icon={<ImagePlus size={15} />} onSelect={() => { setAddMenu(null); askFile('new'); }}>Изображение с диска</MenuItem>
          <MenuItem icon={<ImageIcon size={15} />} onSelect={() => { setAddMenu(null); pickGallery('new'); }}>Из галереи</MenuItem>
        </Menu>
      )}

      {nodeMenu && (() => {
        const node = board.nodes.find((n) => n.id === nodeMenu.nodeId);
        if (!node) return null;
        const run = node.kind === 'model' ? activeOf(node) : undefined;
        const locked = (node.kind === 'model' && (node.runIds?.length || node.runId)) ||
          (node.kind === 'prompt' && board.edges.some((e) => e.from === node.id && board.nodes.find((n) => n.id === e.to)?.kind === 'model'));
        return (
          <Menu anchor={{ element: nodeMenu.element, align: 'end', side: 'below' }} onClose={() => setNodeMenu(null)} label="Действия с узлом" compact>
            <MenuItem icon={<Plus size={15} />} onSelect={() => { setNodeMenu(null); duplicateNode(node); }}>Дублировать</MenuItem>
            {node.kind === 'model' && run?.image && <MenuItem icon={<Wand2 size={15} />} onSelect={() => { setNodeMenu(null); refineNode(node); }}>Доработать</MenuItem>}
            {node.kind === 'model' && run?.image && <MenuItem icon={<ImageIcon size={15} />} onSelect={() => { setNodeMenu(null); onOpenImage(run.image!.id); }}>Сведения о картинке</MenuItem>}
            {node.kind === 'model' && run && <MenuItem icon={<MessageSquare size={15} />} onSelect={() => { setNodeMenu(null); openCorePanel(run.threadId); }}>Чат агента</MenuItem>}
            {!locked && <MenuItem icon={<X size={15} />} tone="danger" onSelect={() => { setNodeMenu(null); removeNode(node.id); }}>Убрать с доски</MenuItem>}
          </Menu>
        );
      })()}

      {panel === 'history' && (
        <HistoryPanel runs={runs} onClose={() => setPanel(null)} onOpen={openHistoryRun}
          onChat={() => chatThread && openCorePanel(chatThread)} />
      )}

      {galleryPick && (
        <Sheet title={galleryPick.mode === 'attach' ? 'Добавить изображение во вход' : galleryPick.mode === 'replace' ? 'Заменить изображение' : 'Изображение из галереи'}
          onClose={() => setGalleryPick(null)}
          footer={(<><button type="button" className="nx-ghost" onClick={() => { setGalleryPick(null); askFile(galleryPick.mode === 'attach' ? 'attach' : galleryPick.mode === 'replace' ? 'replace' : 'new', galleryPick.nodeId); }}><ImagePlus size={14} /> Загрузить с диска</button><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={() => setGalleryPick(null)}>Закрыть</button></>)}>
          {state.images.length ? (
            <div className="nst-gallery-pick">
              {state.images.map((image) => (
                <button key={image.id} type="button" className="nst-gallery-item" onClick={() => chooseGalleryImage(image)} title={image.prompt}>
                  <img src={image.url} alt={image.prompt} loading="lazy" />
                </button>
              ))}
            </div>
          ) : (
            <p className="nst-hint">В галерее пока пусто. Загрузите картинку с диска — она появится и здесь, и в галерее.</p>
          )}
        </Sheet>
      )}

      {refsPickId && (() => {
        const node = board.nodes.find((n) => n.id === refsPickId && n.kind === 'model') as ModelBoardNode | undefined;
        if (!node) return null;
        return <RefsPickSheet node={node} refs={state.refs} onClose={() => setRefsPickId(null)}
          onSave={(ids) => { mutate((b) => ({ ...b, nodes: b.nodes.map((n) => (n.id === node.id && n.kind === 'model' ? { ...n, refs: ids } : n)) })); setRefsPickId(null); }} />;
      })()}

      {filePick && (
        <FilePicker folderOnly={filePick.folderOnly} onClose={() => setFilePick(null)}
          onFile={(file) => { addFileNode(file); setFilePick(null); }}
          onFolder={(id, name) => { addFolderNode('files', id, name); setFilePick(null); }} />
      )}
      {taskPick && (
        <TaskPicker folderOnly={taskPick.folderOnly} onClose={() => setTaskPick(null)}
          onTask={(task) => { addTaskNode(task); setTaskPick(null); }}
          onFolder={(id, name, count) => { addFolderNode('tasks', id, name, count); setTaskPick(null); }} />
      )}

      <input ref={fileInput} type="file" accept="image/*" hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; void uploadFile(file); }} />

      {agent && !agent.nodeOnline && <div className="nst-canvas-note" role="status">Нода не на связи: запуски не пройдут, пока не подключите агента в «Настройки → Ядро».</div>}
      {!agent && <div className="nst-canvas-note" role="status">Подключите GPT в «Настройки → Ядро», чтобы рисовать.</div>}
    </div>
  );
}

// ── панель истории ──────────────────────────────────────────────────────────

function RefsPickSheet({ node, refs, onClose, onSave }: {
  node: ModelBoardNode;
  refs: StudioRef[];
  onClose: () => void;
  onSave: (ids: string[]) => void;
}) {
  const [picked, setPicked] = useState<string[]>(node.refs ?? []);
  const toggle = (id: string) => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(0, 6)));
  return (
    <Sheet title="Референсы блока" onClose={onClose}
      footer={(<><span className="nst-hint">{picked.length} из 6</span><span style={{ flex: 1 }} /><button type="button" className="nx-ghost" onClick={onClose}>Отмена</button><button type="button" className="nx-primary" onClick={() => onSave(picked)}>Готово</button></>)}>
      {refs.length ? (
        <div className="nst-refpick">
          {refs.map((ref) => {
            const on = picked.includes(ref.id);
            return (
              <button key={ref.id} type="button" className="nst-refpick-item" aria-pressed={on} onClick={() => toggle(ref.id)}>
                <img src={ref.url} alt="" /><span><b>{ref.name}</b><small>{ref.kindLabel}{(ref.images?.length || 1) > 1 ? ` · ${ref.images.length} фото` : ''}</small></span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="nst-hint">В библиотеке пока нет референсов. Добавьте их на вкладке «Референсы» — они станут доступны блокам.</p>
      )}
    </Sheet>
  );
}

// ── выбор файлов и задач ───────────────────────────────────────────────────

function FilePicker({ folderOnly, onClose, onFile, onFolder }: {
  folderOnly: boolean;
  onClose: () => void;
  onFile: (file: CloudFile) => void;
  onFolder: (id: string, name: string) => void;
}) {
  const [folderId, setFolderId] = useState<string | null>(null);
  const [trail, setTrail] = useState<Array<{ id: string | null; name: string }>>([{ id: null, name: 'Файлы' }]);
  const [data, setData] = useState<{ folders: CloudFolder[]; files: CloudFile[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadFolder(folderId, { force: true })
      .then((d) => { if (alive) setData(d); })
      .catch(() => { if (alive) setData({ folders: [], files: [] }); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [folderId]);

  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (name: string) => words.every((w) => name.toLowerCase().includes(w));
  const folders = (data?.folders ?? []).filter((f) => match(f.name));
  const files = folderOnly ? [] : (data?.files ?? []).filter((f) => match(f.name));
  const current = trail[trail.length - 1];
  const enter = (folder: CloudFolder) => { setTrail((t) => [...t, { id: folder.id, name: folder.name }]); setFolderId(folder.id); setQ(''); };
  const back = () => { const next = trail.slice(0, -1); setTrail(next); setFolderId(next[next.length - 1]?.id ?? null); setQ(''); };

  return (
    <Sheet title={folderOnly ? 'Выберите папку' : 'Выберите файл'} onClose={onClose}
      footer={(<><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={onClose}>Закрыть</button></>)}>
      <div className="nst-entitypick">
        <div className="nst-entitybar">
          {trail.length > 1 && <button type="button" className="nst-entityback" aria-label="Наверх" onClick={back}><ChevronLeft size={15} /></button>}
          {current.id !== null && <b title={current.name}>{current.name}</b>}
          <SearchField value={q} onChange={setQ} placeholder="Поиск файлов и папок" label="Поиск по файлам" />
        </div>
        {loading && !data ? <p className="nst-hint">Загружаю…</p> : (
          <div className="nst-entitylist">
            {folders.map((folder) => (
              <button key={folder.id} type="button" onClick={() => enter(folder)}>
                <span className="nst-entityicon"><FolderOpen size={16} /></span>
                <span><b>{folder.name}</b><small>папка{folder.fileCount ? ` · ${folder.fileCount} файлов` : ''}</small></span>
              </button>
            ))}
            {files.map((file) => {
              const kind = kindOf(file.name, file.fileType, file.mimeType);
              return (
                <button key={file.id} type="button" onClick={() => onFile(file)}>
                  <FileGlyph name={file.name} kind={kind} size="sm" />
                  <span><b>{file.name}</b><small>{kind}</small></span>
                </button>
              );
            })}
            {!folders.length && !files.length && <p className="nst-hint">Ничего не нашлось.</p>}
          </div>
        )}
        {folderOnly && folderId && (
          <button type="button" className="nx-primary nst-entityadd" onClick={() => onFolder(folderId, current.name)}>
            <FolderOpen size={14} /> Добавить папку «{current.name}»
          </button>
        )}
      </div>
    </Sheet>
  );
}

const TASK_STATUS_LABEL: Record<string, string> = {
  pending: 'в ожидании', 'in-progress': 'в работе', review: 'на проверке', approval: 'на согласовании',
  approved: 'согласовано', stuck: 'застряла', cancelled: 'отменена', todo: 'к выполнению',
};
const TASK_PRIORITY_LABEL: Record<string, string> = { high: 'высокий', medium: 'обычный', low: 'низкий' };

function TaskPicker({ folderOnly, onClose, onTask, onFolder }: {
  folderOnly: boolean;
  onClose: () => void;
  onTask: (task: Task) => void;
  onFolder: (id: string, name: string, count: number) => void;
}) {
  const tasks = useTasks((s) => s.tasks);
  const lists = useTasks((s) => s.lists);
  const phase = useTasks((s) => s.phase);
  const [q, setQ] = useState('');
  const [listId, setListId] = useState('all');

  useEffect(() => { if (phase !== 'ready') void loadTasks(); }, [phase]);

  const all = Object.values(tasks).filter((t) => !t.archived);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter((t) => {
    if (listId !== 'all' && String(t.listId || '') !== listId) return false;
    return words.every((w) => t.title.toLowerCase().includes(w));
  }).sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  const countFor = (id: string) => all.filter((t) => String(t.listId || '') === id).length;

  return (
    <Sheet title={folderOnly ? 'Выберите папку задач' : 'Выберите задачу'} onClose={onClose}
      footer={(<><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={onClose}>Закрыть</button></>)}>
      <div className="nst-entitypick">
        <div className="nst-entitybar">
          <SearchField value={q} onChange={setQ} placeholder="Поиск задач" label="Поиск по задачам" />
        </div>
        {folderOnly ? (
          <div className="nst-entitylist">
            {lists.map((list) => (
              <button key={list.id} type="button" onClick={() => onFolder(list.id, list.name, countFor(list.id))}>
                <span className="nst-entityicon"><FolderKanban size={16} /></span>
                <span><b>{list.name}</b><small>папка · {countFor(list.id)}</small></span>
              </button>
            ))}
            {!lists.length && <p className="nst-hint">Папок задач пока нет.</p>}
          </div>
        ) : (
          <>
            <Select label="Папка задач Шара" value={listId} onChange={setListId}
              groups={[{ options: [{ value: 'all', label: 'Все задачи' }, ...lists.map((l) => ({ value: l.id, label: l.name }))] }]} />
            {phase === 'loading' && !all.length ? <p className="nst-hint">Загружаю задачи…</p> : (
              <div className="nst-entitylist">
                {shown.map((task) => (
                  <button key={task.id} type="button" onClick={() => onTask(task)}>
                    <span className="nst-entityicon"><ListChecks size={16} /></span>
                    <span><b>{task.title}</b><small>{[TASK_STATUS_LABEL[task.status || ''] || task.status, TASK_PRIORITY_LABEL[task.priority || ''] || task.priority].filter(Boolean).join(' · ') || 'задача'}</small></span>
                  </button>
                ))}
                {!shown.length && <p className="nst-hint">Ничего не нашлось.</p>}
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}

function HistoryPanel({ runs, onClose, onOpen, onChat }: {
  runs: StudioRunBlock[];
  onClose: () => void;
  onOpen: (run: StudioRunBlock) => void;
  onChat: () => void;
}) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return runs.filter((run) => words.every((w) => `${run.prompt} ${run.model}`.toLowerCase().includes(w)));
  }, [runs, q]);
  return (
    <aside className="nst-panel" aria-label="История генераций">
      <header className="nst-panel-head">
        <b><History size={15} aria-hidden="true" /> История <span>{runs.length}</span></b>
        <button type="button" className="nx-icon-btn" aria-label="Закрыть историю" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="nst-panel-search"><SearchField value={q} onChange={setQ} placeholder="Поиск по запросам" label="Поиск по истории" /></div>
      {!shown.length ? <p className="nst-hint">Пока пусто. Каждый запуск появится здесь и на доске.</p> : (
        <ol className="nst-history-list">
          {shown.map((run) => (
            <li key={run.id}>
              <button type="button" className="nst-history-row" data-status={run.status} onClick={() => onOpen(run)}>
                <span className="nst-history-thumb">
                  {run.image ? <img src={run.image.url} alt="" loading="lazy" /> : <span data-status={run.status} />}
                </span>
                <span className="nst-history-text">
                  <b>{run.prompt.length > 110 ? `${run.prompt.slice(0, 110)}…` : run.prompt}</b>
                  <small>{STATUS_LABEL[run.status]}{run.model ? ` · ${modelLabel(run.model)}` : ''}{run.effort ? ` · ${run.effort}` : ''} · {fmt(run.createdAt)}</small>
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      <footer className="nst-panel-foot"><button type="button" className="nx-ghost" onClick={onChat}><MessageSquare size={14} /> Чат задачи</button></footer>
    </aside>
  );
}
