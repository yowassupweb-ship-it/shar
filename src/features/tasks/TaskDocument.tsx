import { createPortal } from 'react-dom';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import {
  AlertCircle, ArrowLeft, Bot, CalendarDays, Check, ChevronDown, ChevronRight, Cloud, FileText, Flag, FolderClosed, FolderPlus, History, Link2, MoreHorizontal, Paperclip,
  Repeat, SlidersHorizontal, Trash2, UserPlus, Workflow,
} from 'lucide-react';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { showToast } from '@/shared/ui/Toast';
import { EditorModeSwitch } from '@/shared/markdown/EditorModeSwitch';
import { withImageWidth } from '@/shared/markdown/imageSize';
import { applyScrollAnchor, captureScrollAnchor, type ScrollAnchor } from '@/shared/markdown/scrollAnchor';
import { useScrollMemory } from '@/shared/navigation/sectionMemory';
import { displayName, useChatStore } from '@/features/chat';
import { Avatar } from '@/shared/ui/Avatar';
import { CommentIcon } from '@/shared/ui/CommentIcon';
import { askConfirm, Menu, MenuItem, overlayRoot, Sheet, type MenuAnchor } from '@/shared/ui/overlay';
import {
  assigneesOf, canAddToFolder, canManageFolder, chainOf, chainOwnerOf, customerOf, deleteTask, routeOf, routeStep, setChain, setOpenTask, setTaskOpenComments, shownAssignees, useTaskStream, isDraft, publishDraft, relevantLists, isDone, myId, PRIORITIES, saveText, STATUSES, statusOf, taskMarkdown, updateTask, useTasks,
  type Priority, type Status, type Task,
} from './api';
import { daysId, daysOf, repeatIdOf, repeatLabel, repeatTimeOf, syncTaskRepeat, TASK_REPEATS, WEEKDAYS } from './repeat';
import { DatePicker } from '@/shared/ui/DatePicker';
import { parseDue } from './due';
import { TaskVersionsSheet } from './VersionsSheet';
import { FolderSheet } from './Folders';
import { CommentsPanel, useCommentSource, type CommentAnchor } from '@/features/workspace';
import { recordVisit } from '@/features/spotlight';
import { links } from '@/shared/navigation/routes';
import { findQuote, selectionAnchor, taskCommentSource, TaskTextMenu, useQuoteHighlights } from './TaskComments';
// Визуальный редактор (TipTap) — отдельным куском: список задач открывается без него.
import type { TaskEditorHandle } from './TaskEditor';
const TaskEditor = lazy(() => import('./TaskEditor'));
import TaskFilePreview from './TaskFilePreview';
import { AgentReports, AgentSheet } from './AgentTask';
import TaskRoutePanel, { TaskTriggerMenu } from './TaskRoutePanel';
import RouteTemplatesSheet from './RouteTemplatesSheet';
import { taskAgent, type TaskAgent } from './api';
import { useAgentBridge } from '@/shared/core/agentBridge';
import { Spinner } from '@/shared/ui/Spinner';
import { AttachmentList, AttachPicker, attachmentsOf, LinkSheet, type Attachment, type TaskFile } from './attachments';

/** Сообщает, что ленивый редактор уже на экране: после этого возвращаем прокрутку. */
function AfterMount({ onMount }: { onMount: () => void }) {
  useEffect(() => { onMount(); }, [onMount]);
  return null;
}

/**
 * Задача — документ, как заметка MBOX: первая строка — крупный заголовок,
 * дальше markdown с панелью форматирования. Два режима — «Просмотр» (чек-лист
 * кликается прямо в тексте) и «Правка»; пустая задача сразу в правке.
 * Сохраняется само через 700 мс после последней правки и при уходе.
 * Сверху — свойства задачи: статус, исполнители, срок, важность, список.
 */

const SAVE_DELAY = 700;
type SaveState = 'saved' | 'pending' | 'saving' | 'error';

const dateFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
export function dueLabel(iso?: string | null): { text: string; late: boolean } | null {
  const due = parseDue(iso);
  if (!due) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(due.day.getFullYear(), due.day.getMonth(), due.day.getDate());
  const diff = Math.round((day.getTime() - today.getTime()) / 86400000);
  const date = diff === 0 ? 'Сегодня' : diff === 1 ? 'Завтра' : diff === -1 ? 'Вчера' : dateFmt.format(due.day);
  // Со временем задача просрочена, как только оно прошло; без времени — когда кончился день срока.
  const late = diff < 0 || (diff === 0 && Boolean(due.time) && due.day.getTime() < now.getTime());
  return { text: due.time ? `${date}, ${due.time}` : date, late };
}

/** Сколько длится уезд панели комментариев (tasks.css, ntd-cm-close). */
const CM_CLOSE_MS = 230;

