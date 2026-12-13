/** Студия картинок: галерея, референсы, рисование и то, что студия знает о вкусе человека (по оценкам). */

import type { StudioBoard } from './board';

/** Метка на фото: точка (x, y) или область (ещё w, h). Координаты — доли ширины и высоты от левого верхнего угла (0…1). */
export interface StudioMark { n?: number; x: number; y: number; w?: number; h?: number; note: string }

export interface StudioImage {
  id: string;
  prompt: string;
  aspect: string;
  model: string;
  /** studio — нарисована здесь; chat — агентом в чате «Ядра»; upload — своё фото для правки. */
  source: 'studio' | 'chat' | 'upload';
  name: string;
  url: string;
  refs: string[];
  parentId: string | null;
  /** 1 — понравилось, −1 — нет, 0 — без оценки. */
  rating: -1 | 0 | 1;
  reason: string;
  favorite: boolean;
  note: string;
  tags: string[];
  /** Метки правок на фото: их видит агент (studio_gallery) и получает следующая правка этой картинки. */
  marks: StudioMark[];
  createdAt: string;
}

export interface StudioRef {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  note: string;
  /** Обложка = первая картинка; все картинки — в images. */
  url: string;
  images: Array<{ url: string; mime: string; size: number }>;
  tags: string[];
  uses: number;
  createdAt: string;
}

export interface StudioInsights {
  liked: Array<{ prompt: string; aspect: string; note: string }>;
  avoid: Array<{ prompt: string; reason: string }>;
  aspect: string;
  favoriteRefs: string[];
  rated: number;
}

/** Агент «Ядра», который рисует картинки: сейчас это GPT — встроенным генератором изображений. */
export interface StudioAgent { id: string; label: string; model: string; models: Array<{ id: string; label: string }>; nodeOnline: boolean; how: string }

/** Запуск, который ещё рисуется (агент работает в чате «Ядра» «Студия: картинки»). */
export interface StudioRun { runId: string; prompt: string; agent: string; startedAt: string | null }

export interface StudioRunRef { id: string; name: string; url: string; kindLabel: string }

/** Ответ агента на запуск: то же, что видно в чате «Ядра», — текст, шаги и рассуждения. */
export interface StudioRunAgent {
  id: string;
  body: string;
  status: 'queued' | 'working' | 'done' | 'failed' | 'cancelled';
  reasoning: string[];
  steps: Array<{ kind: 'tool' | 'text'; name?: string; hint?: string; input?: string; output?: string; is_error?: boolean; ms?: number; text?: string }>;
  work?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number; duration_ms?: number };
  phase: string;
  failed: boolean;
  model: string;
  effort: string;
}

/**
 * Один блок студии: запрос → работа агента → результат. Хранит всё, что нужно,
 * чтобы повторить генерацию: модель, effort, формат, референсы, вкус, исходник.
 */
export interface StudioRunBlock {
  id: string;
  threadId: string;
  prompt: string;
  aspect: string;
  agent: string;
  agentLabel: string;
  model: string;
  effort: string;
  useStyle: boolean;
  parentId: string | null;
  refs: StudioRunRef[];
  agentMessageId: string;
  agentMessage: StudioRunAgent | null;
  image: StudioImage | null;
  error: string;
  status: 'working' | 'done' | 'failed';
  createdAt: string;
  doneAt: string | null;
}

export interface StudioState {
  images: StudioImage[];
  refs: StudioRef[];
  insights: StudioInsights;
  /** Есть ли кто рисовать (подключённый агент). */
  hasKey: boolean;
  agents: StudioAgent[];
  pending: StudioRun[];
  /** История блоков «запрос → работа → результат» (новые первыми). */
  runs: StudioRunBlock[];
  /** Чат «Ядра», куда уходят все запуски студии. */
  threadId: string;
  kinds: Record<string, string>;
  aspects: string[];
  model: string;
}

/** Строка списка досок: без самой раскладки, чтобы список был лёгким. */
export interface StudioBoardMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  nodeCount: number;
  /** Прямоугольники узлов для миниатюры в списке; без картинок и текста. */
  preview?: Array<{ x: number; y: number; w: number; h: number; k: string }>;
}

export interface StudioBoardDoc extends StudioBoardMeta {
  board: StudioBoard;
}

