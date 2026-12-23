import { create } from 'zustand';
import { realtime, type RealtimeEvent } from '@/shared/realtime/realtime';
import { htmlToMarkdown, markdownToHtml } from './markdown';
import { refreshTasksBadge } from './badge';

/**
 * Данные раздела «Задачи»: тот же /api/todos, что у старого экрана, — задачи
 * общие, старый и новый экраны видят одно и то же.
 *
 * Текст задачи — markdown в metadata.md (как документ MBOX). В description
 * одновременно пишем HTML из него: старый экран читает именно description.
 * Задача без metadata.md (создана в старом экране) открывается переводом её
 * HTML в markdown — при первой правке markdown сохранится рядом.
 */

export type Status = 'pending' | 'in-progress' | 'review' | 'approval' | 'approved' | 'stuck' | 'cancelled' | 'todo';
export type Priority = 'low' | 'medium' | 'high';

export interface Task {
  id: string;
  title: string;
  description?: string;
  status?: Status;
  priority?: Priority;
  completed?: boolean;
  isCompleted?: boolean;
  archived?: boolean;
  dueDate?: string | null;
  listId?: string | null;
  authorId?: string | null;
  assignedById?: string | null;
  assignedBy?: string | null;
  assignedToId?: string | null;
  assignedTo?: string | null;
  assignedToIds?: string[];
  createdAt: string;
  /** Ручной порядок в списке (task_order); 0 — не расставлена, порядок по важности и сроку. */
  taskOrder?: number;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
  chatId?: string;
  /** Поручили другие, а я её ещё не открывал (сервер: todos/seen.py). */
  isNew?: boolean;
  /** Комментарии других после того, как я последний раз открывал задачу (сервер: todos/seen.unread_comments). */
  unreadComments?: number;
  /** Незакрытые ветки комментариев — видны всегда, пока ветку не закрыли (сервер: todos/comments.open_counts). */
  openComments?: number;
}

export interface TaskList {
  id: string; name: string; color?: string; creatorId?: string; allowedUsers?: string[];
  /** Ручной порядок папки на сервере (todo_lists.list_order): меньше — выше в дереве. */
  listOrder?: number;
  /** Папка открыта мне другим человеком: view — только смотреть, edit — править и добавлять задачи. */
  sharedLevel?: 'view' | 'edit';
  /** Папку открыли мне, а я её ещё не открывал (сервер: todos/folders.flag_new). */
  isNew?: boolean;
}

const FOLDER_ORDER_KEY = (uid: string) => `nx:tasks:folder-order:${uid}`;
function readFolderOrder(): string[] {
  try { const raw = JSON.parse(localStorage.getItem(FOLDER_ORDER_KEY(myId())) || '[]'); return Array.isArray(raw) ? raw.map(String) : []; } catch { return []; }
}
function writeFolderOrder(ids: string[]) {
  try { localStorage.setItem(FOLDER_ORDER_KEY(myId()), JSON.stringify(ids)); } catch { /* приватный режим — не запомним */ }
}

/** Списки, которые касаются меня: мои, открытые мне лично или где лежат мои задачи. Плюс текущий.
 *  Порядок: сначала перетащенный вручную (на этом устройстве), потом порядок с сервера, потом по имени. */
export function relevantLists(lists: TaskList[], tasks: Record<string, Task>, currentId?: string | null): TaskList[] {
  const me = myId();
  const used = new Set<string>();
  for (const t of Object.values(tasks)) {
    if (!t.listId) continue;
    if (assigneesOf(t).includes(me) || [t.assignedById, t.authorId].some((id) => id && String(id) === me)) used.add(String(t.listId));
  }
  const local = readFolderOrder();
  const pos = new Map(local.map((id, i) => [id, i]));
  return lists
    .filter((l) => l.id === currentId || l.sharedLevel || String(l.creatorId || '') === me || (l.allowedUsers || []).map(String).includes(me) || used.has(l.id))
    .sort((x, y) => {
      // Новые общие папки — наверх с меткой «Новое», как материалы «Офиса»; после открытия возвращаются на место.
      const fresh = Number(Boolean(y.isNew)) - Number(Boolean(x.isNew));
      if (fresh) return fresh;
      const px = pos.get(x.id), py = pos.get(y.id);
      if (px !== undefined || py !== undefined) return (px ?? Number.MAX_SAFE_INTEGER) - (py ?? Number.MAX_SAFE_INTEGER);
      return (Number(x.listOrder) || 0) - (Number(y.listOrder) || 0) || x.name.localeCompare(y.name, 'ru');
    });
}

