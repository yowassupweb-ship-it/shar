/**
 * Доска студии: узлы и связи. Это раскладка, а не источник правды о картинках —
 * картинки и запуски живут в studio_images / core_messages, а на доске только
 * ссылки на них и координаты. Поэтому пропавший узел не теряет генерацию.
 */

export type BoardNodeKind = 'prompt' | 'image' | 'model' | 'note' | 'file' | 'task' | 'folder';

interface BoardNodeBase {
  id: string;
  kind: BoardNodeKind;
  x: number;
  y: number;
}

export interface PromptBoardNode extends BoardNodeBase {
  kind: 'prompt';
  text: string;
  title?: string;
  /** Значения переменных {{имя}} — подставляются в запрос при запуске. */
  values?: Record<string, string>;
}

export interface ImageBoardNode extends BoardNodeBase {
  kind: 'image';
  imageId: string;
  label?: string;
}

export interface ModelBoardNode extends BoardNodeBase {
  kind: 'model';
  /** Все версии одной задачи: старые и новые генерации одного промпта/цепочки. */
  runIds?: string[];
  /** Какая версия показана большой картинкой. */
  activeRunId?: string;
  /** Устаревшее поле первых досок: одна версия; нормализуется в runIds. */
  runId?: string;
  /** Следующая генерация — правка этой картинки (версия цепочки). */
  editParentId?: string;
  model: string;
  /** Генератор (codex / ideogram), если на доске доступно несколько. */
  agent?: string;
  effort: string;
  aspect: string;
  useStyle: boolean;
  /** Идентификаторы именованных референсов из библиотеки студии. */
  refs?: string[];
  /** Комментарий к версии: runId → что просили изменить в этом варианте. */
  runComments?: Record<string, string>;
  title?: string;
  /** Запрос для истории/ручного блока, когда промпт не пришёл отдельным узлом. */
  prompt?: string;
}

export interface NoteBoardNode extends BoardNodeBase {
  kind: 'note';
  /** Заметка Шара (workspace_items.id), а не отдельный текст на доске. */
  noteId?: string;
  title?: string;
  snippet?: string;
  updatedAt?: string;
  /** Старый свободный текст первых досок. */
  text?: string;
}

export interface FileBoardNode extends BoardNodeBase {
  kind: 'file';
  fileId: string;
  name: string;
  url?: string;
  fileType?: string;
  mime?: string;
}

export interface TaskBoardNode extends BoardNodeBase {
  kind: 'task';
  taskId: string;
  title: string;
  status?: string;
  priority?: string;
  listId?: string;
}

export interface FolderBoardNode extends BoardNodeBase {
  kind: 'folder';
  folderKind: 'files' | 'tasks';
  folderId: string;
  name: string;
  count?: number;
}

export type BoardNode = PromptBoardNode | ImageBoardNode | ModelBoardNode | NoteBoardNode | FileBoardNode | TaskBoardNode | FolderBoardNode;

export interface BoardEdge {
  id: string;
  from: string;
  to: string;
  /** prompt — вход промпта, image — вход изображения (включая цепочку из модели). */
  kind: 'prompt' | 'image' | 'chain';
  /** Куда именно на модели приходит связь; старые доски без него считаются image. */
  toPort?: 'prompt' | 'image';
}

export interface BoardView { x: number; y: number; zoom: number }

export interface StudioBoard {
  nodes: BoardNode[];
  edges: BoardEdge[];
  view: BoardView;
}

export const emptyBoard = (): StudioBoard => ({ nodes: [], edges: [], view: { x: 0, y: 0, zoom: 1 } });

export const boardId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

const num = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const text = (value: unknown, max: number) => String(value ?? '').slice(0, max);

