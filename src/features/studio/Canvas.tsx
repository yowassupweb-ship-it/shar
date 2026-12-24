import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  AlertCircle, Blocks, Copy, ChevronDown, LayoutTemplate, CheckSquare, File, Folder, Hand, History, Image as ImageIcon, ImagePlus, LayoutGrid, Maximize, MessageSquare,
  LoaderCircle, Minus, MousePointer2, Plus, Redo2, Search, StickyNote, Undo2, Wand2, X,
} from 'lucide-react';
import { CoreContour } from '@/shared/ui/CoreIcon';
import { coreApi, modelLabel, openCorePanel } from '@/features/core';
import type { CloudFile } from '@/features/files';
import type { Task } from '@/features/tasks';
import { Menu, MenuItem, Sheet } from '@/shared/ui/overlay';
import { SearchField } from '@/shared/ui/SearchField';
import { lazyComponent } from '@/shared/ui/lazy';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { boardId, emptyBoard, normalizeBoard, type BoardEdge, type BoardNode, type FileBoardNode, type FolderBoardNode, type ImageBoardNode, type ModelBoardNode, type NoteBoardNode, type PromptBoardNode, type StudioBoard, type BoardView, type TaskBoardNode } from './board';
import { FileNodeView, FolderNodeView, ImageNodeView, ModelNodeView, NoteNodeView, PromptNodeView, TaskNodeView, type NodeActions } from './CanvasNodes';
import { studioApi, type StudioImage, type StudioMark, type StudioRef, type StudioRunBlock, type StudioAgent, type StudioState } from './api';
import { connectBoardEdge, edgePoints, fitBoard, focusBoardNode, isLinkSource, linkCurve, NODE_WIDTH as W, worldPoint, zoomBetween, type LinkSource, type LinkTarget, type Point } from './boardGeometry';
import { boardSaveError, boardSaveStatus, cacheServerBoard, flushBoardSave, readBoardCache, readBoardDoc, readBoardView, scheduleBoardSave, storeBoardView, watchBoardSave } from './boardStorage';
import { useCanvasInteractions } from './useCanvasInteractions';
import { FindNodeSheet } from './FindNodeSheet';
import { arrangeNodes } from './boardLayout';
import { orderedCards, restoreLayout, wouldLoop } from './boardWorkflow';
import { resolvePrompt, type StudioTemplate } from './promptTemplates';

const TemplateSheet = lazyComponent(() => import('./TemplateSheet'));

const FilePicker = lazyComponent(() => import('./EntityPickers').then(({ FilePicker }) => ({ default: FilePicker })));
const TaskPicker = lazyComponent(() => import('./EntityPickers').then(({ TaskPicker }) => ({ default: TaskPicker })));

const STATUS_LABEL = { working: 'Рисует', done: 'Готово', failed: 'Ошибка' } as const;
const NO_EDGES: BoardEdge[] = [];
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const stored = (key: string) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };

export interface RunInput {
  prompt: string;
  aspect: string;
  refs: string[];
  imageRefs: string[];
  parent: StudioImage | null;
  useStyle: boolean;
  /** Генератор (codex / ideogram) и модель. */
  agent: string;
  model: string;
  effort: string;
  /** Чат цепочки: следующий вариант продолжает ту же переписку с памятью. */
  threadId?: string;
}

const MAX_BOARD_NODES = 200;
const MAX_BOARD_EDGES = 400;

export interface ImageModelOption { id: string; label: string; agent: string; model: string }

/** Все генераторы и их модели одним списком: на доске выбор хранит и провайдера, и модель. */
function imageModelOptions(agents: StudioAgent[]): ImageModelOption[] {
  const multi = agents.length > 1;
  const out: ImageModelOption[] = [];
  for (const a of agents) {
    const models = a.models.length ? a.models : (a.model ? [{ id: a.model, label: modelLabel(a.model) || a.model }] : []);
    for (const m of models) {
      out.push({
        id: `${a.id}:${m.id}`, agent: a.id, model: m.id,
        label: multi ? `${a.label} · ${m.label || modelLabel(m.id) || m.id}` : (m.label || modelLabel(m.id) || m.id),
      });
    }
  }
  return out;
}

function agentForNode(node: ModelBoardNode, agents: StudioAgent[]): StudioAgent | null {
  return agents.find((a) => a.id === node.agent)
    ?? agents.find((a) => (a.models || []).some((m) => m.id === node.model))
    ?? agents[0] ?? null;
}

function modelOptionValue(node: ModelBoardNode, options: ImageModelOption[]): string {
  const exact = options.find((o) => o.agent === (node.agent || '') && o.model === node.model);
  if (exact) return exact.id;
  return options.find((o) => o.model === node.model)?.id || node.model;
}

interface CanvasDefaults { agent: string; model: string; effort: string }

function defaultsFor(state: StudioState): CanvasDefaults {
  const options = imageModelOptions(state.agents);
  const savedModel = stored('nst:model');
  const picked = options.find((o) => o.id === savedModel) || options.find((o) => o.model === savedModel) || options[0];
  const savedEffort = stored('nst:effort');
  return {
    agent: picked?.agent || state.agents[0]?.id || '',
    model: picked?.model || state.agents[0]?.model || '',
    effort: ['low', 'medium', 'high'].includes(savedEffort) ? savedEffort : '',
  };
}