export const STATUSES: { id: Status; label: string; tone: string }[] = [
  { id: 'in-progress', label: 'В работе', tone: 'var(--note-blue)' },
  { id: 'pending', label: 'В ожидании', tone: 'var(--note-orange)' },
  { id: 'review', label: 'На проверке', tone: 'var(--note-green)' },
  { id: 'approval', label: 'На согласовании', tone: 'var(--note-purple)' },
  { id: 'approved', label: 'Согласовано', tone: 'var(--note-cyan)' },
  { id: 'stuck', label: 'Застряла', tone: 'var(--note-red)' },
  { id: 'cancelled', label: 'Отменена', tone: 'var(--note-gray)' },
];
export const statusOf = (t: Task): Status => (t.status === 'todo' || !t.status ? 'pending' : t.status);
export const isDone = (t: Task) => Boolean(t.isCompleted ?? t.completed);
export const PRIORITIES: { id: Priority; label: string }[] = [
  { id: 'high', label: 'Высокий' },
  { id: 'medium', label: 'Обычный' },
  { id: 'low', label: 'Низкий' },
];

/** id вошедшего пользователя — единый источник: shared/session. */
export { myId } from '@/shared/session/session';
import { myId } from '@/shared/session/session';

/** Текст задачи в markdown: свой или переведённый из старого HTML. */
export function taskMarkdown(t: Task): string {
  const md = t.metadata?.md;
  return typeof md === 'string' ? md : htmlToMarkdown(t.description || '');
}

export function assigneesOf(t: Task): string[] {
  const ids = (t.assignedToIds && t.assignedToIds.length ? t.assignedToIds : t.assignedToId ? [t.assignedToId] : []).map(String);
  return Array.from(new Set(ids));
}

/** Заказчик задачи — кто поставил (assignedById), иначе автор. */
export function customerOf(t: Task): string {
  return String(t.assignedById || t.authorId || '');
}

/**
 * Исполнители для показа. Задача «себе» (единственный исполнитель — сам заказчик) показывается без исполнителя:
 * человек видит себя заказчиком, а исполнитель подразумевается тот же. Раньше создатель выглядел и заказчиком, и
 * исполнителем, и это путало («кто такой исполнитель?»).
 */
export function shownAssignees(t: Task): string[] {
  const ids = assigneesOf(t);
  const customer = customerOf(t);
  return ids.length === 1 && customer && ids[0] === customer ? [] : ids;
}

/** Кто делает задачу по смыслу: назначенные исполнители, а если их нет — сам заказчик (для группировки «по людям»). */
export function doersOf(t: Task): string[] {
  const ids = shownAssignees(t);
  if (ids.length) return ids;
  const customer = customerOf(t);
  return customer ? [customer] : assigneesOf(t);
}

// ── Цепочка задач ─────────────────────────────────────────────────────────────
// Несколько задач (в одной папке или в разных), выполняемых по очереди: этап за этапом. Хранится в самих задачах —
// metadata.chain = {id, order, name}: id общий у этапов цепочки, order — место этапа (шаг 1024, как ручной порядок).

/** owner — ответственный за этап (роль только для цепочек); нет — заказчик задачи. */
export interface ChainRef { id: string; order: number; name?: string; owner?: string }

export function chainOf(t: Task): ChainRef | null {
  const c = t.metadata?.chain as ChainRef | null | undefined;
  return c && typeof c.id === 'string' && c.id ? c : null;
}

/** Ответственный за этап цепочки: назначенный, по умолчанию — заказчик задачи. Исполнитель — сам по себе. */
export function chainOwnerOf(t: Task): string {
  return String(chainOf(t)?.owner || '') || customerOf(t);
}

/** Записать задаче место в цепочке (или убрать из цепочки — null). Остальные поля metadata не трогаем. */
export function setChain(id: string, chain: ChainRef | null): Promise<void> {
  const t = useTasks.getState().tasks[id];
  if (!t) return Promise.resolve();
  return updateTask(id, { metadata: { ...(t.metadata || {}), chain } });
}

/** Убрать задачи из их цепочек. Остался в цепочке один этап — отвязываем и его: цепочка из одной задачи не нужна. */
export async function removeFromChain(ids: string[]): Promise<void> {
  const all = useTasks.getState().tasks;
  const chains = new Set(ids.map((id) => (all[id] ? chainOf(all[id])?.id : undefined)).filter(Boolean) as string[]);
  const extra = [...chains].flatMap((cid) => {
    const left = Object.values(all).filter((t) => chainOf(t)?.id === cid && !ids.includes(t.id));
    return left.length === 1 ? [left[0].id] : [];
  });
  await Promise.all([...ids, ...extra].map((id) => setChain(id, null)));
}