/** Что пришло с сервера или из localStorage → безопасная доска (старые версии не ломают новую). */
export function normalizeBoard(raw: unknown): StudioBoard {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const nodes: BoardNode[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(data.nodes) ? data.nodes : []) {
    if (!item || typeof item !== 'object') continue;
    const n = item as Record<string, unknown>;
    const id = text(n.id, 64);
    const kind = n.kind;
    if (!id || seen.has(id) || !['prompt', 'image', 'model', 'note', 'file', 'task', 'folder'].includes(String(kind))) continue;
    seen.add(id);
    const base = { id, x: num(n.x), y: num(n.y) };
    if (kind === 'note') nodes.push({
      ...base, kind, noteId: text(n.noteId, 64) || undefined, title: text(n.title, 160) || undefined,
      snippet: text(n.snippet, 400) || undefined, updatedAt: text(n.updatedAt, 40) || undefined, text: text(n.text, 2000) || undefined,
    });
    else if (kind === 'file') nodes.push({
      ...base, kind, fileId: text(n.fileId, 64), name: text(n.name, 200), url: text(n.url, 800) || undefined,
      fileType: text(n.fileType, 40) || undefined, mime: text(n.mime, 120) || undefined,
    });
    else if (kind === 'task') nodes.push({
      ...base, kind, taskId: text(n.taskId, 64), title: text(n.title, 240), status: text(n.status, 30) || undefined,
      priority: text(n.priority, 20) || undefined, listId: text(n.listId, 64) || undefined,
    });
    else if (kind === 'folder') nodes.push({
      ...base, kind, folderKind: n.folderKind === 'tasks' ? 'tasks' : 'files', folderId: text(n.folderId, 64),
      name: text(n.name, 200), count: typeof n.count === 'number' ? n.count : undefined,
    });
    else if (kind === 'prompt') {
      const values: Record<string, string> = {};
      if (n.values && typeof n.values === 'object') {
        for (const [key, value] of Object.entries(n.values as Record<string, unknown>).slice(0, 20)) values[key.slice(0, 60)] = text(value, 500);
      }
      nodes.push({ ...base, kind, text: text(n.text, 4000), title: text(n.title, 120) || undefined, values });
    } else if (kind === 'image') nodes.push({ ...base, kind, imageId: text(n.imageId, 64), label: text(n.label, 160) || undefined });
    else if (kind === 'model') {
      const legacy = text(n.runId, 80);
      const runIds = Array.isArray(n.runIds)
        ? n.runIds.map((id) => text(id, 80)).filter(Boolean).slice(-60)
        : (legacy ? [legacy] : []);
      const active = text(n.activeRunId, 80);
      nodes.push({
        ...base, kind, runId: legacy || undefined, runIds, activeRunId: runIds.includes(active) ? active : runIds[runIds.length - 1],
        editParentId: text(n.editParentId, 64) || undefined,
        model: text(n.model, 80), agent: text(n.agent, 40) || undefined, effort: text(n.effort, 10),
        aspect: text(n.aspect, 8), useStyle: Boolean(n.useStyle), title: text(n.title, 120) || undefined,
        prompt: text(n.prompt, 4000) || undefined,
        refs: Array.isArray(n.refs) ? n.refs.map((id) => text(id, 64)).filter(Boolean).slice(0, 6) : [],
        runComments: n.runComments && typeof n.runComments === 'object'
          ? Object.fromEntries(Object.entries(n.runComments as Record<string, unknown>).slice(-60).map(([key, value]) => [text(key, 80), text(value, 300)]))
          : {},
      });
    }
  }
  const edges: BoardEdge[] = [];
  const seenEdges = new Set<string>();
  for (const item of Array.isArray(data.edges) ? data.edges : []) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const from = text(e.from, 64); const to = text(e.to, 64);
    if (!seen.has(from) || !seen.has(to) || from === to) continue;
    const key = `${from}>${to}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    const kind = e.kind === 'prompt' || e.kind === 'image' || e.kind === 'chain' ? e.kind : 'chain';
    const toPort = e.toPort === 'prompt' || e.toPort === 'image' ? e.toPort : (kind === 'prompt' ? 'prompt' : 'image');
    edges.push({ id: text(e.id, 80) || key, from, to, kind, toPort });
  }
  const view = data.view && typeof data.view === 'object' ? data.view as Record<string, unknown> : {};
  return {
    nodes, edges,
    view: { x: num(view.x), y: num(view.y), zoom: Math.min(2, Math.max(0.25, num(view.zoom, 1))) },
  };
}