export default function TaskDocument({ task, onBack, onGone, onCreated }: {
  task: Task;
  onBack: () => void;
  onGone: () => void;
  /** Черновик стал задачей: новый id (адрес и выбор в списке переезжают на него). */
  onCreated?: (id: string) => void;
}) {
  const draft = isDraft(task.id);
  const [publishing, setPublishing] = useState(false);
  const initial = useMemo(() => {
    const md = taskMarkdown(task);
    return { title: task.title || '', md };
    // Документ живёт, пока открыта эта задача: чужие правки текста подхватываем ниже.
  }, [task.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const [title, setTitle] = useState(initial.title);
  const [md, setMd] = useState(initial.md);
  // Два режима: просмотр и «Правка» (визуальный редактор, без разметки). Хранится по-прежнему markdown.
  const [mode, setMode] = useState<'preview' | 'visual'>(() => (initial.title || initial.md.trim() ? 'preview' : 'visual'));
  const editing = mode !== 'preview';
  // Прокрутка страницы при смене режима: редактор ленивый, на миг показывает заглушку — без этого
  // список возвращался бы к началу документа. Запоминаем до переключения и возвращаем после.
  const pageRef = useRef<HTMLDivElement>(null);
  const savedTop = useScrollMemory(pageRef, `task:${myId()}:${task.id}`);
  const keepScroll = useRef(savedTop);
  const keepHeight = useRef(0);
  const scrollAnchor = useRef<ScrollAnchor | null>(null);
  const switchMode = (next: 'preview' | 'visual') => {
    if (next === mode) return;
    if (pageRef.current) {
      keepScroll.current = pageRef.current.scrollTop;
      keepHeight.current = pageRef.current.scrollHeight;
      scrollAnchor.current = captureScrollAnchor(pageRef.current);
    }
    if (editing) void save();
    setMode(next);
  };
  const [state, setState] = useState<SaveState>('saved');
  const saved = useRef(initial);
  const latest = useRef(initial);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState<{ kind: 'status' | 'priority' | 'list' | 'more' | 'date' | 'repeat' | 'attach'; anchor: MenuAnchor; fromDetails?: boolean; flushRect?: DOMRect } | null>(null);
  const [attachSheet, setAttachSheet] = useState<'office' | 'cloud' | 'link' | null>(null);
  const [uploading, setUploading] = useState(0);
  const [preview, setPreview] = useState<TaskFile | null>(null);
  const taskEditor = useRef<TaskEditorHandle>(null);
  const filePick = useRef<HTMLInputElement>(null);
  const [people, setPeople] = useState<'assignees' | 'customer' | 'owner' | null>(null);
  const [versions, setVersions] = useState(false);
  const [newFolder, setNewFolder] = useState(false);
  // Компактное меню «Триггер» в свойствах/деталях и редактор шаблонов из меню «Ещё».
  const [triggerMenu, setTriggerMenu] = useState<MenuAnchor | null>(null);
  const [routesSetup, setRoutesSetup] = useState(false);
  // Редко меняемые свойства — во всплывающей панели справа от «Детали»: она не сдвигает текст задачи.
  const [detailsAnchor, setDetailsAnchor] = useState<HTMLElement | null>(null);
  // Телефон: кнопка форматирования из визуального редактора встаёт в шапку, а не плавает поверх текста.
  const [fmtSlot, setFmtSlot] = useState<HTMLElement | null>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const detailsBtnRef = useRef<HTMLButtonElement>(null);
  const propsRef = useRef<HTMLDivElement>(null);
  const extrasProbeRef = useRef<HTMLDivElement>(null);
  const [inlineExtras, setInlineExtras] = useState(false);
  const [detailsPos, setDetailsPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const btn = detailsAnchor;
    const el = detailsRef.current;
    if (!btn || !el) return undefined;
    const margin = 8;
    const r = btn.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    // Первое окно — под кнопкой, прижав правый край к кнопке.
    const left = Math.max(margin, Math.min(r.right - box.width, window.innerWidth - margin - box.width));
    const top = Math.max(margin, Math.min(r.bottom + 6, window.innerHeight - margin - box.height));
    setDetailsPos({ left, top });
    return undefined;
  }, [detailsAnchor]);
  useEffect(() => {
    if (!detailsAnchor || !detailsPos) return;
    detailsRef.current?.querySelector<HTMLElement>('.ntd-details-row')?.focus({ preventScroll: true });
  }, [detailsAnchor, detailsPos]);
  useEffect(() => {
    if (!detailsAnchor) return undefined;
    const close = (returnFocus: boolean) => {
      setDetailsAnchor(null);
      if (returnFocus) detailsBtnRef.current?.focus({ preventScroll: true });
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (detailsRef.current?.contains(t) || detailsAnchor.contains(t)) return;
      // Пока человек выбирает значение во вложенном меню или листе, панель не закрываем.
      if ((t as HTMLElement).closest?.('.nx-menu, .nx-sheet, .nx-scrim')) return;
      close(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') close(true); };
    const onResize = () => close(false);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [detailsAnchor]);
  // Сколько свойств показать в строке: если все влезают — наружу, иначе всё в «Детали».
  // ── Комментарии, как в документах: панель справа (открыта/закрыта — помним), ветки к выделенному тексту ──
  const [cmOpen, setCmOpenState] = useState(() => { try { return localStorage.getItem('nx:task-comments') === '1'; } catch { return false; } });
  const setCmOpen = (v: boolean) => { setCmOpenState(v); try { localStorage.setItem('nx:task-comments', v ? '1' : '0'); } catch { /* без памяти */ } };
  // В Electron панель сразу занимает своё место. Только в браузере ждём конца анимации закрытия.
  const [keepComments, setKeepComments] = useState(false);
  useEffect(() => {
    if (window.sharDesktop) return;
    if (cmOpen) { setKeepComments(true); return; }
    if (!keepComments) return;
    const t = window.setTimeout(() => setKeepComments(false), CM_CLOSE_MS);
    return () => window.clearTimeout(t);
  }, [cmOpen, keepComments]);
  const commentSource = useMemo(() => taskCommentSource(draft ? null : task.id), [draft, task.id]);
  const comments = useCommentSource(commentSource);
  // В списке у задачи — то же число, что на кнопке комментариев: незакрытые ветки.
  useEffect(() => {
    if (!draft && comments.loaded) setTaskOpenComments(task.id, comments.open.length);
  }, [comments.loaded, comments.open.length, draft, task.id]);
  const [cmFocus, setCmFocus] = useState(0);
  const [cmThread, setCmThread] = useState<{ sheet: string; cell: string; quote?: string; tick: number } | null>(null);
  const restorePosition = useCallback(() => {
    const el = pageRef.current;
    if (!el) return;
    if (scrollAnchor.current && applyScrollAnchor(el, scrollAnchor.current)) return;
    el.scrollTop = keepScroll.current;
    requestAnimationFrame(() => { if (pageRef.current) pageRef.current.scrollTop = keepScroll.current; });
  }, []);
  // Смена режима: вернуть то же место (скриншот/абзац), когда новый вид уже отрисован.
  useLayoutEffect(() => { restorePosition(); }, [mode, restorePosition]);
  // Скриншоты догружаются после переключения — возвращаем якорь и после их загрузки.
  useEffect(() => {
    const el = pageRef.current;
    if (!el) return undefined;
    const restore = () => { if (scrollAnchor.current) applyScrollAnchor(el, scrollAnchor.current); };
    const cancel = () => { scrollAnchor.current = null; };
    el.addEventListener('load', restore, true);
    el.addEventListener('wheel', cancel, { passive: true, once: true });
    el.addEventListener('touchstart', cancel, { passive: true, once: true });
    el.addEventListener('keydown', cancel, { once: true });
    const timer = window.setTimeout(() => el.removeEventListener('load', restore, true), 2500);
    return () => {
      el.removeEventListener('load', restore, true);
      el.removeEventListener('wheel', cancel);
      el.removeEventListener('touchstart', cancel);
      el.removeEventListener('keydown', cancel);
      window.clearTimeout(timer);
    };
  }, [mode]);
  const [textMenu, setTextMenu] = useState<{ x: number; y: number } | null>(null);
  // Привязка — последнее выделение в тексте задачи: в поле комментария фокус уходит из текста, и выделение гаснет.
  const lastAnchor = useRef<CommentAnchor | null>(null);
  useEffect(() => {
    const onSel = () => {
      const sel = window.getSelection();
      const el = pageRef.current;
      if (!el || !sel || !sel.rangeCount || !el.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
      lastAnchor.current = selectionAnchor(el);
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);
  const getCommentAnchor = useCallback(() => lastAnchor.current, []);
  const startComment = useCallback(() => {
    if (draft) { showToast('Комментарии — после создания задачи', 'info'); return; }
    lastAnchor.current = selectionAnchor(pageRef.current) ?? lastAnchor.current;
    setCmOpen(true);
    setCmFocus((n) => n + 1);
  }, [draft]);
  const quotes = useMemo(() => {
    const out: Array<{ quote: string; color?: string }> = [];
    for (const t of comments.open) {
      const a = t.root.anchor;
      if (!a || !('kind' in a) || a.kind !== 'text' || !a.quote) continue;
      out.push({ quote: a.quote, color: t.root.color || (a as { color?: string }).color });
    }
    return out;
  }, [comments.open]);
  const quoteAt = useQuoteHighlights(pageRef, quotes, `${md}${mode}${title}`);
  const jumpToQuote = (anchor: CommentAnchor) => {
    if (anchor.kind !== 'text' || !pageRef.current) return;
    const range = findQuote(pageRef.current, anchor.quote);
    if (!range) { showToast('Этого текста в задаче больше нет', 'info'); return; }
    (range.startContainer.parentElement)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  // Щелчок по подсвеченному тексту — открыть его ветку.
  const onPageClick = (e: React.MouseEvent) => {
    if (e.target instanceof HTMLImageElement && e.target.closest('.nve-img')) {
      setPreview({ type: 'file', url: withImageWidth(e.target.src, null), name: e.target.alt || 'Изображение', image: true });
      return;
    }
    const quote = quoteAt(e.clientX, e.clientY);
    if (!quote) return;
    setCmOpen(true);
    setCmThread({ sheet: '', cell: '', quote, tick: Date.now() });
  };
  const assigneeHover = useHoverCard();
  // Поручение агенту «Ядра»: чип показываем, если «Ядро» человеку включено.
  const agentOn = useAgentBridge((s) => s.available);
  const [agentSheet, setAgentSheet] = useState<TaskAgent | null>(null);
  const [agentVersion, setAgentVersion] = useState(0);
  const openAgent = () => { taskAgent(task.id).then(setAgentSheet).catch(() => showToast('Не удалось открыть настройки агента — нет связи с сервером.', 'error')); };
  const users = useChatStore((s) => s.users);
  const allLists = useTasks((s) => s.lists);
  // Открытая задача: её новые комментарии сразу прочитаны (api.ts, task_comments).
  useEffect(() => { setOpenTask(task.id); return () => setOpenTask(null); }, [task.id]);
  // «Где я» для агента «Ядра» (core/whereAmI): открытая задача — с id, чтобы «здесь», «в этой задаче» значило её,
  // и агент правил её task_update (текст идёт открывшим потоком, на глазах).
  const visitTitle = task.title || '';
  useEffect(() => {
    if (isDraft(task.id) || !visitTitle) return;
    recordVisit({ id: task.id, kind: 'task', title: visitTitle, subtitle: 'Задача', path: links.task(task.id) });
  }, [task.id, visitTitle]);
  const tasksById = useTasks((s) => s.tasks);
  // Только «свои» списки: созданные мной, открытые мне, или где есть мои задачи.
  const lists = useMemo(() => relevantLists(allLists, tasksById, task.listId), [allLists, tasksById, task.listId]);

  // Папка открыта мне только на просмотр, а в самой задаче я не участвую — править нельзя (сервер тоже не даст).
  const viewOnly = allLists.find((l) => l.id === task.listId)?.sharedLevel === 'view'
    && !assigneesOf(task).includes(myId()) && ![task.authorId, task.assignedById].some((id) => id && String(id) === myId());

  useEffect(() => { latest.current = { title, md }; }, [title, md]);

  const save = useCallback(async () => {
    const cur = latest.current;
    if (cur.title === saved.current.title && cur.md === saved.current.md) { setState('saved'); return; }
    setState('saving');
    try {
      await saveText(task.id, cur.title.trim(), cur.md);
      saved.current = cur;
      setState(latest.current === cur ? 'saved' : 'pending');
    } catch {
      setState('error');
    }
  }, [task.id]);

  // Автосохранение.
  useEffect(() => {
    if (title === saved.current.title && md === saved.current.md) return undefined;
    setState('pending');
    const t = window.setTimeout(() => void save(), SAVE_DELAY);
    return () => window.clearTimeout(t);
  }, [title, md, save]);

  // Уход с задачи: досохранить. Пустую новую убирает экран списка — при
  // смене задачи, а не здесь: StrictMode вызывает эту очистку сразу после
  // монтирования, и новая задача удалялась бы на глазах.
  useEffect(() => () => {
    const cur = latest.current;
    if (cur.title !== saved.current.title || cur.md !== saved.current.md) void saveText(task.id, cur.title.trim(), cur.md).catch(() => {});
  }, [task.id]);

  // Чужая правка текста (коллега, старый экран): без своих несохранённых — берём.
  const remoteMd = taskMarkdown(task);
  useEffect(() => {
    const mine = latest.current.title !== saved.current.title || latest.current.md !== saved.current.md;
    if (mine) return;
    if (task.title === saved.current.title && remoteMd === saved.current.md) return;
    saved.current = { title: task.title || '', md: remoteMd };
    setTitle(task.title || '');
    setMd(remoteMd);
  }, [task.title, remoteMd]);

  // Агент пишет эту задачу — показываем его текст по ходу (только в просмотре и без своих несохранённых правок).
  const streamRaw = useTaskStream((st) => st.byId[task.id]);
  const stream = streamRaw && !editing && latest.current.md === saved.current.md && latest.current.title === saved.current.title ? streamRaw : undefined;

  const finishEditing = useCallback(() => { void save(); setMode('preview'); }, [save]);

  // «Создать»: черновик уходит на сервер одним запросом — исполнители получают задачу сразу целиком.
  const publish = useCallback(async () => {
    if (!draft || publishing || uploading) return;
    const cur = latest.current;
    if (!cur.title.trim() && !cur.md.trim()) { showToast('Напишите, что нужно сделать', 'info'); titleRef.current?.focus(); return; }
    setPublishing(true);
    try {
      await saveText(task.id, cur.title.trim(), cur.md);
      saved.current = cur;
      const created = await publishDraft(task.id);
      const rep = repeatIdOf(created);
      if (rep !== 'none') syncTaskRepeat(created, rep).catch(() => showToast('Календарь не обновился — нет связи с сервером.', 'error'));
      onCreated?.(created.id);
    } catch (cause) {
      // Сервер отказал по делу (нет прав на папку и т. п.) — говорим его словами; «нет связи» — только когда её нет.
      const detail = (cause as { detail?: string } | null)?.detail;
      showToast(detail ? `Задача не создалась: ${detail}. Черновик сохранён.` : 'Задача не создалась — нет связи с сервером. Черновик сохранён.', 'error');
      setPublishing(false);
    }
  }, [draft, publishing, uploading, task.id, onCreated]);

  // Ctrl+S — сохранить сейчас; Esc в правке — «Готово» (если не открыт лист или меню).
  useEffect(() => {
    if (preview) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && draft) { e.preventDefault(); void publish(); }
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyM') { e.preventDefault(); startComment(); }
      if (e.key === 'Escape' && mode !== 'preview' && !document.querySelector('.nx-scrim, .nx-menu, dialog.sm-dialog[open]')) { e.preventDefault(); finishEditing(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [save, mode, finishEditing, draft, publish, startComment, preview]);

  // В правке — фокус в заголовок, но без прыжка страницы наверх (preventScroll).
  useEffect(() => {
    if (mode === 'preview') return;
    titleRef.current?.focus({ preventScroll: true });
  }, [mode, task.id]);

  // Высота заголовка по содержимому — страница прокручивается целиком, как документ.
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [title, mode]);

  // Успех видно по самой задаче — всплывашки только об ошибках, иначе их сыпалось по штуке на клик.
  const patch = async (p: Partial<Task>) => {
    try { await updateTask(task.id, p); } catch { showToast('Не сохранилось — нет связи с сервером.', 'error'); }
  };

  /** Вернуть версию из истории: текст в редакторе и в базе — как в версии (сервер положил прежнее состояние в историю). */
  const restoreVersion = async (t: string, body: string) => {
    saved.current = { title: t, md: body };
    latest.current = { title: t, md: body };
    setTitle(t);
    setMd(body);
    await saveText(task.id, t.trim(), body);
    setState('saved');
  };

  const remove = async () => {
    if ((title.trim() || md.trim()) && !(await askConfirm(draft
      ? { title: 'Удалить черновик?', text: 'Задача ещё не создана — никто, кроме вас, её не видел.', confirm: 'Удалить', tone: 'danger' }
      : { title: 'Удалить задачу?', text: 'Она пропадёт у всех исполнителей. Вернуть не получится.', confirm: 'Удалить', tone: 'danger' }))) return;
    try { await deleteTask(task.id); onGone(); } catch { showToast('Не удалил — нет прав или нет связи с сервером.', 'error'); }
  };

  // Enter или ↓ в заголовке — в начало текста.
  const onTitleKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.key === 'Enter' && !e.nativeEvent.isComposing) || e.key === 'ArrowDown') {
      e.preventDefault();
      const el = e.currentTarget.closest('.ntd-page')?.querySelector<HTMLElement>('.nve-content');
      el?.focus();
    }
  };

  // ── Вложения: материалы «Офиса», файлы из «Файлов», файлы с компьютера, ссылки ──
  const attachments = attachmentsOf(task.metadata);
  const setAttachments = (next: Attachment[]) => patch({ metadata: { ...(useTasks.getState().tasks[task.id]?.metadata || task.metadata || {}), attachments: next } });
  const attach = (a: Attachment) => {
    const current = attachmentsOf(useTasks.getState().tasks[task.id]?.metadata);
    const same = current.some((x) => (x.type === 'office' && a.type === 'office' && x.itemId === a.itemId) || (x.type === 'cloud' && a.type === 'cloud' && x.fileId === a.fileId));
    if (!same) void setAttachments([...current, a]);
  };
  const detach = (id: string) => void setAttachments(attachmentsOf(useTasks.getState().tasks[task.id]?.metadata).filter((a) => a.id !== id));
  // Свой закрытый материал прикрепили к задаче с исполнителями — предложить открыть им, иначе вложение у них не откроется.
  const pickOffice = async (a: Attachment, hit?: { isOwner?: boolean; accessLevel?: string; title: string }) => {
    setAttachSheet(null);
    if (a.type === 'cloud') {
      taskEditor.current?.insertCloud(a);
      return;
    }
    attach(a);
    const others = assigneesOf(task).filter((id) => id !== myId());
    if (a.type !== 'office' || !hit?.isOwner || hit.accessLevel === 'all' || !others.length) return;
    const ok = await askConfirm({ title: `Открыть «${hit.title || 'материал'}» исполнителям?`, text: 'Сейчас он виден только вам — исполнители не смогут его открыть. Они получат право смотреть и править.', confirm: 'Открыть' });
    if (!ok) return;
    try {
      for (const userId of others) {
        const res = await fetch(`/api/workspace/items/${encodeURIComponent(a.itemId)}/shares`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId, role: 'edit' }) });
        if (!res.ok) throw new Error(String(res.status));
      }
      showToast('Исполнители получили доступ', 'success');
    } catch { showToast('Доступ не выдался — откройте материал и поделитесь им вручную.', 'error'); }
  };
  const attachTools = [
    { key: 'office', title: 'Прикрепить документ из «Офиса»', icon: <FileText size={16} />, onClick: () => setAttachSheet('office') },
    { key: 'cloud', title: 'Прикрепить файл из «Файлов»', icon: <Cloud size={16} />, onClick: () => setAttachSheet('cloud') },
    { key: 'upload', title: 'Прикрепить файл с компьютера', icon: <Paperclip size={16} />, onClick: () => filePick.current?.click() },
    { key: 'link', title: 'Прикрепить ссылку', icon: <Link2 size={16} />, onClick: () => setAttachSheet('link') },
  ];

  const route = routeOf(task);
  const routeIndex = route ? route.steps.findIndex((step) => step.id === route.stepId) : -1;
  const routeNow = route && !route.completed ? routeStep(route) : null;
  const listForRoutes = lists.find((l) => l.id === task.listId);
  const canManageRoutes = Boolean(listForRoutes && (canManageFolder(listForRoutes) || listForRoutes.sharedLevel === 'edit'));
  const focusRoute = () => {
    setDetailsAnchor(null);
    const el = document.querySelector<HTMLElement>('.ntd .ntr-panel');
    if (!el) {
      showToast(task.listId ? 'Не удалось открыть панель триггера' : 'Сначала выберите папку задачи — триггеры живут в папках', 'info');
      return;
    }
    el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el.classList.remove('ntr-panel--flash');
    window.requestAnimationFrame(() => {
      el.classList.add('ntr-panel--flash');
      window.setTimeout(() => el.classList.remove('ntr-panel--flash'), 1000);
    });
  };
  // Триггер запущен — показываем его панель; нет — компактное меню запуска/настройки.
  const openTrigger = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (route) { focusRoute(); return; }
    setDetailsAnchor(null);
    setTriggerMenu({ element: e.currentTarget, align: 'start' });
  };
  const openTriggerFromDetails = () => {
    if (route) { focusRoute(); return; }
    const pop = detailsRef.current?.getBoundingClientRect();
    setDetailsAnchor(null);
    setTriggerMenu(pop
      ? { x: Math.round(pop.right), y: Math.round(pop.top) }
      : { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) });
  };

  const repeat = repeatIdOf(task);
  const repeatTime = repeatTimeOf(task);
  // Повтор: пометка в задаче (правило и своё время) + серия сроков в календаре на месяц вперёд.
  const setRepeat = async (id: string, time: string = repeatTime) => {
    const metadata = { ...(useTasks.getState().tasks[task.id]?.metadata || task.metadata || {}), repeat: id === 'none' ? null : id, repeatTime: id === 'none' || !time ? null : time };
    try {
      await patch({ metadata });
      if (!draft) await syncTaskRepeat({ ...task, metadata }, id);
    } catch {
      showToast('Повтор не сохранился — нет связи с сервером.', 'error');
    }
  };

  const status = statusOf(task);
  const statusInfo = STATUSES.find((s) => s.id === status) || STATUSES[1];
  const done = isDone(task);
  // Задача «себе» — без исполнителя: заказчик и так виден, исполнитель подразумевается тот же (api.shownAssignees).
  const assignees = shownAssignees(task);
  // Этап цепочки — у него ответственный: своя роль цепочки (не исполнитель), по умолчанию заказчик.
  // Цепочка из одного этапа (остаток после разборки) — не цепочка: у такой задачи обычный «Исполнитель».
  const chainRef = chainOf(task);
  const chain = chainRef && Object.values(tasksById).some((t) => t.id !== task.id && chainOf(t)?.id === chainRef.id) ? chainRef : null;
  const owner = chain ? chainOwnerOf(task) : '';
  const ownerIsDefault = Boolean(chain) && !chain?.owner;
  const due = dueLabel(task.dueDate);
  const list = lists.find((l) => l.id === task.listId);
  // Точка на «Детали»: там что-то не по умолчанию (повтор или вложения) — иначе сворачиваем молча.
  const extraActive = repeat !== 'none' || attachments.length > 0 || Boolean(route && !route.completed);
  const priority = PRIORITIES.find((p) => p.id === (task.priority || 'medium'))!;
  const customer = task.assignedById ? users[String(task.assignedById)] : undefined;
  const open = (kind: 'status' | 'priority' | 'list' | 'more' | 'date' | 'repeat' | 'attach') => (e: React.MouseEvent<HTMLButtonElement>) => setMenu({ kind, anchor: { element: e.currentTarget, align: kind === 'more' ? 'end' : 'start' } });
  // Второе окно — сбоку от первого, впритык (2px): справа, если влезает, иначе слева.
  // Точный зазор считает Menu по своему реальному размеру (flushRect).
  const openDetail = (kind: 'list' | 'repeat' | 'priority' | 'attach') => (e: React.MouseEvent<HTMLButtonElement>) => {
    const pop = detailsRef.current?.getBoundingClientRect();
    if (!pop) { setMenu({ kind, anchor: { element: e.currentTarget }, fromDetails: true }); return; }
    setMenu({ kind, anchor: { x: Math.round(pop.right), y: Math.round(pop.top) }, fromDetails: true, flushRect: pop });
  };
  // Свойства второго уровня: показываем их в строке, если все влезают, иначе — в «Деталях».
  const extraChips = (
    <>
      <button type="button" className="ntd-chip" data-priority={task.priority || 'medium'} onClick={open('priority')} aria-haspopup="menu">
        <Flag size={14} aria-hidden="true" />{priority.label}
      </button>
      <button type="button" className="ntd-chip" data-on={repeat !== 'none' ? 'true' : undefined} onClick={open('repeat')} aria-haspopup="menu" title="Повторять задачу — сроки на месяц вперёд в календаре">
        <Repeat size={14} aria-hidden="true" />{repeat !== 'none' ? repeatLabel(repeat, repeatTime) : 'Повтор'}
      </button>
      <button type="button" className="ntd-chip" onClick={open('list')} aria-haspopup="menu" style={list?.color ? ({ '--tone': list.color } as CSSProperties) : undefined}>
        <FolderClosed size={14} aria-hidden="true" />{list?.name || 'Без папки'}
      </button>
      {!draft && (
        <button type="button" className="ntd-chip" data-on={route && !route.completed ? 'true' : undefined} onClick={openTrigger} aria-haspopup="menu" title="Триггер задачи">
          <Workflow size={14} aria-hidden="true" />
          {route ? (route.completed ? 'Триггер завершён' : `Этап ${routeIndex + 1} из ${route.steps.length}`) : 'Триггер'}
        </button>
      )}
      {agentOn && !draft && (
        <button type="button" className="ntd-chip" onClick={openAgent} title="Поручить задачу агенту: проснётся по сроку, выполнит и отчитается здесь">
          <Bot size={14} aria-hidden="true" />Агент
        </button>
      )}
    </>
  );
  // Меряем реальную ширину чипов и запас строки, с гистерезисом, чтобы не мигало на границе.
  useLayoutEffect(() => {
    const row = propsRef.current;
    const probe = extrasProbeRef.current;
    if (!row || !probe) return undefined;
    const measure = () => {
      const cs = getComputedStyle(row);
      const avail = row.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const primary = [...row.querySelectorAll<HTMLElement>('[data-primary]')];
      const used = primary.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) + primary.length * 6;
      const needed = used + probe.scrollWidth;
      setInlineExtras((was) => (needed <= avail - (was ? 4 : 12)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    ro.observe(probe);
    return () => ro.disconnect();
  }, [customer, assignees, due?.text, done, priority.label, repeat, repeatTime, list?.id, agentOn, draft, route?.stepId, route?.completed, route?.name]);
  useEffect(() => { if (inlineExtras) setDetailsAnchor(null); }, [inlineExtras]);

  return (
    <div className="ntd-shell" data-comments={cmOpen && !draft ? 'true' : undefined}>
    <section className="ntd" aria-label={title || 'Задача'} inert={!!preview}>
      <header className="ntd-bar">
        <button type="button" className="nx-icon-btn ntd-back" onClick={onBack} aria-label="К списку задач"><ArrowLeft size={20} aria-hidden="true" /></button>
        {/* Два режима: просмотр · правка (визуально, без разметки). Esc в правке — назад к просмотру. */}
        <EditorModeSwitch
          mode={mode === 'visual' ? 'edit' : 'preview'}
          onChange={(next) => switchMode(next === 'edit' ? 'visual' : 'preview')}
          disabled={viewOnly}
          disabledTitle="Папка открыта вам только на просмотр"
        />
        {editing && <span className="ntd-fmt-slot" ref={setFmtSlot} />}
        {draft ? (
          <span className="ntd-draft-bar">
            <span className="ntd-draft-note" title="Исполнители увидят задачу и получат уведомление только после «Создать»">Черновик — видите только вы</span>
            <button type="button" className="nx-primary ntd-create" onClick={() => void publish()} disabled={publishing || uploading > 0} title="Создать задачу (Ctrl+Enter)">
              {publishing || uploading ? <Spinner size={14} /> : <Check size={15} aria-hidden="true" />} {uploading ? 'Загрузка…' : 'Создать'}
            </button>
          </span>
        ) : (
        <span className="ntd-save" data-state={state} aria-live="polite">
          {uploading ? <span><Spinner size={13} /> Загружаю файлы</span>
            : state === 'error' ? <span data-tone="danger"><AlertCircle size={13} aria-hidden="true" /> Не сохранилось — Ctrl+S</span>
            : state === 'saving' || state === 'pending' ? <span><Spinner size={13} /> Сохраняю</span>
              : <span><Check size={13} aria-hidden="true" /> Сохранено</span>}
        </span>
        )}
        {!draft && (
          <button type="button" className="nx-icon-btn ntd-cm-btn" aria-pressed={cmOpen} onClick={() => setCmOpen(!cmOpen)}
            title={cmOpen ? 'Скрыть комментарии' : 'Комментарии (выделите текст и Ctrl+Alt+M)'} aria-label="Комментарии">
            <CommentIcon size={18} />
            {comments.open.length > 0 && <span className="ntd-cm-count">{comments.open.length}</span>}
          </button>
        )}
        <button type="button" className="nx-icon-btn" onClick={open('more')} aria-label="Ещё действия" aria-haspopup="menu"><MoreHorizontal size={18} /></button>
      </header>

      <div className="ntd-props" ref={propsRef} role="group" aria-label="Свойства задачи">
        <button type="button" className="ntd-chip" data-primary="" data-done={done ? 'true' : undefined} onClick={() => void patch({ isCompleted: !done, completed: !done })}>
          <span className="ntd-done-box" aria-hidden="true">{done && <Check size={12} strokeWidth={3} />}</span>
          {done ? 'Выполнена' : 'Выполнить'}
        </button>
        <button type="button" className="ntd-chip" data-primary="" style={{ '--tone': statusInfo.tone } as CSSProperties} onClick={open('status')} aria-haspopup="menu">
          <i className="ntd-dot" aria-hidden="true" />{statusInfo.label}<ChevronDown size={13} aria-hidden="true" />
        </button>
        <button type="button" className="ntd-chip" data-primary="" onClick={() => setPeople('customer')} aria-label="Заказчик">
          {customer ? <Avatar name={displayName(customer)} seed={String(customer.id)} src={customer.avatar} person size={20} /> : <UserPlus size={14} aria-hidden="true" />}
          <span className="ntd-chip-label">Заказчик</span>
          {customer ? (String(customer.id) === myId() ? 'Я' : displayName(customer)) : 'не указан'}
        </button>
        {/* У этапа цепочки на месте исполнителя — ответственный за этап (своя роль цепочки, исполнитель в данных не трогается). */}
        {!chain && <button type="button" className="ntd-chip" data-primary="" onClick={() => setPeople('assignees')} aria-label="Исполнители" {...assigneeHover.bind}>
          <span className="ntd-chip-label">Исполнитель</span>
          {assignees.length ? (
            <span className="ntd-faces">
              {assignees.slice(0, 3).map((id) => { const u = users[id]; return <Avatar key={id} name={displayName(u) || '?'} seed={id} src={u?.avatar} person size={20} />; })}
            </span>
          ) : <UserPlus size={14} aria-hidden="true" />}
          {assignees.length === 1 ? (assignees[0] === myId() ? 'Я' : displayName(users[assignees[0]]) || 'Исполнитель') : assignees.length ? `${assignees.length} исполнителя` : 'Исполнитель'}
        </button>}
        {chain && (
          // Ответственный за этап цепочки — своя роль цепочки: кто ведёт этот этап и получит «Ваша очередь».
          <button type="button" className="ntd-chip" data-primary="" onClick={() => setPeople('owner')} aria-label="Ответственный за этап" title="Кто ведёт этот этап цепочки. По умолчанию — заказчик задачи">
            <span className="ntd-chip-label">Ответственный</span>
            {owner ? <span className={`ntd-faces${ownerIsDefault ? ' ntd-implicit' : ''}`}><Avatar name={displayName(users[owner]) || '?'} seed={owner} src={users[owner]?.avatar} person size={20} /></span> : <UserPlus size={14} aria-hidden="true" />}
            {owner ? `${owner === myId() ? 'Я' : displayName(users[owner]) || 'Сотрудник'}${ownerIsDefault ? ' (заказчик)' : ''}` : 'не указан'}
          </button>
        )}
        <button type="button" className="ntd-chip" data-primary="" data-tone={due?.late && !done ? 'danger' : undefined} onClick={open('date')} aria-haspopup="menu">
          <CalendarDays size={14} aria-hidden="true" />
          {due ? due.text : 'Срок'}
        </button>
        {inlineExtras && extraChips}
        {!inlineExtras && (
          <button ref={detailsBtnRef} type="button" className="ntd-chip ntd-details" aria-expanded={Boolean(detailsAnchor)} aria-haspopup="dialog"
            onClick={(e) => setDetailsAnchor(detailsAnchor ? null : e.currentTarget)} title={detailsAnchor ? 'Скрыть детали задачи' : 'Приоритет, повтор, папка, агент'}>
            <SlidersHorizontal size={14} aria-hidden="true" />
            Детали
            {extraActive && !detailsAnchor && <i className="ntd-details-dot" aria-hidden="true" />}
            <ChevronDown size={13} aria-hidden="true" className="ntd-details-chevron" />
          </button>
        )}
      </div>
      <div className="ntd-props-probe" ref={extrasProbeRef} aria-hidden="true" inert>{extraChips}</div>


      <AttachmentList items={attachments} onPreview={setPreview} onRemove={viewOnly ? undefined : detach} />
      {!draft && <TaskRoutePanel task={task} draft={draft} viewOnly={viewOnly} />}
      {!draft && <TaskTriggerMenu task={task} viewOnly={viewOnly} anchor={triggerMenu} onClose={() => setTriggerMenu(null)} />}
      {agentOn && !draft && <AgentReports task={task} version={agentVersion} onOpen={openAgent} />}
      <input ref={filePick} type="file" multiple hidden onChange={(e) => { taskEditor.current?.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />

      <div className="ntd-scroll nx-scroll-y" ref={pageRef} onClick={onPageClick}
        onContextMenu={(e) => {
          // Своё меню — только над текстом; Shift+ПКМ — системное (подсказки орфографии).
          if (e.shiftKey || !(e.target as HTMLElement).closest('.ntd-read, .nve-content')) return;
          e.preventDefault();
          setTextMenu({ x: e.clientX, y: e.clientY });
        }}>
        <div className="ntd-page ntd-read nve-sheet" onDoubleClick={() => { if (!editing && !viewOnly) switchMode('visual'); }}>
          {editing ? (
            <textarea
              ref={titleRef}
              className="ntd-title"
              rows={1}
              value={title}
              onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
              onKeyDown={onTitleKey}
              onBlur={() => void save()}
              placeholder="Что нужно сделать"
              aria-label="Заголовок задачи"
            />
          ) : (
            <h1 className="ntd-title-view" data-done={done ? 'true' : undefined}>{(stream && stream.title) || title || 'Без названия'}</h1>
          )}
          {stream && !editing && <div className="ntd-stream" role="status"><i aria-hidden="true" />{stream.agent} пишет…</div>}
          {!editing && !stream && !md.trim() && !uploading ? (
            <p className="ntd-empty">Описания нет. Двойной клик или «Правка» — добавить подробности и чек-лист.</p>
          ) : (
            <Suspense fallback={<div className="nx-state" style={{ minHeight: keepHeight.current ? Math.min(keepHeight.current, 4000) : undefined }}><Spinner size={20} label="Загружаю редактор" /></div>}>
              <AfterMount onMount={restorePosition} />
              <TaskEditor
                ref={taskEditor}
                value={stream?.md ?? md}
                onChange={setMd}
                onPreview={setPreview}
                onUploading={(delta) => setUploading((n) => n + delta)}
                readOnly={!editing || viewOnly}
                allowTaskToggle={!viewOnly}
                showBar={editing}
                compactBarMount={fmtSlot}
                onBlur={() => void save()}
                placeholder={editing ? 'Подробности, чек-лист, ссылки. Перетащите файл сюда или вставьте из буфера.' : ''}
                extraTools={editing ? attachTools : undefined}
              />
            </Suspense>
          )}
        </div>
      </div>

      {menu?.kind === 'status' && (
        <Menu anchor={menu.anchor} label="Статус" onClose={() => setMenu(null)}>
          {STATUSES.map((s) => (
            <MenuItem key={s.id} icon={s.id === status ? <Check size={16} /> : <i className="ntd-dot" style={{ '--tone': s.tone } as CSSProperties} />} onSelect={() => { setMenu(null); void patch({ status: s.id as Status }); }}>{s.label}</MenuItem>
          ))}
        </Menu>
      )}
      {menu?.kind === 'priority' && (
        <Menu anchor={menu.anchor} label="Важность" onClose={() => setMenu(null)} width={menu.fromDetails ? 280 : undefined} flushRect={menu.flushRect} flushGap={2}>
          {PRIORITIES.map((p) => (
            <MenuItem key={p.id} icon={p.id === (task.priority || 'medium') ? <Check size={16} /> : <span className="ntd-menu-gap" />} onSelect={() => { setMenu(null); void patch({ priority: p.id as Priority }); }}>{p.label}</MenuItem>
          ))}
        </Menu>
      )}
      {menu?.kind === 'repeat' && (
        <Menu anchor={menu.anchor} label="Повтор" onClose={() => setMenu(null)} width={menu.fromDetails ? 280 : undefined} flushRect={menu.flushRect} flushGap={2}>
          {TASK_REPEATS.map((r) => (
            <MenuItem key={r.id} icon={r.id === repeat ? <Check size={16} /> : <span className="ntd-menu-gap" />} onSelect={() => { setMenu(null); void setRepeat(r.id); }}>{r.label}</MenuItem>
          ))}
          <div className="nx-menu-sep" />
          {/* По дням недели: щелчок по дню включает/выключает его, меню не закрывается. */}
          <div className="nx-menu-label">По дням недели</div>
          <div className="ntd-weekdays" role="group" aria-label="Дни недели">
            {WEEKDAYS.map((d) => {
              const on = daysOf(repeat).includes(d.code);
              return (
                <button key={d.code} type="button" className="ntd-weekday" aria-pressed={on} title={`По ${d.plural}`}
                  onClick={() => { const cur = daysOf(repeat); void setRepeat(daysId(on ? cur.filter((c) => c !== d.code) : [...cur, d.code])); }}>{d.short}</button>
              );
            })}
          </div>
          <label className="ntd-repeat-time">
            <span>Время</span>
            <input type="time" value={repeatTime} disabled={repeat === 'none'} onChange={(e) => { if (repeat !== 'none') void setRepeat(repeat, e.target.value); }} />
            {repeatTime && <button type="button" className="nx-ghost" onClick={() => void setRepeat(repeat, '')}>Убрать</button>}
          </label>
        </Menu>
      )}
      {menu?.kind === 'date' && (
        <DatePicker withTime anchor={menu.anchor} value={task.dueDate ? String(task.dueDate) : null} onPick={(iso) => {
          void patch({ dueDate: iso }).then(() => {
            // Повторяющаяся задача: серия в календаре идёт от нового срока.
            if (repeat !== 'none' && !draft) syncTaskRepeat({ ...task, dueDate: iso }, repeat).catch(() => showToast('Календарь не обновился — нет связи с сервером.', 'error'));
          });
        }} onClose={() => setMenu(null)} />
      )}
      {menu?.kind === 'list' && (
        <Menu anchor={menu.anchor} label="Папка" onClose={() => setMenu(null)} width={menu.fromDetails ? 280 : undefined} flushRect={menu.flushRect} flushGap={2}>
          <MenuItem icon={!task.listId ? <Check size={16} /> : <span className="ntd-menu-gap" />} onSelect={() => { setMenu(null); void patch({ listId: null }); }}>Без папки</MenuItem>
          {lists.filter((l) => canAddToFolder(l) || l.id === task.listId).map((l) => (
            <MenuItem key={l.id} icon={l.id === task.listId ? <Check size={16} /> : <i className="ntd-dot" style={{ '--tone': l.color || 'var(--note-gray)' } as CSSProperties} />} onSelect={() => { setMenu(null); void patch({ listId: l.id }); }}>{l.name}</MenuItem>
          ))}
          <div className="nx-menu-sep" />
          <MenuItem icon={<FolderPlus size={16} />} onSelect={() => { setMenu(null); setNewFolder(true); }}>Новая папка…</MenuItem>
        </Menu>
      )}
      {menu?.kind === 'attach' && (
        <Menu anchor={menu.anchor} label="Прикрепить" onClose={() => setMenu(null)}>
          {attachTools.map((t) => (
            <MenuItem key={t.key} icon={t.icon} onSelect={() => { setMenu(null); t.onClick(); }}>{t.title.replace('Прикрепить ', '').replace(/^./, (c) => c.toUpperCase())}</MenuItem>
          ))}
        </Menu>
      )}
      {(attachSheet === 'office' || attachSheet === 'cloud') && (
        <AttachPicker source={attachSheet} onClose={() => setAttachSheet(null)} onPick={(a, hit) => void pickOffice(a, hit)} />
      )}
      {attachSheet === 'link' && <LinkSheet onClose={() => setAttachSheet(null)} onAdd={(a) => { setAttachSheet(null); attach(a); }} />}
      {menu?.kind === 'more' && (
        <Menu anchor={menu.anchor} label="Задача" onClose={() => setMenu(null)}>
          {!draft && <MenuItem icon={<History size={16} />} onSelect={() => { setMenu(null); void save(); setVersions(true); }}>История версий…</MenuItem>}
          {!draft && listForRoutes && canManageRoutes && (
            <MenuItem icon={<Workflow size={16} />} onSelect={() => { setMenu(null); setRoutesSetup(true); }}>Триггеры папки «{listForRoutes.name}»…</MenuItem>
          )}
          {!draft && <div className="nx-menu-sep" />}
          <MenuItem icon={<Trash2 size={16} />} tone="danger" onSelect={() => { setMenu(null); void remove(); }}>{draft ? 'Удалить черновик' : 'Удалить задачу'}</MenuItem>
        </Menu>
      )}
      {routesSetup && listForRoutes && <RouteTemplatesSheet list={listForRoutes} onClose={() => setRoutesSetup(false)} />}
      {detailsAnchor && createPortal(
        <div ref={detailsRef} className="ntd-details-pop" role="dialog" aria-label="Детали задачи"
          style={{ left: detailsPos?.left ?? 0, top: detailsPos?.top ?? 0, visibility: detailsPos ? 'visible' : 'hidden' }}>
          <button type="button" className="ntd-details-row" aria-haspopup="menu" onClick={openDetail('priority')}>
            <Flag size={14} aria-hidden="true" />
            <span className="ntd-details-row-label">Приоритет</span>
            <span className="ntd-details-row-value">{priority.label}</span>
            <ChevronRight size={13} aria-hidden="true" />
          </button>
          <button type="button" className="ntd-details-row" aria-haspopup="menu" onClick={openDetail('repeat')}>
            <Repeat size={14} aria-hidden="true" />
            <span className="ntd-details-row-label">Повтор</span>
            <span className="ntd-details-row-value">{repeat !== 'none' ? repeatLabel(repeat, repeatTime) : 'Нет'}</span>
            <ChevronRight size={13} aria-hidden="true" />
          </button>
          <button type="button" className="ntd-details-row" aria-haspopup="menu" onClick={openDetail('list')}>
            <FolderClosed size={14} aria-hidden="true" />
            <span className="ntd-details-row-label">Папка</span>
            <span className="ntd-details-row-value">{list?.name || 'Без папки'}</span>
            <ChevronRight size={13} aria-hidden="true" />
          </button>
          {!draft && (
            <button type="button" className="ntd-details-row" aria-haspopup="menu" onClick={openTriggerFromDetails}>
              <Workflow size={14} aria-hidden="true" />
              <span className="ntd-details-row-label">Триггер</span>
              <span className="ntd-details-row-value">
                {route
                  ? (route.completed ? 'Завершён' : routeNow ? `Этап ${routeIndex + 1} из ${route.steps.length} · ${routeNow.title}` : route.name)
                  : 'Нет — запустить или настроить'}
              </span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
          {agentOn && !draft && (
            <button type="button" className="ntd-details-row" onClick={() => { setDetailsAnchor(null); openAgent(); }}>
              <Bot size={14} aria-hidden="true" />
              <span className="ntd-details-row-label">Агент</span>
              <span className="ntd-details-row-value">Настроить</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
        </div>,
        overlayRoot() ?? document.body,
      )}
      {assigneeHover.at && assignees.length > 0 && <PeopleHoverCard ids={assignees} at={assigneeHover.at} />}
      {newFolder && <FolderSheet onClose={() => setNewFolder(false)} onSaved={(l) => { setNewFolder(false); void patch({ listId: l.id }); }} />}
      {agentSheet && <AgentSheet task={task} state={agentSheet} onClose={() => setAgentSheet(null)} onChanged={() => setAgentVersion((v) => v + 1)} />}
      {versions && <TaskVersionsSheet taskId={task.id} canRestore={!viewOnly} onClose={() => setVersions(false)} onRestore={restoreVersion} />}
      {people === 'assignees' && <PeopleSheet title="Исполнители" selected={assignees} onClose={() => setPeople(null)} onSave={(ids) => { setPeople(null); void patch({ assignedToIds: ids, assignedToId: ids[0] || null }); }} />}
      {people === 'owner' && chain && (
        <PeopleSheet
          title="Ответственный за этап"
          single
          selected={owner ? [owner] : []}
          onClose={() => setPeople(null)}
          onSave={(ids) => {
            setPeople(null);
            const next = ids[0] && ids[0] !== customerOf(task) ? ids[0] : undefined; // заказчик — значение по умолчанию
            void setChain(task.id, { ...chain, owner: next }).catch(() => showToast('Не сохранилось — нет связи с сервером.', 'error'));
          }}
        />
      )}
      {people === 'customer' && (
        <PeopleSheet
          title="Заказчик"
          single
          selected={task.assignedById ? [String(task.assignedById)] : []}
          onClose={() => setPeople(null)}
          onSave={(ids) => { setPeople(null); const u = users[ids[0]]; void patch({ assignedById: ids[0] || null, assignedBy: u ? displayName(u) : null }); }}
        />
      )}
    </section>
      {preview && <TaskFilePreview file={preview} onClose={() => setPreview(null)} />}
      {(cmOpen || keepComments) && !draft && (
        <>
          <div className="ntd-cm-scrim" data-closing={!cmOpen || undefined} aria-hidden="true" onClick={() => setCmOpen(false)} />
          <CommentsPanel comments={comments} kind="task" canModerate={String(task.authorId || '') === myId()} getAnchor={getCommentAnchor}
            onJump={jumpToQuote} focusTick={cmFocus} focusCell={cmThread} onClose={() => setCmOpen(false)} closing={!cmOpen} />
        </>
      )}
      {textMenu && <TaskTextMenu at={textMenu} editable={editing && !viewOnly} root={pageRef.current} onComment={draft ? undefined : startComment} onClose={() => setTextMenu(null)} />}
    </div>
  );
}

/** Выбор людей: исполнители — несколько, заказчик — один (выбор сразу сохраняется). */
function PeopleSheet({ title, single, selected, onClose, onSave }: { title: string; single?: boolean; selected: string[]; onClose: () => void; onSave: (ids: string[]) => void }) {
  const users = useChatStore((s) => s.users);
  const [pick, setPick] = useState<string[]>(selected);
  const [query, setQuery] = useState('');
  const me = myId();
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(users)
      .filter((u) => !q || displayName(u).toLowerCase().includes(q))
      // Уже выбранные — наверху (по выбору на момент открытия: список не прыгает, пока человек щёлкает), потом я, потом по имени.
      .sort((a, b) => Number(selected.includes(String(b.id))) - Number(selected.includes(String(a.id)))
        || Number(String(b.id) === me) - Number(String(a.id) === me) || displayName(a).localeCompare(displayName(b), 'ru'));
  }, [users, query, me, selected]);
  const toggle = (id: string) => {
    if (single) { onSave([id]); return; }
    setPick((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  };
  return (
    <Sheet
      title={title}
      onClose={onClose}
      footer={single ? undefined : (
        <>
          <button type="button" className="nx-ghost" onClick={onClose}>Отмена</button>
          <button type="button" className="nx-primary" onClick={() => onSave(pick)}>Готово{pick.length ? ` · ${pick.length}` : ''}</button>
        </>
      )}
    >
      <label className="nx-field" data-variant="filter">
        <SearchIcon size={14} aria-hidden="true" />
        <span className="nx-sr">Найти сотрудника</span>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Найти сотрудника" autoComplete="off" autoFocus />
      </label>
      <div className="ntd-people">
        {list.map((u) => {
          const id = String(u.id);
          return (
            <button key={id} type="button" className="nx-pick" aria-pressed={pick.includes(id)} onClick={() => toggle(id)}>
              <Avatar name={displayName(u)} seed={id} src={u.avatar} person size={32} />
              <span className="nx-pick-text"><span>{id === me ? `${displayName(u)} (я)` : displayName(u)}</span></span>
              {pick.includes(id) && <Check size={16} className="ntd-picked" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </Sheet>
  );
}

/** Подсказка по наведению: через секунду под кнопкой — карточка; уходит, когда курсор ушёл. */
function useHoverCard(delay = 1000) {
  const [at, setAt] = useState<DOMRect | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const bind = {
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      const el = e.currentTarget;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setAt(el.getBoundingClientRect()), delay);
    },
    onMouseLeave: () => { window.clearTimeout(timer.current); setAt(null); },
    onMouseDown: () => { window.clearTimeout(timer.current); setAt(null); },
  };
  return { at, bind };
}

/** Все исполнители задачи: аватар и имя (на кнопке помещаются только три лица). */
function PeopleHoverCard({ ids, at }: { ids: string[]; at: DOMRect }) {
  const users = useChatStore((s) => s.users);
  const me = myId();
  return createPortal(
    <div className="ntd-hovercard" role="tooltip" style={{ left: Math.max(8, Math.min(at.left, window.innerWidth - 268)), top: at.bottom + 6 }}>
      <div className="ntd-hovercard-head">Исполнители · {ids.length}</div>
      {ids.map((id) => {
        const u = users[id];
        const name = displayName(u) || 'Сотрудник';
        return (
          <div key={id} className="ntd-hovercard-row">
            <Avatar name={name} seed={id} src={u?.avatar} person size={24} />
            <span>{id === me ? `${name} (я)` : name}</span>
          </div>
        );
      })}
    </div>,
    document.querySelector('.nx') || document.body,
  );
}