/** Объединить задачи в новую цепочку в данном порядке. Задачи из других цепочек переходят в новую. */
export async function makeChain(ids: string[], name?: string): Promise<string> {
  const chainId = `chain-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await Promise.all(ids.map((id, i) => setChain(id, { id: chainId, order: (i + 1) * 1024, ...(name ? { name } : {}) })));
  return chainId;
}

// ── Маршруты задач ───────────────────────────────────────────────────────────
// Шаблон маршрута живёт у папки, а запущенный маршрут — в metadata.route задачи:
// одно дело проходит этапы, меняя ответственного, не распадаясь на отдельные задачи.

export interface RouteFieldDef {
  id: string;
  label: string;
  type: 'text' | 'date' | 'checkbox';
  required?: boolean;
  /** Для чекбокса: кому отправить уведомление при отметке. */
  triggerNotify?: string[];
  triggerMessage?: string;
}

export interface RouteActionDef {
  id: string;
  label: string;
  /** null — завершить маршрут. */
  nextStepId: string | null;
  tone?: 'default' | 'primary' | 'danger';
}

export interface RouteStepDef {
  id: string;
  title: string;
  assigneeId?: string | null;
  instructions?: string;
  fields: RouteFieldDef[];
  actions: RouteActionDef[];
}

export interface RouteTemplate {
  id: string;
  listId: string;
  name: string;
  description?: string;
  steps: RouteStepDef[];
  createdBy?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface RouteHistoryEntry {
  id: string;
  at: number;
  by: string;
  byName?: string;
  actionId: string;
  actionLabel: string;
  fromStepId?: string;
  fromStepTitle?: string;
  toStepId?: string | null;
  toStepTitle?: string | null;
  comment?: string;
}

export interface TaskRoute {
  templateId?: string;
  name: string;
  description?: string;
  listId?: string;
  steps: RouteStepDef[];
  stepId: string;
  stepStartedAt?: number;
  startedAt?: number;
  startedBy?: string;
  completed?: boolean;
  completedAt?: number | null;
  values?: Record<string, string | boolean>;
  history?: RouteHistoryEntry[];
}

export function routeOf(t: Task): TaskRoute | null {
  const route = t.metadata?.route as TaskRoute | null | undefined;
  return route && typeof route === 'object' && Array.isArray(route.steps) && route.stepId ? route : null;
}

export function routeStep(route: TaskRoute | null | undefined, stepId?: string | null): RouteStepDef | null {
  if (!route) return null;
  return route.steps.find((s) => s.id === (stepId ?? route.stepId)) || null;
}

async function routeResponse(res: Response): Promise<Task> {
  if (!res.ok) {
    let detail = '';
    try { detail = String((await res.json())?.detail || ''); } catch { /* не JSON */ }
    throw Object.assign(new Error(detail || String(res.status)), { status: res.status, detail });
  }
  const saved = (await res.json()) as Task;
  const id = String(saved.id);
  const prev = useTasks.getState().tasks[id];
  // Запоздавший ответ на сохранение полей не должен откатывать уже пришедший более новый этап.
  if (prev?.updatedAt && saved.updatedAt && String(saved.updatedAt) < String(prev.updatedAt)) return prev;
  const merged = { ...prev, ...saved, id };
  put(merged);
  return merged;
}

const noStore = { cache: 'no-store' as RequestCache };

export const folderRoutes = (listId: string) =>
  fetch(`/api/todos/lists/${encodeURIComponent(listId)}/routes`, noStore)
    .then((r) => json<{ templates: RouteTemplate[]; ready?: boolean }>(r));

function notifyRoutesChanged(listId: string) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('nx:routes-changed', { detail: String(listId) }));
}

export const createFolderRoute = (listId: string, body: { name: string; description?: string; steps: RouteStepDef[] }) =>
  fetch(`/api/todos/lists/${encodeURIComponent(listId)}/routes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...noStore,
  }).then((r) => json<RouteTemplate>(r)).then((saved) => { notifyRoutesChanged(listId); return saved; });

