import { studioApi, StudioError, type StudioBoardDoc } from './api';
import { normalizeBoard, type BoardView, type StudioBoard } from './board';

export type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict';

interface CachedBoard {
  board: StudioBoard;
  dirty: boolean;
  revision?: string;
}

interface BoardEntry {
  cached: CachedBoard | null;
  revision?: string;
  error?: string;
  pending: StudioBoard | null;
  enqueued: StudioBoard | null;
  request: Promise<void> | null;
  timer: number;
  status: SaveStatus;
  listeners: Set<() => void>;
}

const boards = new Map<string, BoardEntry>();
const preloads = new Map<string, Promise<StudioBoardDoc>>();
const boardKey = (id: string) => `nst:board:v2:${id}`;
const viewKey = (id: string) => `nst:view:${id}`;
let serverWrites: Promise<unknown> = Promise.resolve();

function readCached(id: string): CachedBoard | null {
  try {
    const raw = JSON.parse(localStorage.getItem(boardKey(id)) ?? 'null');
    if (!raw) return null;
    if (Array.isArray(raw.nodes)) return { board: normalizeBoard(raw), dirty: false };
    if (raw.board && Array.isArray(raw.board.nodes)) return { board: normalizeBoard(raw.board), dirty: raw.dirty === true, revision: typeof raw.revision === 'string' ? raw.revision : undefined };
  } catch { /* Хранилище недоступно или старый черновик повреждён. */ }
  return null;
}

function entryFor(id: string): BoardEntry {
  let entry = boards.get(id);
  if (!entry) {
    const cached = readCached(id);
    entry = {
      cached, revision: cached?.revision, pending: cached?.dirty ? cached.board : null, enqueued: null, request: null, timer: 0,
      status: cached?.dirty ? 'pending' : 'idle', listeners: new Set(),
    };
    boards.set(id, entry);
  }
  return entry;
}

function setStatus(entry: BoardEntry, status: SaveStatus) {
  if (entry.status === status) return;
  entry.status = status;
  for (const listener of entry.listeners) listener();
}

function storeBoard(id: string, entry: BoardEntry, board: StudioBoard, dirty: boolean) {
  entry.cached = { board, dirty, revision: entry.revision };
  try { localStorage.setItem(boardKey(id), JSON.stringify(entry.cached)); return true; } catch { return false; }
}

export function readBoardCache(id: string): CachedBoard | null {
  const entry = entryFor(id);
  return entry.pending ? { board: entry.pending, dirty: true, revision: entry.revision } : entry.cached;
}

export function cacheServerBoard(id: string, board: StudioBoard, revision?: string) {
  const entry = entryFor(id);
  // При чтении достаточно кеша в памяти. На диск пишется черновик перед отправкой или при уходе с доски.
  if (entry.pending) {
    // Старый черновик без версии нельзя молча отправлять поверх чужой работы.
    if (revision !== undefined && !entry.request && entry.revision !== revision) setStatus(entry, 'conflict');
    return;
  }
  entry.revision = revision;
  entry.cached = { board, dirty: false, revision };
}

export function readBoardView(id: string): BoardView | null {
  try {
    const view = JSON.parse(localStorage.getItem(viewKey(id)) ?? 'null');
    if (view && [view.x, view.y, view.zoom].every(Number.isFinite)) return normalizeBoard({ view }).view;
  } catch { /* Старая позиция не обязательна. */ }
  return null;
}

export function storeBoardView(id: string, view: BoardView) {
  try { localStorage.setItem(viewKey(id), JSON.stringify(view)); } catch { /* Без памяти позиция не запомнится. */ }
}

export function prefetchBoardDoc(id: string) {
  if (id === 'local' || preloads.has(id)) return;
  const request = studioApi.boardDoc(id);
  preloads.set(id, request);
  const expire = () => { if (preloads.get(id) === request) preloads.delete(id); };
  void request.then(() => window.setTimeout(expire, 8000), expire);
}

export function readBoardDoc(id: string) {
  const request = preloads.get(id);
  preloads.delete(id);
  return request ?? studioApi.boardDoc(id);
}

// API хранит все доски пользователя в одной строке. Записи из одной вкладки
// идут последовательно, даже если пользователь уже переключил доску.
export function writeBoard<T>(write: () => Promise<T>): Promise<T> {
  const request = serverWrites.then(write);
  serverWrites = request.catch(() => undefined);
  return request;
}

export function watchBoardSave(id: string, listener: () => void) {
  const entry = entryFor(id);
  entry.listeners.add(listener);
  return () => { entry.listeners.delete(listener); };
}
export const boardSaveStatus = (id: string): SaveStatus => entryFor(id).status;

export const boardSaveError = (id: string) => entryFor(id).error;

export function scheduleBoardSave(id: string, board: StudioBoard) {
  const entry = entryFor(id);
  entry.pending = board;
  if (entry.status !== 'conflict') setStatus(entry, 'pending');
  window.clearTimeout(entry.timer);
  entry.timer = window.setTimeout(() => { void flushBoardSave(id); }, 650);
}

export function flushBoardSave(id: string): Promise<void> {
  const entry = entryFor(id);
  window.clearTimeout(entry.timer);
  const board = entry.pending;
  if (!board || entry.enqueued === board) return entry.request ?? Promise.resolve();

  const stored = storeBoard(id, entry, board, id !== 'local');
  if (id === 'local') {
    if (stored) entry.pending = null;
    setStatus(entry, stored ? 'saved' : 'error');
    return Promise.resolve();
  }

  if (entry.status === 'conflict' || entry.revision === undefined) {
    setStatus(entry, 'conflict');
    return Promise.resolve();
  }
  entry.enqueued = board;
  preloads.delete(id);
  const request = writeBoard(async () => {
    if (entry.pending !== board || entry.status === 'conflict' || entry.revision === undefined) return;
    setStatus(entry, 'saving');
    try {
      const result = await studioApi.saveBoardDoc(id, board, entry.revision);
      entry.revision = result.updatedAt;
      if (entry.pending !== board) {
        if (entry.pending) storeBoard(id, entry, entry.pending, true);
        return;
      }
      entry.pending = null;
      storeBoard(id, entry, board, false);
      setStatus(entry, 'saved');
    } catch (error) {
      if (!entry.pending) return;
      entry.error = error instanceof Error ? error.message : '';
      if (error instanceof StudioError && (error.status === 409 || error.status === 404)) {
        storeBoard(id, entry, entry.pending, true);
        setStatus(entry, 'conflict');
      } else if (entry.pending === board) {
        setStatus(entry, 'error');
      }
    }
  }).finally(() => {
    if (entry.enqueued === board) {
      entry.enqueued = null;
      entry.request = null;
    }
  });
  entry.request = request;
  return request;
}

export function forgetBoard(id: string) {
  const entry = boards.get(id);
  if (entry) {
    window.clearTimeout(entry.timer);
    entry.pending = null;
    entry.cached = null;
    entry.revision = undefined;
    setStatus(entry, 'idle');
  }
  preloads.delete(id);
  try { localStorage.removeItem(boardKey(id)); localStorage.removeItem(viewKey(id)); } catch { /* Без памяти. */ }
}