function starterBoard(defaults: CanvasDefaults): StudioBoard {
  const promptId = boardId('p');
  const modelId = boardId('m');
  return {
    nodes: [
      { id: promptId, kind: 'prompt', x: 100, y: 170, text: '' },
      { id: modelId, kind: 'model', x: 540, y: 210, model: defaults.model, agent: defaults.agent, effort: defaults.effort, aspect: '', useStyle: true },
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
    agent: latest.agent || defaults.agent,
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
 * Если раскладка потерялась, очистилась или пришла с другого устройства,
 * дополняем её блоками и промптами из истории в пределах ёмкости доски.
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
  let updatedExisting = false;
  for (const group of runGroups(missing)) {
    const existingIndex = chainByPrompt.get(promptKey(group.prompt));
    if (existingIndex !== undefined) {
      const existing = nodes[existingIndex];
      if (existing.kind === 'model') {
        const ids = Array.from(new Set([...(existing.runIds ?? (existing.runId ? [existing.runId] : [])), ...group.runs.map((r) => r.id)]));
        nodes[existingIndex] = { ...existing, runIds: ids, activeRunId: group.runs[group.runs.length - 1].id };
        updatedExisting = true;
      }
      continue;
    }
    // На заполненной доске недостающие цепочки остаются доступны из истории.
    if (nodes.length + 2 > MAX_BOARD_NODES || edges.length + 1 > MAX_BOARD_EDGES) continue;
    const chain = chainNodes(group.prompt, group.runs, defaults, baseX + (created % 3) * 560, 120 + Math.floor(created / 3) * 800);
    nodes.push(chain.prompt, chain.model);
    edges.push(...chain.edges);
    chainByPrompt.set(promptKey(group.prompt), nodes.length - 1);
    created += 1;
  }
  if (!created && !updatedExisting) return { board, changed: false };
  return { board: { ...board, nodes, edges }, changed: true };
}

/** Узлы получают стабильные обработчики. Обновление промпта меняет только его узел и связанную модель. */
function useNodeActions(handlers: NodeActions): NodeActions {
  const latest = useRef(handlers);
  useLayoutEffect(() => { latest.current = handlers; }, [handlers]);
  const [actions] = useState(() => Object.fromEntries(Object.keys(handlers).map((key) => [
    key, (...args: unknown[]) => Reflect.apply(latest.current[key as keyof NodeActions], undefined, args),
  ])) as unknown as NodeActions);
  return actions;
}

export function StudioCanvas({ listMode, state, runs, startRun, refineSeed, onRefineSeed, onOpenImage, onSaveMarks, onImageAdded, onRate, onFavorite, onRefresh, boardId: boardKey, boardTitle, mergeHistory, onOpenBoards, onRecover }: {
  listMode: boolean;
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
  onRecover: (id: string) => Promise<boolean>;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const wires = useRef<SVGGElement>(null);
  const draftWire = useRef<SVGPathElement>(null);
  const gridPattern = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [board, setBoard] = useState<StudioBoard>(emptyBoard);
  const boardRef = useRef(board);
  const initialized = useRef(false);
  const mounted = useRef(false);
  const [zoom, setZoom] = useState(1);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [usingCachedBoard, setUsingCachedBoard] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [shouldFit, setShouldFit] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [past, setPast] = useState<StudioBoard[]>([]);
  const [future, setFuture] = useState<StudioBoard[]>([]);
  const [tool, setTool] = useState<'select' | 'hand'>('select');
  const [selected, setSelected] = useState<{ type: 'node' | 'edge'; id: string } | null>(null);
  /** Выделение рамкой: несколько узлов сразу; selected хранит главный (для меню и чата). */
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const marqueeRef = useRef<{ start: { x: number; y: number }; current: { x: number; y: number }; additive: boolean } | null>(null);
  const [panel, setPanel] = useState<'history' | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [addMenu, setAddMenu] = useState<HTMLElement | null>(null);
  const [nodeMenu, setNodeMenu] = useState<{ nodeId: string; element: HTMLElement; addVariable?: () => void } | null>(null);
  const [galleryPick, setGalleryPick] = useState<null | { mode: 'new' | 'replace' | 'attach'; nodeId?: string }>(null);
  const [filePick, setFilePick] = useState<null | { folderOnly: boolean }>(null);
  const [taskPick, setTaskPick] = useState<null | { folderOnly: boolean }>(null);
  const [refsPickId, setRefsPickId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [linkSource, setLinkSource] = useState<LinkSource | null>(null);
  const [space, setSpace] = useState(false);
  const [starting, setStarting] = useState<Set<string>>(new Set());

  const fileMode = useRef<null | { mode: 'new' | 'replace' | 'attach'; nodeId?: string }>(null);
  const spaceRef = useRef(false);
  /** Скопированные узлы для Ctrl+C/Ctrl+V — живут, пока открыта доска. */
  const clipboard = useRef<BoardNode[]>([]);
  const agents = state.agents;
  const modelOptions = useMemo(() => imageModelOptions(agents), [agents]);
  const anyAgentOnline = agents.some((a) => a.nodeOnline);
  const agent = agents[0] ?? null;
  const defaults = useMemo(() => defaultsFor(state), [state]);
  const imagesById = useMemo(() => new Map(state.images.map((image) => [image.id, image])), [state.images]);
  const runsById = useMemo(() => new Map(runs.map((run) => [run.id, run])), [runs]);
  const nodesById = useMemo(() => new Map(board.nodes.map((node) => [node.id, node])), [board.nodes]);
  const displayNodes = useMemo(() => listMode ? orderedCards(board.nodes, board.edges) : board.nodes, [board.nodes, board.edges, listMode]);
  const targetsByPrompt = useMemo(() => {
    const targets = new Map<string, string>();
    for (const edge of board.edges) if (edge.kind === 'prompt' && !targets.has(edge.from)) targets.set(edge.from, edge.to);
    return targets;
  }, [board.edges]);
  const edgesByTarget = useMemo(() => {
    const index = new Map<string, BoardEdge[]>();
    for (const edge of board.edges) {
      const group = index.get(edge.to);
      if (group) group.push(edge);
      else index.set(edge.to, [edge]);
    }
    return index;
  }, [board.edges]);
  const chainOf = useCallback((node: ModelBoardNode): StudioRunBlock[] =>
    (node.runIds ?? (node.runId ? [node.runId] : [])).map((id) => runsById.get(id)).filter((run): run is StudioRunBlock => Boolean(run)), [runsById]);
  const activeOf = useCallback((node: ModelBoardNode): StudioRunBlock | undefined => {
    const ids = node.runIds ?? (node.runId ? [node.runId] : []);
    return runsById.get(node.activeRunId || ids[ids.length - 1] || '');
  }, [runsById]);
  const selectedNode = selected?.type === 'node' ? nodesById.get(selected.id) : undefined;
  const isNodeSelected = (id: string) => selectedIds.includes(id) || (selected?.type === 'node' && selected.id === id);
  function selectNodes(ids: string[], additive = false) {
    const unique = Array.from(new Set(ids));
    const next = additive ? Array.from(new Set([...selectedIds, ...unique])) : unique;
    setSelectedIds(next);
    setSelected(next.length ? { type: 'node', id: next[next.length - 1] } : null);
  }
  // Одиночный выбор из старых мест сам наполняет набор; рамка выставляет набор целиком.
  useEffect(() => {
    if (selected?.type === 'node') setSelectedIds((prev) => prev.includes(selected.id) ? prev : [selected.id]);
    else setSelectedIds((prev) => prev.length ? [] : prev);
  }, [selected]);
  const selectedRun = selectedNode?.kind === 'model' ? activeOf(selectedNode) : undefined;
  const chatThread = selectedRun?.threadId || runs[0]?.threadId || state.threadId;
  function showRunInCore(run?: StudioRunBlock) {
    if (!run) { if (chatThread) openCorePanel(chatThread); return; }
    openCorePanel(run.threadId, { messageId: run.agentMessage?.id || run.agentMessageId || run.id, fallbackId: run.id });
  }

  const replaceBoard = useCallback((next: StudioBoard) => {
    boardRef.current = next;
    if (mounted.current) setBoard(next);
    scheduleBoardSave(boardKey, next);
  }, [boardKey]);

  const mutate = useCallback((fn: (board: StudioBoard) => StudioBoard, history = true) => {
    if (!initialized.current) return;
    const prev = boardRef.current;
    const next = fn(prev);
    if (next === prev) return;
    if (next.nodes.length > MAX_BOARD_NODES || next.edges.length > MAX_BOARD_EDGES) {
      showToast(`Лимит доски — ${MAX_BOARD_NODES} блоков и ${MAX_BOARD_EDGES} связей. Создайте ещё одну доску.`, 'info');
      return;
    }
    if (history && mounted.current) {
      setPast((items) => [...items.slice(-49), prev]);
      setFuture([]);
    }
    replaceBoard(next);
    if (!mounted.current) void flushBoardSave(boardKey);
  }, [boardKey, replaceBoard]);

  const moveNode = useCallback((id: string, point: Point) => {
    mutate((current) => ({ ...current, nodes: current.nodes.map((node) => node.id === id ? { ...node, ...point } : node) }));
  }, [mutate]);

  const finishLink = useCallback((source: LinkSource, target: LinkTarget) => {
    setLinkSource(null);
    const nodes = boardRef.current.nodes;
    if (!nodes.some((node) => node.id === target.id && node.kind === 'model') || !nodes.some((node) => node.id === source.id)) return;
    if ((source.kind === 'prompt') !== (target.port === 'prompt')) {
      showToast(source.kind === 'prompt' ? 'Выберите вход «Промпт»' : 'Выберите вход «Изображение»', 'info');
      return;
    }
    const edges = boardRef.current.edges;
    if (source.kind === 'model' && wouldLoop(edges, source.id, target.id)) {
      showToast('Такое соединение замкнёт цепочку', 'info');
      return;
    }
    if (target.port === 'image' && edges.filter((edge) => edge.to === target.id && edge.kind !== 'prompt').length >= 6) {
      showToast('Можно подключить до шести изображений', 'info');
      return;
    }
    mutate((current) => {
      const edges = connectBoardEdge(current.edges, source, target, boardId('e'));
      return edges === current.edges ? current : { ...current, edges };
    });
  }, [mutate]);

  const keepView = useCallback((view: BoardView) => {
    setZoom(view.zoom);
    storeBoardView(boardKey, view);
  }, [boardKey]);
  const { viewRef, setView, trackTouch, beginPan, beginDrag, beginWire, stopGesture } = useCanvasInteractions({
    canvas: wrap, world: stage, wires, grid, draftWire, onViewEnd: keepView, onNodeMove: moveNode, onLink: finishLink,
  });

  const watchSave = useCallback((listener: () => void) => watchBoardSave(boardKey, listener), [boardKey]);
  const readSave = useCallback(() => boardSaveStatus(boardKey), [boardKey]);
  const saveStatus = useSyncExternalStore(watchSave, readSave);
  const initialData = useRef({ defaults, runs, mergeHistory });
  useLayoutEffect(() => { initialData.current = { defaults, runs, mergeHistory }; }, [defaults, runs, mergeHistory]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    const cached = readBoardCache(boardKey);
    setLoadError('');
    void (async () => {
      let serverBoard: StudioBoard | null = null;
      let revision = cached?.revision;
      let savedLayout = false;
      let offline = false;
      try {
        if (boardKey !== 'local') {
          const doc = await readBoardDoc(boardKey);
          revision = doc.updatedAt;
          serverBoard = normalizeBoard(doc.board);
          savedLayout = Boolean(serverBoard.nodes.length || serverBoard.edges.length || doc.createdAt !== doc.updatedAt);
        }
      } catch {
        if (!alive) return;
        offline = true;
        if (!cached) { setLoadError('Не удалось открыть доску'); return; }
      }
      if (!alive) return;
      const { defaults, runs, mergeHistory } = initialData.current;
      const saved = cached?.dirty ? cached.board : serverBoard && savedLayout ? serverBoard : cached?.board || null;
      const next = saved ?? (mergeHistory && runs.length ? historyBoard(runs, defaults) : starterBoard(defaults));
      const merged = mergeHistory ? mergeRuns(next, runs, defaults) : { board: next, changed: false };
      const personalView = readBoardView(boardKey);
      boardRef.current = merged.board;
      cacheServerBoard(boardKey, merged.board, revision);
      initialized.current = true;
      setBoard(merged.board);
      setView(personalView ?? next.view, false);
      setZoom((personalView ?? next.view).zoom);
      setUsingCachedBoard(offline);
      setLoaded(true);
      setShouldFit(!personalView && (!saved || (wrap.current?.clientWidth ?? Infinity) < 600));
      // Открытие истории само по себе не перезаписывает раскладку.
      if (!offline && cached?.dirty) void flushBoardSave(boardKey);
    })();
    return () => { alive = false; };
  }, [boardKey, loadAttempt, setView]);

  useEffect(() => {
    if (!loaded || !mergeHistory) return undefined;
    const timer = window.setTimeout(() => {
      mutate((current) => mergeRuns(current, runs, defaults).board, false);
    }, 850);
    return () => window.clearTimeout(timer);
  }, [runs, loaded, mergeHistory, defaults, mutate]);

  useEffect(() => {
    function flush() {
      if (!initialized.current) return;
      storeBoardView(boardKey, viewRef.current);
      void flushBoardSave(boardKey);
    }
    const onHidden = () => { if (document.hidden) flush(); };
    const retry = () => { if (boardSaveStatus(boardKey) === 'error') flush(); };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('online', retry);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('online', retry);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [boardKey, viewRef]);

  // «Доработать» из галереи или листа картинки: находим цепочку, которой
  // принадлежит результат, и помечаем её следующую генерацию как правку.
  useEffect(() => {
    if (!loaded || !refineSeed) return;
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
  }, [loaded, refineSeed?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Навигация по холсту ──────────────────────────────────────────────────
  const measureHeights = useCallback(() => new Map(Array.from(
    stage.current?.querySelectorAll<HTMLElement>('[data-studio-node]') ?? [],
    (node) => [node.dataset.studioNode!, node.offsetHeight],
  )), []);

  const fitView = useCallback(() => {
    const element = wrap.current;
    if (!element) return;
    const width = element.clientWidth;
    const heights = measureHeights();
    const fitted = fitBoard(boardRef.current.nodes, { width, height: element.clientHeight }, heights, width < 600);
    if (fitted) setView(fitted);
  }, [measureHeights, setView]);

  function arrange() {
    const current = boardRef.current;
    const nodes = arrangeNodes(current.nodes, current.edges, measureHeights(), W);
    if (nodes.some((n) => Math.abs(n.x) > 50000 || Math.abs(n.y) > 50000)) {
      showToast('Цепочка слишком длинная для автоматической раскладки', 'info');
      return;
    }
    if (nodes.some((n, i) => n.x !== current.nodes[i].x || n.y !== current.nodes[i].y)) {
      mutate((prev) => ({ ...prev, nodes }));
    }
    window.requestAnimationFrame(fitView);
  }

  const focusNode = useCallback((id: string) => {
    const element = wrap.current;
    const node = boardRef.current.nodes.find((item) => item.id === id);
    if (!element || !node) return;
    if (listMode) {
      setSelected({ type: 'node', id });
      window.requestAnimationFrame(() => {
        const card = stage.current?.querySelector<HTMLElement>(`[data-studio-node="${CSS.escape(id)}"]`);
        if (card && stage.current) stage.current.scrollTop = Math.max(0, card.offsetTop - 12);
      });
      return;
    }
    const content = stage.current?.querySelector<HTMLElement>(`[data-studio-node="${CSS.escape(id)}"]`);
    setView(focusBoardNode(node, { width: element.clientWidth, height: element.clientHeight }, content?.offsetHeight, viewRef.current.zoom));
    setSelected({ type: 'node', id });
  }, [listMode, setView, viewRef]);

  const previousMode = useRef(listMode);
  useLayoutEffect(() => {
    if (previousMode.current === listMode) return;
    previousMode.current = listMode;
    stopGesture();
    if (stage.current) stage.current.scrollTop = 0;
    setTool('select');
    setLinkSource(null);
    if (selectedNode) focusNode(selectedNode.id);
    else if (!listMode) fitView();
  }, [listMode, stopGesture, selectedNode, focusNode, fitView]);

  useLayoutEffect(() => {
    if (!loaded || !shouldFit || !wrap.current?.clientWidth) return;
    setShouldFit(false);
    const first = boardRef.current.nodes[0];
    if (listMode) return;
    if (wrap.current.clientWidth < 600 && first) focusNode(first.id);
    else fitView();
  }, [loaded, shouldFit, focusNode, fitView, listMode]);

  function zoomAt(factor: number) {
    const element = wrap.current;
    if (!element) return;
    const view = viewRef.current;
    setView(zoomBetween(view, view.zoom * factor, { x: element.clientWidth / 2, y: element.clientHeight / 2 }));
  }

  function canvasDownCapture(event: ReactPointerEvent<HTMLDivElement>) {
    if (listMode || !loaded || !event.currentTarget.contains(event.target as Node) || (event.target as Element).closest('[data-canvas-ui]')) return;
    if (trackTouch(event)) { event.stopPropagation(); return; }
    const canGrab = !(event.target as Element).closest('button,input,textarea,select,a,[contenteditable="true"],[data-no-drag]');
    if (!canGrab || (event.button !== 1 && (event.button !== 0 || (tool !== 'hand' && !spaceRef.current)))) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.focus({ preventScroll: true });
    beginPan(event);
  }

  function canvasDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (listMode || !loaded || !event.currentTarget.contains(event.target as Node) || event.button !== 0 || (event.target as Element).closest('[data-canvas-ui],[data-studio-node],.nst-edge')) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    setLinkSource(null);
    if (tool === 'select' && !spaceRef.current && event.pointerType !== 'touch') {
      const rect = event.currentTarget.getBoundingClientRect();
      const start = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const additive = event.shiftKey || event.ctrlKey || event.metaKey;
      marqueeRef.current = { start, current: start, additive };
      if (!additive) { setSelected(null); setSelectedIds([]); }
      setMarquee({ left: start.x, top: start.y, width: 0, height: 0 });
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    setSelected(null);
    setSelectedIds([]);
    beginPan(event);
  }

  function canvasPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const m = marqueeRef.current;
    if (!m) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    m.current = current;
    setMarquee({
      left: Math.min(m.start.x, current.x),
      top: Math.min(m.start.y, current.y),
      width: Math.abs(current.x - m.start.x),
      height: Math.abs(current.y - m.start.y),
    });
  }

  function canvasPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const m = marqueeRef.current;
    if (!m) return;
    marqueeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setMarquee(null);
    const rect = event.currentTarget.getBoundingClientRect();
    const left = rect.left + Math.min(m.start.x, m.current.x);
    const top = rect.top + Math.min(m.start.y, m.current.y);
    const right = rect.left + Math.max(m.start.x, m.current.x);
    const bottom = rect.top + Math.max(m.start.y, m.current.y);
    if (right - left < 3 && bottom - top < 3) {
      if (!m.additive) { setSelected(null); setSelectedIds([]); }
      return;
    }
    const ids = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-studio-node]'))
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return box.right > left && box.left < right && box.bottom > top && box.top < bottom;
      })
      .map((element) => element.dataset.studioNode || '')
      .filter(Boolean);
    selectNodes(ids, m.additive);
  }

  function canvasPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    if (!marqueeRef.current) return;
    marqueeRef.current = null;
    setMarquee(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function canvasKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!loaded || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
    const target = event.target as HTMLElement;
    if (target.closest('input,textarea,select,[contenteditable="true"]')) return;
    const key = event.key.toLowerCase();
    const shortcut = event.ctrlKey || event.metaKey;
    if (shortcut && key === 'f') { event.preventDefault(); setFindOpen(true); return; }
    if (shortcut && (key === 'z' || key === 'y')) {
      event.preventDefault();
      if (key === 'y' || event.shiftKey) redo(); else undo();
      return;
    }
    if (shortcut && event.code === 'KeyD' && selectedNode) {
      event.preventDefault();
      duplicateNode(selectedNode);
      return;
    }
    if (shortcut || event.altKey) return;
    if (listMode && !['delete', 'backspace', 'escape'].includes(key)) return;
    if (event.code === 'Space' && !target.closest('button,a')) {
      event.preventDefault();
      spaceRef.current = true;
      setSpace(true);
    } else if (key === 'v' || key === 'h') {
      setTool(key === 'h' ? 'hand' : 'select');
    } else if (key === '0') {
      event.preventDefault();
      fitView();
    } else if (key === '1') {
      event.preventDefault();
      zoomAt(1 / viewRef.current.zoom);
    } else if ((key === 'delete' || key === 'backspace') && (selected || selectedIds.length)) {
      event.preventDefault();
      if (selected?.type === 'edge') removeEdge(selected.id);
      else {
        const ids = selectedIds.length ? selectedIds : selected?.type === 'node' ? [selected.id] : [];
        ids.forEach((id) => removeNode(id));
        setSelected(null);
        setSelectedIds([]);
      }
    } else if (key === 'escape') {
      stopGesture();
      setLinkSource(null);
      setSelected(null);
      setPanel(null);
    }
  }

  useEffect(() => {
    const release = (event: Event) => {
      if (event.type === 'keyup' && (event as KeyboardEvent).code !== 'Space') return;
      if (!spaceRef.current) return;
      spaceRef.current = false;
      setSpace(false);
    };
    window.addEventListener('keyup', release);
    window.addEventListener('blur', release);
    return () => { window.removeEventListener('keyup', release); window.removeEventListener('blur', release); };
  }, []);

  // ── мутации доски ────────────────────────────────────────────────────────
  function undo() {
    if (!past.length) return;
    const prev = past[past.length - 1];
    setPast(past.slice(0, -1));
    const current = boardRef.current;
    setFuture((f) => [current, ...f].slice(0, 50));
    replaceBoard(restoreLayout(prev, current));
  }
  function redo() {
    if (!future.length) return;
    const next = future[0];
    setFuture(future.slice(1));
    const current = boardRef.current;
    setPast((p) => [...p.slice(-49), current]);
    replaceBoard(restoreLayout(next, current));
  }

  const viewCenter = useCallback(() => {
    const node = worldPoint(viewRef.current, { x: (wrap.current?.clientWidth ?? 1000) / 2, y: (wrap.current?.clientHeight ?? 600) / 2 });
    return { x: node.x - 160, y: node.y - 120 };
  }, [viewRef]);

  const addPromptNode = (at: { x: number; y: number }, text = '') => {
    const node: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x: at.x, y: at.y, text };
    mutate((b) => ({ ...b, nodes: [...b.nodes, node] }));
    focusNode(node.id);
    setFocusId(node.id);
    return node.id;
  };

  const addPromptFor = useCallback((model: ModelBoardNode) => {
    const prompt: PromptBoardNode = { id: boardId('p'), kind: 'prompt', x: model.x - 386, y: model.y - 30, text: '' };
    mutate((b) => ({
      ...b, nodes: [...b.nodes, prompt],
      edges: [...b.edges, { id: boardId('e'), from: prompt.id, to: model.id, kind: 'prompt', toPort: 'prompt' }],
    }));
    focusNode(prompt.id);
    setFocusId(prompt.id);
  }, [focusNode, mutate]);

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

  const addModelNode = () => insertChain();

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

  function insertChain(template?: StudioTemplate, source?: ModelBoardNode) {
    if (boardRef.current.nodes.length > 198) { showToast('На этой доске нет места для пары блоков', 'info'); return; }
    const current = boardRef.current;
    const incoming = source ? current.edges.filter((edge) => edge.to === source.id) : [];
    const linked = current.nodes.find((node) => node.id === incoming.find((e) => e.kind === 'prompt')?.from);
    const original = linked?.kind === 'prompt' ? linked : undefined;
    const heights = measureHeights();
    const at = viewCenter();
    const x = Math.round(at.x - 260);
    let y = Math.round(at.y);
    // Новая пара не перекрывает уже размещённые результаты.
    for (const n of [...current.nodes].sort((a, b) => a.y - b.y)) {
      if (n.x > x + 950 || n.x + W[n.kind] < x - 60) continue;
      const bottom = n.y + (heights.get(n.id) || 380);
      if (bottom + 56 > y && n.y < y + 580) y = bottom + 56;
    }
    const prompt: PromptBoardNode = {
      id: boardId('p'), kind: 'prompt', x, y, title: template?.title ?? original?.title,
      text: template?.text ?? original?.text ?? source?.prompt ?? '', values: { ...(template?.values ?? original?.values) },
    };
    const model: ModelBoardNode = {
      id: boardId('m'), kind: 'model', x: x + 430, y,
      model: source?.model || defaults.model, effort: source?.effort ?? defaults.effort,
      aspect: template?.aspect ?? source?.aspect ?? '', useStyle: true, refs: source?.refs?.slice(),
    };
    const edges: BoardEdge[] = [
      { id: boardId('e'), kind: 'prompt', from: prompt.id, to: model.id, toPort: 'prompt' },
      ...incoming.filter((edge) => edge.kind !== 'prompt').map((edge) => ({ ...edge, id: boardId('e'), to: model.id })),
    ];
    mutate((b) => ({ ...b, nodes: [...b.nodes, prompt, model], edges: [...b.edges, ...edges] }));
    window.requestAnimationFrame(() => {
      const area = wrap.current;
      if (!area || !mounted.current) return;
      if (listMode || area.clientWidth < 700) focusNode(prompt.id);
      else {
        const view = fitBoard([prompt, model], { width: area.clientWidth, height: area.clientHeight }, measureHeights(), false);
        if (view) setView(view);
        setSelected({ type: 'node', id: prompt.id });
      }
    });
  }

  function insertTemplate(template: StudioTemplate) {
    setTemplatesOpen(false);
    insertChain(template);
  }

  function duplicateNode(node: BoardNode) {
    if (node.kind === 'model') { insertChain(undefined, node); return; }
    const copy = { ...node, id: boardId(node.kind[0]), x: node.x + W[node.kind] + 56 };
    mutate((b) => ({ ...b, nodes: [...b.nodes, copy] }));
    focusNode(copy.id);
  }

  /** Ctrl+C: в буфер идут все выделенные узлы (или главный, если набор ещё не собран). */
  function copySelection() {
    const nodes = selectedIds
      .map((id) => boardRef.current.nodes.find((node) => node.id === id))
      .filter((node): node is BoardNode => Boolean(node));
    const source = nodes.length ? nodes : selectedNode ? [selectedNode] : [];
    if (!source.length) return;
    clipboard.current = JSON.parse(JSON.stringify(source)) as BoardNode[];
    // Промпт кладём и в системный буфер: его можно вставить в письмо или другой чат.
    const prompt = source.find((node) => node.kind === 'prompt');
    if (prompt) {
      const text = resolvePrompt(prompt.text, prompt.values).text;
      if (text) void navigator.clipboard?.writeText(text).catch(() => {});
    }
  }

  /** Ctrl+V: копии всех узлов со сдвигом; буфер сдвигается, чтобы серия вставок шла лесенкой. */
  function pasteSelection() {
    if (!clipboard.current.length) return;
    const copies = clipboard.current.map((source) => {
      const copy = JSON.parse(JSON.stringify(source)) as BoardNode;
      copy.id = boardId(source.kind[0]);
      copy.x += 32;
      copy.y += 32;
      return copy;
    });
    if (boardRef.current.nodes.length + copies.length > MAX_BOARD_NODES) { showToast('На доске нет места для копий', 'info'); return; }
    clipboard.current = copies;
    const ids = copies.map((copy) => copy.id);
    mutate((b) => ({ ...b, nodes: [...b.nodes, ...copies] }));
    setSelectedIds(ids);
    setSelected(ids.length ? { type: 'node', id: ids[ids.length - 1] } : null);
  }

  // Сочетания копирования/вставки слушаем на window: после выбора узла фокус не всегда остаётся на холсте.
  const copyRef = useRef<() => void>(() => {});
  const pasteRef = useRef<() => void>(() => {});
  copyRef.current = copySelection;
  pasteRef.current = pasteSelection;
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!loaded || !(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input,textarea,select,[contenteditable="true"]')) return;
      // В открытом листе/диалоге не перехватываем: там может быть своё копирование.
      if (document.querySelector('[role="dialog"]')) return;
      if (event.code === 'KeyC') { event.preventDefault(); copyRef.current(); }
      else if (event.code === 'KeyV') { event.preventDefault(); pasteRef.current(); }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [loaded]);

  // ── запуск и окружение модели ────────────────────────────────────────────
  function inputsFor(node: ModelBoardNode) {
    const b = boardRef.current;
    const edges = b.edges.filter((e) => e.to === node.id);
    const promptNode = b.nodes.find((n) => n.kind === 'prompt' && edges.some((e) => e.kind === 'prompt' && e.from === n.id)) as PromptBoardNode | undefined;
    const resolved = resolvePrompt(promptNode?.text || '', promptNode?.values);
    const prompt = resolved.text.trim();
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
    return { prompt, promptNode, inputs, error: resolved.error, missingInput: edges.filter((e) => e.kind !== 'prompt').length > inputs.length };
  }

  async function execute(node: ModelBoardNode, comment = '') {
    const { prompt, inputs, error, missingInput } = inputsFor(node);
    if (error) { showToast(error, 'info'); return; }
    if (missingInput) { showToast('Сначала дождитесь входного изображения или отключите его', 'info'); return; }
    if (!prompt) { showToast('Подключите промпт: потяните связь от узла «Промпт»', 'info'); return; }
    const nodeAgent = agentForNode(node, agents);
    if (!nodeAgent) { showToast('Нет генератора картинок — подключите GPT или Ideogram в «Настройки → Ядро»', 'error'); return; }
    if (!nodeAgent.nodeOnline) { showToast(nodeAgent.id === 'codex' ? 'Нода не на связи — проверьте «Настройки → Ядро»' : 'Генератор недоступен — проверьте «Настройки → Ядро»', 'error'); return; }
    if (starting.has(node.id) || chainOf(node).some((run) => run.status === 'working')) return;
    const editImage = node.editParentId ? imagesById.get(node.editParentId) : undefined;
    const original = node.editParentId && chainOf(node).find((run) => run.image?.id === node.editParentId)?.image;
    const parent = editImage || original || inputs.find((i) => i.parent)?.image || null;
    if (node.editParentId && parent?.id !== node.editParentId) { showToast('Исходник для правки недоступен', 'error'); return; }
    const imageRefs = Array.from(new Set(inputs.map((i) => i.image.id).filter((id) => id !== parent?.id)));
    if (imageRefs.length > 6) { showToast('Подключите до шести дополнительных изображений', 'info'); return; }
    const note = comment.trim();
    const finalPrompt = note ? `${prompt}\n\nЧто изменить в этом варианте: ${note}` : prompt;
    if (finalPrompt.length > 4000) { showToast('Сократите запрос с комментарием до 4000 символов', 'info'); return; }
    setStarting((s) => new Set(s).add(node.id));
    const chain = chainOf(node);
    const chainThread = chain.length ? chain[chain.length - 1].threadId : undefined;
    try {
      const run = await startRun({
        prompt: finalPrompt, aspect: node.aspect, refs: node.refs ?? [], imageRefs, parent, useStyle: true,
        agent: nodeAgent.id, model: node.model, effort: node.effort, threadId: chainThread,
      });
      mutate((b) => ({
        ...b,
        nodes: b.nodes.map((n) => (n.id === node.id && n.kind === 'model' ? {
          ...n,
          runIds: Array.from(new Set([...(n.runIds ?? (n.runId ? [n.runId] : [])), run.id])).slice(-60),
          activeRunId: run.id,
          editParentId: undefined,
          prompt: finalPrompt,
          runComments: { ...(n.runComments || {}), [run.id]: note },
        } : n)),
      }), false);
      if (mounted.current) focusNode(node.id);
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
    if (!loaded || !dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  }

  function onDragEnter(e: React.DragEvent) {
    if (!loaded || !dragHasFiles(e)) return;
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
    if (!loaded) return;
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
  const actions = useNodeActions({
    focus: focusNode,
    templates: () => setTemplatesOpen(true),
    select: (id) => setSelected((before) => before?.type === 'node' && before.id === id ? before : { type: 'node', id }),
    dragStart: (e, node) => {
      if (listMode || !beginDrag(e, node, nodesById, board.edges)) return;
      e.preventDefault();
      e.stopPropagation();
      wrap.current?.focus({ preventScroll: true });
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (additive) {
        const next = selectedIds.includes(node.id) ? selectedIds.filter((id) => id !== node.id) : [...selectedIds, node.id];
        setSelectedIds(next);
        setSelected(next.length ? { type: 'node', id: next[next.length - 1] } : null);
      } else if (!selectedIds.includes(node.id)) {
        setSelectedIds([node.id]);
        setSelected({ type: 'node', id: node.id });
      } else {
        setSelected({ type: 'node', id: node.id });
      }
    },
    connectStart: (e, node) => {
      e.stopPropagation();
      if (!listMode) beginWire(e, node);
    },
    connectPick: (node) => {
      if (isLinkSource(node)) setLinkSource((previous) => previous?.id === node.id ? null : { id: node.id, kind: node.kind });
    },
    connectTo: (id, port) => { if (linkSource) finishLink(linkSource, { id, port }); },
    reveal: (id, target) => {
      if (!wrap.current?.contains(target)) return;
      if (listMode) {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
      const viewport = wrap.current.getBoundingClientRect();
      const bounds = target.getBoundingClientRect();
      const margin = target.classList.contains('nst-sidechat') ? 22 : 12;
      const dx = Math.max(margin, Math.min(viewport.width - margin - Math.min(bounds.width, viewport.width - margin * 2), bounds.left - viewport.left)) - (bounds.left - viewport.left);
      const dy = Math.max(58, Math.min(viewport.height - 65 - Math.min(bounds.height, viewport.height - 123), bounds.top - viewport.top)) - (bounds.top - viewport.top);
      if (dx || dy) {
        const view = viewRef.current;
        setView({ ...view, x: view.x + dx, y: view.y + dy });
      }
      setSelected((before) => before?.type === 'node' && before.id === id ? before : { type: 'node', id });
    },
    menu: (e, node, addVariable) => setNodeMenu({ nodeId: node.id, element: e.currentTarget as HTMLElement, addVariable }),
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
    chat: showRunInCore,
    replaceImage: (node) => askFile('replace', node.id),
    pickImage: (node) => pickGallery('replace', node.id),
  });

  // ── история и проверка ───────────────────────────────────────────────────

  return (
    <div className="nst-canvas-wrap" ref={wrap} data-list={listMode || undefined} data-overview={!listMode && zoom < 0.62 || undefined} data-tool={tool} data-space={space || undefined}
      data-link-port={linkSource ? (linkSource.kind === 'prompt' ? 'prompt' : 'image') : undefined}
      onPointerDownCapture={canvasDownCapture} onPointerDown={canvasDown}
      onPointerMove={canvasPointerMove} onPointerUp={canvasPointerUp} onPointerCancel={canvasPointerCancel}
      onKeyDown={canvasKey}
      onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} tabIndex={0} aria-label="Холст доски">
      <div ref={grid} className="nst-canvas-grid" aria-hidden="true">
        <svg>
          <defs><pattern id={gridPattern} width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.05" fill="var(--border-color)" /></pattern></defs>
          <rect width="100%" height="100%" fill={`url(#${gridPattern})`} />
        </svg>
      </div>

      {dropping && (
        <div className="nst-dropzone" role="status">
          <span className="nst-dropzone-icon"><ImagePlus size={22} aria-hidden="true" /></span>
          <b>Отпустите картинку на доску</b>
          <span>PNG, JPEG, WebP или GIF</span>
        </div>
      )}

      {/* Связи рисуются в экранных пикселях. Масштаб HTML-слоя растеризует тонкие линии. */}
      <svg className="nst-edges" width="100%" height="100%" aria-hidden="true">
        <g ref={wires}>
          {board.edges.map((edge) => {
            const points = edgePoints(edge, nodesById.get(edge.from), nodesById.get(edge.to));
            if (!points) return null;
            const d = linkCurve(points.start, points.end);
            const x = (points.start.x + points.end.x) / 2;
            const y = (points.start.y + points.end.y) / 2;
            const isSelected = selected?.type === 'edge' && selected.id === edge.id;
            return (
              <g key={edge.id} className="nst-edge" data-edge-id={edge.id} data-kind={edge.kind} data-selected={isSelected || undefined}>
                <path className="nst-edge-hit" data-edge-curve="" d={d} onPointerDown={(e) => {
                  e.stopPropagation();
                  wrap.current?.focus({ preventScroll: true });
                  setSelected({ type: 'edge', id: edge.id });
                }} />
                <path className="nst-edge-line" data-edge-curve="" d={d} />
                {isSelected && (
                  <g className="nst-edge-del" transform={`translate(${x} ${y})`} onPointerDown={(e) => { e.stopPropagation(); removeEdge(edge.id); }}>
                    <g style={{ transform: 'scale(var(--nst-inverse-zoom, 1))' }}>
                      <circle r="10" />
                      <path d="M -3.5 -3.5 L 3.5 3.5 M -3.5 3.5 L 3.5 -3.5" />
                    </g>
                  </g>
                )}
              </g>
            );
          })}
          <path ref={draftWire} className="nst-edge-temp" style={{ display: 'none' }} />
        </g>
      </svg>

      <div className="nst-world" ref={stage}>
        {displayNodes.map((node) => {
          if (node.kind === 'prompt') {
            return <PromptNodeView key={node.id} node={node} modelId={targetsByPrompt.get(node.id)} selected={isNodeSelected(node.id)} actions={actions} focus={focusId === node.id} />;
          }
          if (node.kind === 'note') {
            return <NoteNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions} focus={focusId === node.id} />;
          }
          if (node.kind === 'file') {
            return <FileNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions} />;
          }
          if (node.kind === 'task') {
            return <TaskNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions} />;
          }
          if (node.kind === 'folder') {
            return <FolderNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions} />;
          }
          if (node.kind === 'image') {
            return <ImageNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions} image={imagesById.get(node.imageId)} />;
          }
          const run = activeOf(node);
          const chain = chainOf(node);
          const edges = edgesByTarget.get(node.id) ?? NO_EDGES;
          const prompt = nodesById.get(edges.find((edge) => edge.kind === 'prompt')?.from ?? '');
          const promptNode = prompt?.kind === 'prompt' ? prompt : undefined;
          const inputs = edges.filter((e) => e.kind === 'image' || e.kind === 'chain').map((edge) => {
            const source = nodesById.get(edge.from);
            if (!source) return { edge };
            if (source.kind === 'image') return { edge, image: imagesById.get(source.imageId) };
            const sourceRun = source.kind === 'model' ? activeOf(source) : undefined;
            return { edge, image: sourceRun?.image ?? undefined };
          });
          const nodeAgent = agentForNode(node, agents);
          const modelValue = modelOptionValue(node, modelOptions);
          return (
            <ModelNodeView key={node.id} node={node} selected={isNodeSelected(node.id)} actions={actions}
              run={run} chainRuns={chain} promptNode={promptNode} inputs={inputs} refCount={node.refs?.length ?? 0}
              starting={starting.has(node.id)} agentOnline={Boolean(nodeAgent?.nodeOnline)} models={modelOptions} modelValue={modelValue} />
          );
        })}
      </div>

      {marquee && <div className="nst-marquee" data-canvas-ui="" style={{ left: marquee.left, top: marquee.top, width: marquee.width, height: marquee.height }} />}

      <div className="nst-canvas-top" data-canvas-ui="">
        <button type="button" className="nst-canvas-title" onClick={onOpenBoards} title="Список досок">
          <LayoutGrid size={14} aria-hidden="true" />
          <span className="nst-canvas-title-name">{boardTitle || 'Доска'}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
        {loaded && (
          <div className="nst-canvas-top-actions">
            {saveStatus === 'error' ? (
              <button type="button" className="nst-tool-btn nst-save-error" onClick={() => void flushBoardSave(boardKey)} aria-label="Повторить сохранение доски" title={boardSaveError(boardKey) || "Повторить сохранение доски"}>
                <AlertCircle size={15} aria-hidden="true" /><span>Повторить сохранение</span>
              </button>
            ) : (saveStatus === 'pending' || saveStatus === 'saving') && (
              <span className="nst-save-progress" role="status" title="Сохраняю доску"><LoaderCircle size={15} aria-hidden="true" /><span className="nx-sr">Сохраняю доску</span></span>
            )}
            <button type="button" className="nst-tool-btn" aria-label="Найти блок" title="Найти блок (Ctrl+F)" onClick={() => setFindOpen(true)}><Search size={16} aria-hidden="true" /></button>
            <button type="button" className="nst-tool-btn" onClick={() => setPanel('history')} aria-label="История" title="История"><History size={15} aria-hidden="true" /><span>История</span></button>
          </div>
        )}
      </div>

      {!loaded && (
        <div className="nst-canvas-loading" data-canvas-ui="" role={loadError ? 'alert' : 'status'}>
          {loadError ? <><span>{loadError}</span><button type="button" className="nx-ghost" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>Повторить</button></>
            : <><Spinner size={20} /><span>Открываю доску…</span></>}
        </div>
      )}
      {loaded && !board.nodes.length && (
        <div className="nst-canvas-loading" data-canvas-ui="">
          <span>На доске пока нет блоков</span>
          <button type="button" className="nx-primary" onClick={() => addModelNode()}>Добавить промпт и модель</button>
        </div>
      )}
      {linkSource && (
        <button type="button" className="nst-link-mode" data-canvas-ui="" onClick={() => setLinkSource(null)} title="Отменить соединение (Esc)">
          Выберите вход «{linkSource.kind === 'prompt' ? 'Промпт' : 'Изображение'}» <X size={15} aria-hidden="true" />
        </button>
      )}

      {loaded && <div className="nst-toolbar" role="group" aria-label="Инструменты доски" data-canvas-ui="">
        {!listMode && <><button type="button" className="nst-tool nst-tool-mode" aria-pressed={tool === 'select'} aria-label="Выбор" title="Выбор (V)" onClick={() => setTool('select')}><MousePointer2 size={16} /></button>
        <button type="button" className="nst-tool nst-tool-mode" aria-pressed={tool === 'hand'} aria-label="Рука" title="Рука (H, или пробел)" onClick={() => setTool('hand')}><Hand size={16} /></button>
        <span className="nst-tool-sep" /></>}
        <button type="button" className="nst-tool" aria-label="Добавить узел" title="Добавить узел" data-primary="" onClick={(e) => setAddMenu(e.currentTarget)}><Plus size={17} /><span>Добавить</span></button>
        <button type="button" className="nst-tool nst-tool-template" aria-label="Шаблоны" title="Шаблоны" onClick={() => setTemplatesOpen(true)}><LayoutTemplate size={16} /><span>Шаблоны</span></button>
        <button type="button" className="nst-tool nst-tool-note" aria-label="Заметка" title="Добавить заметку" onClick={() => addNoteNode()}><StickyNote size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Отменить" title="Отменить (Ctrl+Z)" disabled={!past.length} onClick={undo}><Undo2 size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Повторить" title="Повторить (Ctrl+Shift+Z)" disabled={!future.length} onClick={redo}><Redo2 size={16} /></button>
        {!listMode && <><span className="nst-tool-sep" />
        <button type="button" className="nst-tool" aria-label="Упорядочить" title="Упорядочить блоки" disabled={board.nodes.length < 2} onClick={arrange}><Blocks size={16} /></button>
        <button type="button" className="nst-tool nst-zoom-step" aria-label="Уменьшить" title="Уменьшить" onClick={() => zoomAt(1 / 1.2)}><Minus size={16} /></button>
        <button type="button" className="nst-zoom" aria-label="Сбросить масштаб" title="Сбросить масштаб (1)" onClick={() => zoomAt(1 / viewRef.current.zoom)}>{Math.round(zoom * 100)}%</button>
        <button type="button" className="nst-tool nst-zoom-step" aria-label="Увеличить" title="Увеличить" onClick={() => zoomAt(1.2)}><Plus size={16} /></button>
        <button type="button" className="nst-tool" aria-label="Показать всё" title="Показать всё (0)" onClick={fitView}><Maximize size={16} /></button></>}
      </div>}

      {templatesOpen && <TemplateSheet onClose={() => setTemplatesOpen(false)} onPick={insertTemplate} />}
      {findOpen && <FindNodeSheet nodes={board.nodes} onClose={() => setFindOpen(false)} onOpen={(id) => {
        setFindOpen(false);
        focusNode(id);
        window.requestAnimationFrame(() => wrap.current?.focus({ preventScroll: true }));
      }} />}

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
            {nodeMenu.addVariable && <MenuItem icon={<Plus size={15} />} onSelect={() => { setNodeMenu(null); nodeMenu.addVariable?.(); }}>Добавить переменную</MenuItem>}
            <MenuItem icon={<Copy size={15} />} onSelect={() => { setNodeMenu(null); duplicateNode(node); }}>{node.kind === 'model' ? 'Копировать цепочку' : 'Дублировать'}</MenuItem>
            {node.kind === 'model' && run?.image && <MenuItem icon={<Wand2 size={15} />} onSelect={() => { setNodeMenu(null); refineNode(node); }}>Доработать</MenuItem>}
            {node.kind === 'model' && run?.image && <MenuItem icon={<ImageIcon size={15} />} onSelect={() => { setNodeMenu(null); onOpenImage(run.image!.id); }}>Сведения о картинке</MenuItem>}
            {node.kind === 'model' && run && <MenuItem icon={<MessageSquare size={15} />} onSelect={() => { setNodeMenu(null); showRunInCore(run); }}>Чат агента</MenuItem>}
            {!locked && <MenuItem icon={<X size={15} />} tone="danger" onSelect={() => { setNodeMenu(null); removeNode(node.id); }}>Убрать с доски</MenuItem>}
          </Menu>
        );
      })()}

      {panel === 'history' && (
        <HistoryPanel runs={runs} onClose={() => setPanel(null)} onOpen={openHistoryRun}
          onChat={() => showRunInCore(selectedRun)} />
      )}

      {galleryPick && (
        <Sheet title={galleryPick.mode === 'attach' ? 'Добавить изображение во вход' : galleryPick.mode === 'replace' ? 'Заменить изображение' : 'Изображение из галереи'}
          onClose={() => setGalleryPick(null)}
          footer={(<><button type="button" className="nx-ghost" onClick={() => { setGalleryPick(null); askFile(galleryPick.mode === 'attach' ? 'attach' : galleryPick.mode === 'replace' ? 'replace' : 'new', galleryPick.nodeId); }}><ImagePlus size={14} /> Загрузить с диска</button><span style={{ flex: 1 }} /><button type="button" className="nx-primary" onClick={() => setGalleryPick(null)}>Закрыть</button></>)}>
          {state.images.length ? (
            <div className="nst-gallery-pick">
              {state.images.map((image) => (
                <button key={image.id} type="button" className="nst-gallery-item" onClick={() => chooseGalleryImage(image)} title={image.prompt}>
                  <img src={image.url} alt={image.prompt} loading="lazy" decoding="async" />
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

      {loaded && saveStatus === 'conflict' ? (
        <div className="nst-recover" data-canvas-ui="" role="alert">
          <span>На сервере другая версия. Сохраните свои изменения отдельно.</span>
          <button type="button" className="nx-primary" disabled={recovering} onClick={async () => {
            setRecovering(true);
            try { await onRecover(boardKey); } finally { if (mounted.current) setRecovering(false); }
          }}>{recovering ? 'Сохраняю…' : 'Сохранить копию'}</button>
        </div>
      ) : loaded && usingCachedBoard && saveStatus !== 'saved' && <div className="nst-canvas-note" role="status">Открыта локальная копия доски</div>}
      {loaded && saveStatus !== 'conflict' && !usingCachedBoard && !anyAgentOnline && <div className="nst-canvas-note" role="status">{agent ? 'Генератор картинок не на связи. Проверьте «Настройки → Ядро».' : 'Для генерации подключите GPT или Ideogram в «Настройки → Ядро».'}</div>}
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
    <aside className="nst-panel" data-canvas-ui="" aria-label="История генераций">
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
                  {run.image ? <img src={run.image.url} alt="" loading="lazy" decoding="async" /> : <span data-status={run.status} />}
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