export const updateFolderRoute = (listId: string, routeId: string, body: { name: string; description?: string; steps: RouteStepDef[] }) =>
  fetch(`/api/todos/lists/${encodeURIComponent(listId)}/routes/${encodeURIComponent(routeId)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), ...noStore,
  }).then((r) => json<RouteTemplate>(r)).then((saved) => { notifyRoutesChanged(listId); return saved; });

export const deleteFolderRoute = (listId: string, routeId: string) =>
  fetch(`/api/todos/lists/${encodeURIComponent(listId)}/routes/${encodeURIComponent(routeId)}`, { method: 'DELETE', ...noStore })
    .then((r) => json<{ ok: boolean }>(r)).then((res) => { notifyRoutesChanged(listId); return res; });

export const applyTaskRoute = (taskId: string, templateId: string) =>
  fetch(`/api/todos/${encodeURIComponent(taskId)}/route`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ templateId }),
  }).then(routeResponse);

export const saveTaskRouteValues = (taskId: string, values: Record<string, string | boolean>) =>
  fetch(`/api/todos/${encodeURIComponent(taskId)}/route/values`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }),
  }).then(routeResponse);

export const runTaskRouteAction = (taskId: string, actionId: string, values?: Record<string, string | boolean>, comment = '') =>
  fetch(`/api/todos/${encodeURIComponent(taskId)}/route/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId, ...(values ? { values } : {}), ...(comment.trim() ? { comment: comment.trim() } : {}) }),
  }).then(routeResponse);

export const removeTaskRoute = (taskId: string) =>
  fetch(`/api/todos/${encodeURIComponent(taskId)}/route`, { method: 'DELETE' }).then(routeResponse);

// ── Стор ────────────────────────────────────────────────────────────────────

interface State {
  tasks: Record<string, Task>;
  lists: TaskList[];
  phase: 'loading' | 'ready' | 'error';
}

const CACHE_KEY = 'nx:tasks-cache';

function readCache(): Pick<State, 'tasks' | 'lists'> | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as { tasks: Task[]; lists: TaskList[]; uid: string };
    if (d.uid !== myId()) return null;
    return { tasks: Object.fromEntries(d.tasks.map((t) => [t.id, t])), lists: d.lists };
  } catch { return null; }
}

let cacheTimer = 0;
function writeCacheSoon() {
  window.clearTimeout(cacheTimer);
  cacheTimer = window.setTimeout(() => {
    const s = useTasks.getState();
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ uid: myId(), tasks: Object.values(s.tasks), lists: s.lists })); } catch { /* переполнено — не страшно */ }
  }, 500);
}

export const useTasks = create<State>(() => ({ tasks: {}, lists: [], phase: 'loading' }));

let booted = false;
let inflight: Promise<void> | null = null;