export class StudioError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

async function call<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = String((await res.json())?.detail || ''); } catch { /* не JSON */ }
    throw new StudioError(detail || 'Не удалось — проверьте связь', res.status);
  }
  return (await res.json()) as T;
}

export const studioApi = {
  load: () => call<StudioState>('/api/studio'),
  /** История запусков (лента студии) — лёгкая сверка без всей галереи. */
  runs: () => call<{ runs: StudioRunBlock[]; threadId: string }>('/api/studio/runs'),
  /** Раскладка доски. board: null — сервер ещё без таблицы, остаёмся на локальной копии. */
  board: () => call<{ board: StudioBoard | null; stored: boolean; updatedAt?: string | null }>('/api/studio/board'),
  saveBoard: (board: StudioBoard) => call<{ ok: boolean; stored: boolean }>('/api/studio/board', 'PUT', { board }),
  /** Список досок и конкретная доска: как файлы в Фигме — имя, размер, когда менялась. */
  boards: () => call<{ boards: StudioBoardMeta[]; activeId: string; primaryId: string; stored: boolean }>('/api/studio/boards'),
  boardDoc: (id: string) => call<StudioBoardDoc>(`/api/studio/boards/${encodeURIComponent(id)}`),
  createBoard: (body: { title?: string; board?: StudioBoard } = {}) =>
    call<StudioBoardDoc>('/api/studio/boards', 'POST', body),
  saveBoardDoc: (id: string, board: StudioBoard, expectedUpdatedAt: string) =>
    call<{ ok: boolean; title: string; updatedAt: string }>(`/api/studio/boards/${encodeURIComponent(id)}`, 'PUT', { board, expectedUpdatedAt }),
  renameBoard: (id: string, title: string) =>
    call<StudioBoardMeta>(`/api/studio/boards/${encodeURIComponent(id)}`, 'PATCH', { title }),
  deleteBoard: (id: string) =>
    call<{ ok: boolean; activeId: string }>(`/api/studio/boards/${encodeURIComponent(id)}`, 'DELETE'),
  /** Поручить картинку агенту. Ответ сразу — runId; картинка придёт событием studio_ready, когда агент закончит.
   *  agent — «codex» или «codex:<модель>»: модель — из того же списка, что в композере «Ядра». effort — low/medium/high. */
  generate: (body: { prompt: string; agent: string; aspect: string; refs: string[]; imageRefs?: string[]; parentId?: string; useStyle: boolean; effort?: string; threadId?: string }) =>
    call<{ runId: string; agent: string; model: string; effort: string; agentMessageId: string; threadId: string }>('/api/studio/generate', 'POST', body),
  /** Своё фото для правки: файл, загруженный в Шар, становится картинкой галереи. */
  uploadPhoto: (key: string, name = '') => call<{ image: StudioImage }>('/api/studio/uploads', 'POST', { key, name }),
  patchImage: (id: string, patch: Partial<Pick<StudioImage, 'rating' | 'reason' | 'favorite' | 'note' | 'tags' | 'name' | 'marks'>>) =>
    call<{ image: StudioImage; insights?: StudioInsights }>(`/api/studio/images/${id}`, 'PATCH', patch),
  deleteImage: (id: string) => call<{ ok: true }>(`/api/studio/images/${id}`, 'DELETE'),
  addRef: (body: { name?: string; kind: string; note?: string; key?: string; keys?: string[]; imageId?: string; tags?: string[] }) =>
    call<{ ref: StudioRef }>('/api/studio/refs', 'POST', body),
  addRefImage: (id: string, body: { key?: string; imageId?: string }) =>
    call<{ ref: StudioRef }>(`/api/studio/refs/${encodeURIComponent(id)}/images`, 'POST', body),
  deleteRefImage: (id: string, index: number) =>
    call<{ ref: StudioRef }>(`/api/studio/refs/${encodeURIComponent(id)}/images/${index}`, 'DELETE'),
  patchRef: (id: string, patch: Partial<Pick<StudioRef, 'name' | 'kind' | 'note' | 'tags'>>) =>
    call<{ ref: StudioRef }>(`/api/studio/refs/${id}`, 'PATCH', patch),
  deleteRef: (id: string) => call<{ ok: true }>(`/api/studio/refs/${id}`, 'DELETE'),
};