/** Первая загрузка: сразу из кэша, затем с сервера. Повторные вызовы — один запрос. */
export function loadTasks(): Promise<void> {
  if (!booted) {
    booted = true;
    const cached = readCache();
    if (cached) useTasks.setState({ ...cached, phase: 'ready' });
    listen();
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const res = await fetch(`/api/todos?userId=${encodeURIComponent(myId())}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const d = (await res.json()) as { todos?: Task[]; lists?: TaskList[] };
      const tasks: Record<string, Task> = {};
      for (const t of d.todos || []) if (t && t.id && !t.archived) tasks[String(t.id)] = { ...t, id: String(t.id) };
      // Черновики живут только здесь — сервер о них не знает, переносим как есть.
      for (const t of Object.values(useTasks.getState().tasks)) if (isDraft(t.id)) tasks[t.id] = t;
      useTasks.setState({ tasks, lists: d.lists || [], phase: 'ready' });
      writeCacheSoon();
    } catch {
      useTasks.setState((s) => ({ phase: Object.keys(s.tasks).length ? 'ready' : 'error' }));
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function put(t: Task) {
  useTasks.setState((s) => ({ tasks: { ...s.tasks, [t.id]: t } }));
  writeCacheSoon();
}

/** Число незакрытых веток в списке — когда задача загрузилась или ветку закрыли/открыли. */
export function setTaskOpenComments(id: string, count: number): void {
  const t = useTasks.getState().tasks[id];
  if (t && t.openComments !== count) put({ ...t, openComments: count });
}

const openCommentTimers = new Map<string, number>();

/** Закрытие ветки приходит событием без нового числа — перечитываем комментарии этой задачи. */
function scheduleOpenComments(id: string): void {
  const prev = openCommentTimers.get(id);
  if (prev) window.clearTimeout(prev);
  openCommentTimers.set(id, window.setTimeout(() => {
    openCommentTimers.delete(id);
    void refreshOpenComments(id);
  }, 400));
}

async function refreshOpenComments(id: string): Promise<void> {
  if (!useTasks.getState().tasks[id]) return;
  try {
    const res = await fetch(`/api/todos/${encodeURIComponent(id)}/comments`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as { comments?: { parentId?: string | null; resolved?: boolean }[] };
    setTaskOpenComments(id, (data.comments || []).filter((c) => !c.parentId && !c.resolved).length);
  } catch { /* нет связи — останется прежнее число */ }
}

/** Задачи приходят по тому же сокету, что и чаты: task_created / task_updated. */
function listen() {
  realtime.subscribe((e: RealtimeEvent) => {
    if (e.type !== 'task_created' && e.type !== 'task_updated' && e.type !== 'task_deleted') return;
    const id = String(e.taskId || '');
    if (!id) return;
    if (e.type === 'task_deleted') {
      useTasks.setState((s) => { const next = { ...s.tasks }; delete next[id]; return { tasks: next }; });
      return;
    }
    const incoming = e.task as Task | undefined;
    if (!incoming) return;
    // Итог правки пришёл — поток «агент пишет» по этой задаче закончен.
    if (useTaskStream.getState().byId[id]) useTaskStream.setState((st) => { const next = { ...st.byId }; delete next[id]; return { byId: next }; });
    const cur = useTasks.getState().tasks[id];
    // Новая задача от другого человека, где я исполнитель, — «Новое», пока не открою.
    if (e.type === 'task_created' && !cur && assigneesOf(incoming).includes(myId()) && String(incoming.assignedById || incoming.authorId || '') !== myId()) incoming.isNew = true;
    // Своя правка, которую мы ещё сохраняем, важнее эха с сервера.
    if (dirty.has(id)) return;
    put({ ...cur, ...incoming, id });
  });
  // Комментарий к задаче — как сообщение: открыта эта задача и окно на виду — сразу прочитано; иначе +1 у задачи.
  // Незакрытые ветки считаются отдельно: число видно в списке, пока ветку не закрыли.
  realtime.subscribe((e: RealtimeEvent) => {
    if (e.type !== 'task_comments') return;
    const id = String(e.taskId || '');
    const t = useTasks.getState().tasks[id];
    if (!t) return;
    const action = (e as { action?: string }).action;
    if (action === 'added') {
      if (!(e as { parentId?: string | null }).parentId) put({ ...t, openComments: (t.openComments || 0) + 1 });
      if (openTaskId === id && document.visibilityState === 'visible') { markTaskSeen(id, true); return; }
      const me = myId();
      const mine = assigneesOf(t).includes(me) || [t.assignedById, t.authorId, (t.metadata?.chain as { owner?: string } | undefined)?.owner].some((x) => x && String(x) === me);
      if (mine) put({ ...t, unreadComments: (t.unreadComments || 0) + 1 });
      return;
    }
    // Ветку закрыли/удалили — точное число знает сервер: перечитываем комментарии этой задачи.
    scheduleOpenComments(id);
  });
  // Агент пишет задачу (MCP task_create/task_update): частичный текст — только на экран, в базу пишет итог.
  realtime.subscribe((e: RealtimeEvent) => {
    if (e.type !== 'task_stream') return;
    const id = String(e.taskId || '');
    if (!id) return;
    const ev = e as unknown as { agent?: string; md?: string; title?: string };
    useTaskStream.setState((st) => ({ byId: { ...st.byId, [id]: { agent: String(ev.agent || 'Агент'), md: String(ev.md || ''), title: ev.title, at: Date.now() } } }));
    // Итог может не дойти (сеть) — поток гаснет сам.
    window.setTimeout(() => {
      const cur = useTaskStream.getState().byId[id];
      if (cur && Date.now() - cur.at > 3500) useTaskStream.setState((st) => { const next = { ...st.byId }; delete next[id]; return { byId: next }; });
    }, 4000);
  });
  // После переподключения — перечитать: пока сокета не было, события не приходили.
  // resync — после переподключения; tasks_resync — папку открыли или закрыли (набор видимых задач изменился).
  realtime.subscribe((e: RealtimeEvent) => { if (e.type === 'resync' || e.type === 'tasks_resync') void loadTasks(); });
}

const dirty = new Set<string>();

/** Задачи, которые сейчас «печатает» агент: частичный текст для показа (не сохраняется). */
export const useTaskStream = create<{ byId: Record<string, { agent: string; md: string; title?: string; at: number }> }>(() => ({ byId: {} }));

/** Человек открыл задачу — снять «Новое» (у себя сразу, на сервере — отметкой). */
export function markTaskSeen(id: string, force = false): void {
  const t = useTasks.getState().tasks[id];
  if (!t || isDraft(id) || (!force && !t.isNew && !t.unreadComments)) return;
  if (t.isNew || t.unreadComments) put({ ...t, isNew: false, unreadComments: 0 });
  void fetch(`/api/todos/${encodeURIComponent(id)}/seen`, { method: 'POST' }).catch(() => undefined).finally(() => refreshTasksBadge(0));
}

/** Какая задача сейчас открыта (TaskDocument): её новые комментарии сразу прочитаны. */
let openTaskId: string | null = null;
export function setOpenTask(id: string | null): void { openTaskId = id; }

// ── Запись ──────────────────────────────────────────────────────────────────

async function send(method: 'POST' | 'PUT', body: Record<string, unknown>): Promise<Task> {
  const res = await fetch('/api/todos', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    // Отказ сервера («папка открыта только на просмотр») — его словами; иначе — код ответа.
    let detail = '';
    try { detail = String((await res.json())?.detail || ''); } catch { /* не JSON */ }
    throw Object.assign(new Error(detail || String(res.status)), { status: res.status, detail });
  }
  return (await res.json()) as Task;
}

export async function createTask(init: Partial<Task> & { md?: string }): Promise<Task> {
  const me = myId();
  const md = init.md ?? '';
  const assignees = init.assignedToIds?.length ? init.assignedToIds : [init.assignedToId || me];
  const saved = await send('POST', {
    type: 'todo',
    title: init.title || '',
    description: markdownToHtml(md),
    status: init.status || 'pending',
    priority: init.priority || 'medium',
    authorId: me,
    assignedById: init.assignedById ?? me,
    ...(init.assignedBy ? { assignedBy: init.assignedBy } : {}),
    assignedToId: assignees[0],
    assignedToIds: assignees,
    // Без явной папки — вне папок (раньше задача молча попадала в первый список).
    listId: init.listId ?? null,
    dueDate: init.dueDate || null,
    metadata: { ...(init.metadata || {}), md },
  });
  const t = { ...saved, id: String(saved.id) };
  put(t);
  return t;
}

// ── Черновик новой задачи ───────────────────────────────────────────────────
// Новая задача сначала — черновик: только у автора, на сервер не уходит, исполнители её не видят и уведомлений не
// получают. Можно спокойно написать текст, выбрать исполнителей и срок, а потом «Создать» — задача появится у всех
// сразу целиком. Черновик лежит в кэше задач (localStorage) и переживает перезагрузку. После создания — обычная
// совместная задача с автосохранением.

export const isDraft = (id: string | null | undefined) => Boolean(id && String(id).startsWith('draft-'));

export function newDraft(init: Partial<Task> = {}): Task {
  const me = myId();
  const now = new Date().toISOString();
  const t: Task = {
    id: `draft-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    title: '', status: 'pending', priority: 'medium', authorId: me, assignedById: me, assignedToId: me, assignedToIds: [me],
    listId: null, dueDate: null, createdAt: now, updatedAt: now, metadata: { md: '' }, ...init,
  };
  put(t);
  return t;
}

/** Создать задачу из черновика: одним запросом со всем, что в нём выбрано. Черновик убирается. */
export async function publishDraft(id: string): Promise<Task> {
  const d = useTasks.getState().tasks[id];
  if (!d) throw new Error('draft gone');
  const md = taskMarkdown(d);
  const t = await createTask({ ...d, md, metadata: { ...(d.metadata || {}) } });
  useTasks.setState((s) => { const next = { ...s.tasks }; delete next[id]; return { tasks: next }; });
  writeCacheSoon();
  return t;
}

/** Правка полей: сразу в стор, затем на сервер. Ошибка — откат и исключение. */
export async function updateTask(id: string, patch: Partial<Task>): Promise<void> {
  const before = useTasks.getState().tasks[id];
  if (!before) return;
  if (isDraft(id)) { put({ ...before, ...patch, updatedAt: new Date().toISOString() }); return; }
  put({ ...before, ...patch, updatedAt: new Date().toISOString() });
  dirty.add(id);
  try {
    const saved = await send('PUT', { id, ...patch });
    put({ ...useTasks.getState().tasks[id], ...saved, id });
  } catch (e) {
    put(before);
    throw e;
  } finally {
    dirty.delete(id);
  }
}

/** Текст задачи: заголовок — первая строка, markdown — в metadata.md, HTML — в description. */
export function saveText(id: string, title: string, md: string): Promise<void> {
  const t = useTasks.getState().tasks[id];
  return updateTask(id, {
    title,
    description: markdownToHtml(md),
    metadata: { ...(t?.metadata || {}), md },
  });
}

export async function deleteTask(id: string): Promise<void> {
  const before = useTasks.getState().tasks[id];
  useTasks.setState((s) => { const next = { ...s.tasks }; delete next[id]; return { tasks: next }; });
  if (isDraft(id)) { writeCacheSoon(); return; }
  const res = await fetch(`/api/todos?id=${encodeURIComponent(id)}&type=todo`, { method: 'DELETE' });
  if (!res.ok) {
    if (before) put(before);
    throw new Error(String(res.status));
  }
  writeCacheSoon();
}


// ── Папки ───────────────────────────────────────────────────────────────────
// Папка — «список» задач на сервере. Создатель управляет названием, цветом и доступом; открытая другому человеку
// папка показывает ему все её задачи (todos/folders.py).

export const FOLDER_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#6b7280'];

/** Доступом и настройками папки управляет её создатель. */
export function canManageFolder(l: TaskList): boolean {
  if (l.sharedLevel) return false;
  return String(l.creatorId || '') === myId();
}

/** Может ли человек добавлять задачи в папку: своя, общая на правку или открытая всем (view — нельзя). */
export const canAddToFolder = (l: TaskList | undefined) => !l || l.sharedLevel !== 'view';

async function listCall(method: 'POST' | 'PUT' | 'DELETE', body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = method === 'DELETE' ? `/api/todos?id=${encodeURIComponent(String(body.id))}&type=list` : '/api/todos';
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : JSON.stringify({ type: 'list', ...body }) });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

function setLists(fn: (lists: TaskList[]) => TaskList[]) {
  useTasks.setState((s) => ({ lists: fn(s.lists) }));
  writeCacheSoon();
}

/** Новая папка. По умолчанию личная: в allowedUsers — только я (пустой список сервер считает «открыт всем»). */
export async function createFolder(name: string, color: string): Promise<TaskList> {
  const me = myId();
  const maxOrder = Math.max(0, ...useTasks.getState().lists.map((l) => Number(l.listOrder) || 0));
  const order = maxOrder + 1024;
  const saved = (await listCall('POST', { name, color, allowedUsers: [me], order })) as unknown as TaskList;
  const list: TaskList = { ...saved, id: String(saved.id), name: saved.name || name, color: saved.color || color, creatorId: me, listOrder: Number(saved.listOrder) || order };
  setLists((l) => [...l, list]);
  writeFolderOrder([...readFolderOrder(), list.id]);
  return list;
}

export async function updateFolder(id: string, patch: { name?: string; color?: string }): Promise<void> {
  const before = useTasks.getState().lists;
  setLists((l) => l.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  try { await listCall('PUT', { id, ...patch }); } catch (e) { setLists(() => before); throw e; }
}

/**
 * Переставить папки: порядок запоминаем у себя сразу (он общий для дерева, фильтров и выпадающих списков),
 * а свои папки заодно сохраняем на сервере (list_order), чтобы порядок пришёл и на другие устройства.
 * Чужие папки сервер менять не даст — они остаются в порядке этого устройства.
 */
export async function reorderFolders(ordered: TaskList[]): Promise<boolean> {
  const ids = ordered.map((l) => l.id);
  writeFolderOrder(ids);
  const nextOrder = new Map(ids.map((id, i) => [id, (i + 1) * 1024]));
  const before = useTasks.getState().lists;
  useTasks.setState((s) => ({ lists: s.lists.map((l) => (nextOrder.has(l.id) ? { ...l, listOrder: nextOrder.get(l.id)! } : l)) }));
  writeCacheSoon();
  const changed = ordered.filter((l) => canManageFolder(l) && (Number(l.listOrder) || 0) !== nextOrder.get(l.id));
  if (!changed.length) return true;
  try {
    await Promise.all(changed.map((l) => listCall('PUT', { id: l.id, order: nextOrder.get(l.id) })));
    return true;
  } catch {
    useTasks.setState({ lists: before });
    return false;
  }
}

/** Удалить папку. Задачи остаются у своих участников — просто без папки. */
export async function deleteFolder(id: string): Promise<void> {
  const before = useTasks.getState().lists;
  setLists((l) => l.filter((x) => x.id !== id));
  try { await listCall('DELETE', { id }); } catch (e) { setLists(() => before); throw e; }
}

export interface FolderShare { userId: string; level: 'view' | 'edit' }

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).detail || ''; } catch { /* не JSON */ }
    throw new Error(detail || String(res.status));
  }
  return (await res.json()) as T;
}

/** Человек открыл папку задач — снять «Новое» (у себя сразу, на сервере — отметкой). */
export function markFolderSeen(id: string): void {
  const list = useTasks.getState().lists.find((x) => x.id === id);
  if (!list || !list.isNew) return;
  setLists((lists) => lists.map((x) => (x.id === id ? { ...x, isNew: false } : x)));
  void fetch(`/api/todos/lists/${encodeURIComponent(id)}/seen`, { method: 'POST' }).catch(() => undefined);
}

export const folderShares = (id: string) => fetch(`/api/todos/lists/${encodeURIComponent(id)}/shares`).then((r) => json<{ owner: string; shares: FolderShare[] }>(r));
export const saveFolderShares = (id: string, shares: FolderShare[]) => fetch(`/api/todos/lists/${encodeURIComponent(id)}/shares`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shares }),
}).then((r) => json<{ owner: string; shares: FolderShare[] }>(r));
export const folderTaskCount = (id: string) => fetch(`/api/todos/lists/${encodeURIComponent(id)}/summary`).then((r) => json<{ tasks: number }>(r)).then((d) => d.tasks);

// ── История версий ──────────────────────────────────────────────────────────

export interface TaskVersion { id: number; title: string; label: string; savedBy: string; savedByName: string; createdAt: string; size: number }

export const taskVersions = (id: string) => fetch(`/api/todos/${encodeURIComponent(id)}/versions`, { cache: 'no-store' }).then((r) => json<{ versions: TaskVersion[]; ready: boolean }>(r));
export const taskVersion = (id: string, version: number) => fetch(`/api/todos/${encodeURIComponent(id)}/versions/${version}`).then((r) => json<{ id: number; title: string; md: string; label: string; createdAt: string }>(r));
export const saveTaskVersion = (id: string, label: string) => fetch(`/api/todos/${encodeURIComponent(id)}/versions`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }),
}).then((r) => json<{ id: number }>(r));
/** Сервер кладёт текущее состояние в историю и отдаёт версию; применяет её вызывающий — обычным сохранением (saveText). */
export const restoreTaskVersion = (id: string, version: number) => fetch(`/api/todos/${encodeURIComponent(id)}/versions/${version}/restore`, { method: 'POST' })
  .then((r) => json<{ id: number; title: string; md: string }>(r));

// ── Поручение агенту «Ядра» ─────────────────────────────────────────────────
// Агент просыпается по сроку (и повтору) задачи, выполняет, пишет отчёт в задачу и засыпает (core_agents/task_agent.py).

export interface AgentReport { id: number; runAt: string; status: 'ok' | 'failed'; text: string; threadId: string }
export interface TaskAgent {
  ready: boolean;
  agents: { provider: string; label: string; model: string }[];
  enabled: boolean;
  provider?: string; effort?: 'low' | 'medium' | 'high'; time?: string; completeOnSuccess?: boolean;
  threadId?: string; nextRun?: string | null; lastStatus?: string; summary?: string;
  reports: AgentReport[];
}
export interface TaskAgentSave { enabled: boolean; provider?: string; effort?: string; time?: string; completeOnSuccess?: boolean; runNow?: boolean }

/** Новый отчёт агента пришёл по сокету: открытая задача перечитывает свои отчёты. */
export const useAgentReportTick = create<{ tick: number }>(() => ({ tick: 0 }));
realtime.subscribe((e: RealtimeEvent) => { if (e.type === 'task_agent_report') useAgentReportTick.setState((s) => ({ tick: s.tick + 1 })); });

export const taskAgent = (id: string) => fetch(`/api/todos/${encodeURIComponent(id)}/agent`, { cache: 'no-store' }).then((r) => json<TaskAgent>(r));
export const saveTaskAgent = (id: string, body: TaskAgentSave) => fetch(`/api/todos/${encodeURIComponent(id)}/agent`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => json<TaskAgent>(r));
export const runTaskAgent = (id: string) => fetch(`/api/todos/${encodeURIComponent(id)}/agent/run`, { method: 'POST' }).then((r) => json<TaskAgent>(r));
