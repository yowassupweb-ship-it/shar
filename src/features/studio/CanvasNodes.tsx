import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  ArrowUpRight, Bookmark, Brain, ChevronDown, ChevronLeft, ChevronRight, FolderKanban, FolderOpen, Image as ImageIcon, ListChecks, ListTree, MoreHorizontal, PencilRuler, Plus, Ratio, RotateCcw, Star, StickyNote, Type, Wand2, X, ThumbsUp,
} from 'lucide-react';
import { Chain, EffortIcon, effortOptions, effortTitle, MarkdownText, modelLabel } from '@/features/core';
import { plural } from '@/shared/ui/format';
import { FileGlyph, kindOf } from '@/features/files';
import { workspaceApi, parseTabs, type RecentNote } from '@/features/workspace';
import { links, paths } from '@/shared/navigation/routes';
import { CoreContour } from '@/shared/ui/CoreIcon';
import { lazyComponent } from '@/shared/ui/lazy';
import { SearchField } from '@/shared/ui/SearchField';
import { Select } from '@/shared/ui/Select';
import { showToast } from '@/shared/ui/Toast';
import { GenDots } from './GenDots';
import { InlineMarks } from './InlineMarks';
import type { ModelBoardNode, PromptBoardNode, ImageBoardNode, NoteBoardNode, FileBoardNode, TaskBoardNode, FolderBoardNode, BoardNode, BoardEdge } from './board';
import type { StudioImage, StudioMark, StudioRunBlock } from './api';

const ASPECT_LABEL: Record<string, string> = { '': 'Авто', '1:1': '1:1', '4:5': '4:5', '3:4': '3:4', '4:3': '4:3', '16:9': '16:9', '9:16': '9:16' };
const ASPECTS = Object.keys(ASPECT_LABEL);
const ImageViewer = lazyComponent(() => import('@/shared/ui/ImageViewer'));
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS: Record<StudioRunBlock['status'], string> = { working: 'Рисую', done: 'Готово', failed: 'Ошибка' };

export interface NodeActions {
  select: (id: string) => void;
  dragStart: (event: React.PointerEvent, node: BoardNode) => void;
  connectStart: (event: React.PointerEvent, node: BoardNode) => void;
  menu: (event: React.MouseEvent, node: BoardNode) => void;
  updatePrompt: (id: string, text: string) => void;
  updatePromptValue: (id: string, name: string, value: string) => void;
  setNote: (id: string, note: RecentNote) => void;
  updateModel: (id: string, patch: Partial<ModelBoardNode>) => void;
  run: (node: ModelBoardNode, comment?: string) => void;
  stop: (node: ModelBoardNode) => void;
  refine: (node: ModelBoardNode) => void;
  addPrompt: (node: ModelBoardNode) => void;
  addImage: (node: ModelBoardNode) => void;
  pickRefs: (node: ModelBoardNode) => void;
  selectRun: (nodeId: string, runId: string) => void;
  cancelEdit: (node: ModelBoardNode) => void;
  removeEdge: (edgeId: string) => void;
  rate: (image: StudioImage, value: 1 | -1) => void;
  favorite: (image: StudioImage) => void;
  openImage: (id: string) => void;
  saveMarks: (image: StudioImage, marks: StudioMark[]) => Promise<void>;
  chat: (threadId: string) => void;
  replaceImage: (node: ImageBoardNode) => void;
  pickImage: (node: ImageBoardNode) => void;
}

interface CommonNodeProps {
  selected: boolean;
  actions: NodeActions;
}

function Status({ run }: { run?: StudioRunBlock }) {
  if (!run) return null;
  return <span className="nst-node-status" data-status={run.status}>{STATUS[run.status]}</span>;
}

function NodeFrame({ node, title, icon, titleNode, selected, actions, headerExtra, children, footer, outPort, inPorts }: {
  node: BoardNode;
  title: string;
  icon: ReactNode;
  titleNode?: ReactNode;
  selected: boolean;
  actions: NodeActions;
  headerExtra?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  outPort?: { y: number; color: 'prompt' | 'image' | 'chain'; label: string };
  inPorts?: Array<{ y: number; port: 'prompt' | 'image'; color: 'prompt' | 'image'; label: string; connected: boolean }>;
}) {
  return (
    <div className={`nst-node nst-node-${node.kind}`} data-selected={selected || undefined} style={{ left: node.x, top: node.y }}
      role="group" aria-label={title} onPointerDown={() => actions.select(node.id)}>
      <header className="nst-node-head" onPointerDown={(e) => actions.dragStart(e, node)}>
        <span className="nst-node-icon" data-kind={node.kind}>{icon}</span>
        <span className="nst-node-title">{titleNode ?? title}</span>
        {headerExtra}
        <button type="button" className="nst-node-menu" aria-label={`Действия: ${title}`}
          onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); actions.menu(e, node); }}>
          <MoreHorizontal size={15} />
        </button>
      </header>
      {children}
      {footer && <footer className="nst-node-foot">{footer}</footer>}
      {outPort && (
        <button type="button" className={`nst-port nst-port-out nst-port-${outPort.color}`} style={{ top: outPort.y - 7 }}
          aria-label={`Выход: ${outPort.label}`} title={outPort.label} onPointerDown={(e) => actions.connectStart(e, node)}>
          <span className="nst-port-dot" /><span className="nst-port-label">{outPort.label}</span>
        </button>
      )}
      {inPorts?.map((port) => (
        <span key={port.port} className={`nst-port nst-port-in nst-port-${port.color}`} style={{ top: port.y - 7 }}
          data-input-node={node.id} data-input-port={port.port} data-connected={port.connected || undefined}>
          <span className="nst-port-dot" /><span className="nst-port-label">{port.label}</span>
        </span>
      ))}
    </div>
  );
}

// ── Промпт ──────────────────────────────────────────────────────────────────

export function PromptNodeView({ node, selected, actions, focus }: CommonNodeProps & { node: PromptBoardNode; focus: boolean }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focus) area.current?.focus(); }, [focus]);
  const vars = useMemo(() => {
    const found = new Set<string>();
    for (const match of node.text.matchAll(/\{\{\s*([^{}]{1,60})\s*\}\}/g)) found.add(match[1].trim());
    return Array.from(found).slice(0, 12);
  }, [node.text]);
  const addVariable = () => {
    const el = area.current;
    const token = '{{переменная}}';
    if (!el) { actions.updatePrompt(node.id, `${node.text}${token}`); return; }
    const start = el.selectionStart ?? node.text.length;
    const end = el.selectionEnd ?? start;
    actions.updatePrompt(node.id, `${node.text.slice(0, start)}${token}${node.text.slice(end)}`);
    window.requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = start + token.length; });
  };
  return (
    <NodeFrame node={node} title="Промпт" icon={<Type size={15} />} selected={selected} actions={actions}
      outPort={{ y: 76, color: 'prompt', label: 'Промпт' }}
      footer={(<>
        <button type="button" className="nst-node-link" onClick={addVariable}><Plus size={12} aria-hidden="true" /> Переменная</button>
        <span className="nst-node-foot-space" />
        <span className="nst-node-count">{node.text.length}</span>
      </>)}>
      <div className="nst-node-body">
        <textarea ref={area} className="nst-node-textarea" value={node.text} rows={7} maxLength={4000}
          placeholder="Опишите изображение: сюжет, стиль, свет, текст на картинке. {{переменная}} подставит значение."
          aria-label="Промпт" onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => actions.updatePrompt(node.id, e.target.value)} />
        {vars.length > 0 && (
          <div className="nst-node-vars">
            {vars.map((name) => (
              <label key={name} className="nst-node-var">
                <span title={name}>{name}</span>
                <input value={node.values?.[name] ?? ''} maxLength={500} placeholder="значение"
                  onChange={(e) => actions.updatePromptValue(node.id, name, e.target.value)} />
              </label>
            ))}
          </div>
        )}
      </div>
    </NodeFrame>
  );
}

// ── Заметка ────────────────────────────────────────────────────────────────

export function NoteNodeView({ node, selected, actions, focus }: CommonNodeProps & { node: NoteBoardNode; focus: boolean }) {
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [notes, setNotes] = useState<RecentNote[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [content, setContent] = useState<string | null>(null);
  const [title, setTitle] = useState(node.title || '');
  const [mode, setMode] = useState<'view' | 'edit' | 'create'>('view');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftText, setDraftText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (focus && !node.noteId) setOpen(true);
  }, [focus, node.noteId]);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setLoading(true);
    workspaceApi.recentNotes()
      .then((list) => { if (alive) setNotes(list); })
      .catch(() => { if (alive) setNotes([]); })
      .finally(() => { if (alive) setLoading(false); });
    const onDown = (event: PointerEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => { alive = false; document.removeEventListener('pointerdown', onDown); };
  }, [open]);

  // Текст заметки читаем из Шара, а не из сниппета, сохранённого при выборе:
  // заметку могли поправить в «Офисе» уже после того, как она попала на доску.
  useEffect(() => {
    if (!node.noteId) { setContent(null); return undefined; }
    let alive = true;
    workspaceApi.get(node.noteId)
      .then((item) => {
        if (!alive) return;
        setContent(item.content || '');
        if (item.title) setTitle(item.title);
      })
      .catch(() => { if (alive) setContent(node.snippet || ''); });
    return () => { alive = false; };
  }, [node.noteId, node.snippet, selected]);

  useEffect(() => { setTitle(node.title || ''); }, [node.noteId, node.title]);

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (notes ?? []).filter((note) => words.every((w) => `${note.title} ${note.snippet}`.toLowerCase().includes(w)));
  }, [notes, q]);

  const preview = useMemo(() => {
    if (content === null) return '';
    const tabs = parseTabs(content);
    const text = tabs
      .map((tab) => (tabs.length > 1 ? `${tab.title}\n${tab.content.trim()}` : tab.content.trim()))
      .filter(Boolean)
      .join('\n\n');
    return text || content.trim();
  }, [content]);

  const toRecent = (item: { id: string; title: string; snippet: string; updatedAt: string }): RecentNote => ({
    id: item.id, title: item.title || 'Без заголовка', snippet: item.snippet || '', updatedAt: item.updatedAt, seenAt: null,
  });

  const startEdit = () => {
    setDraftTitle(title === 'Без заголовка' ? '' : title);
    setDraftText(content ?? node.snippet ?? '');
    setOpen(false);
    setMode('edit');
  };

  const startCreate = (text = '') => {
    setDraftTitle('');
    setDraftText(text);
    setOpen(false);
    setQ('');
    setMode('create');
  };

  const cancel = () => setMode('view');

  const save = async () => {
    if (!node.noteId) return;
    setBusy(true);
    try {
      const item = await workspaceApi.patch(node.noteId, { title: draftTitle.trim(), content: draftText });
      setContent(item.content ?? draftText);
      setTitle(item.title || 'Без заголовка');
      actions.setNote(node.id, toRecent(item));
      setMode('view');
      showToast('Заметка сохранена', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не сохранилось', 'error');
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    try {
      const item = await workspaceApi.create({ kind: 'note', title: draftTitle.trim(), content: draftText });
      setContent(item.content ?? draftText);
      setTitle(item.title || 'Без заголовка');
      actions.setNote(node.id, toRecent(item));
      setMode('view');
      showToast('Заметка создана', 'success');
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Не создалось', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <NodeFrame node={node} title="Заметка" icon={<StickyNote size={15} />} selected={selected} actions={actions}>
      <div className="nst-node-body nst-note-body" ref={box}>
        {mode === 'edit' || mode === 'create' ? (
          <div className="nst-note-edit">
            <span className="nst-note-edithead">{mode === 'edit' ? 'Правка заметки' : 'Новая заметка'}</span>
            <input className="nst-note-titleinput" value={draftTitle} maxLength={200} placeholder="Заголовок"
              aria-label="Заголовок заметки" onChange={(e) => setDraftTitle(e.target.value)} />
            <textarea className="nst-note-area" rows={6} value={draftText} maxLength={20000} placeholder="Текст заметки"
              aria-label="Текст заметки" onChange={(e) => setDraftText(e.target.value)} />
            <div className="nst-note-actions">
              <button type="button" className="nx-ghost" disabled={busy} onClick={cancel}>Отмена</button>
              <span className="nst-node-foot-space" />
              <button type="button" className="nx-primary" disabled={busy} onClick={() => void (mode === 'edit' ? save() : create())}>
                {mode === 'edit' ? 'Сохранить' : 'Создать'}
              </button>
            </div>
          </div>
        ) : node.noteId ? (
          <div className="nst-note-card" title="Двойной клик — редактировать"
            onDoubleClick={(e) => { if ((e.target as HTMLElement).closest('button')) return; startEdit(); }}>
            <button type="button" className="nst-note-open" onClick={() => navigate(links.office('note', node.noteId!))} title="Открыть заметку Шара">
              <b>{title || 'Заметка Шара'}</b>
            </button>
            <button type="button" className="nst-note-switch" aria-label="Сменить заметку" onClick={() => setOpen((v) => !v)}><ChevronDown size={13} /></button>
            {content === null ? (
              <p className="nst-note-empty">Загружаю текст…</p>
            ) : preview ? (
              <div className="nst-note-text">{preview}</div>
            ) : (
              <p className="nst-note-empty">Пустая заметка — двойной клик, чтобы написать текст.</p>
            )}
          </div>
        ) : node.text ? (
          <>
            <p className="nst-note-legacy">{node.text}</p>
            <div className="nst-note-actions">
              <button type="button" className="nx-ghost" onClick={() => startCreate(node.text)}><Plus size={12} aria-hidden="true" /> Создать заметку</button>
              <button type="button" className="nx-ghost" onClick={() => setOpen(true)}><StickyNote size={12} aria-hidden="true" /> Выбрать</button>
            </div>
          </>
        ) : (
          <div className="nst-note-start">
            <button type="button" className="nx-primary" onClick={() => startCreate()}><Plus size={13} aria-hidden="true" /> Создать заметку</button>
            <button type="button" className="nst-node-emptyline" onClick={() => setOpen(true)}>
              <StickyNote size={14} aria-hidden="true" /> Выбрать из Шара
            </button>
          </div>
        )}

        {open && mode === 'view' && (
          <div className="nst-note-picker">
            <SearchField value={q} onChange={setQ} placeholder="Поиск заметки" label="Поиск по заметкам Шара" />
            <button type="button" className="nst-note-new" onPointerDown={(e) => e.stopPropagation()} onClick={() => startCreate()}>
              <Plus size={14} aria-hidden="true" /> Новая заметка
            </button>
            <div className="nst-note-list">
              {loading && !notes ? <p className="nst-hint">Загружаю заметки…</p> : null}
              {!loading && notes && !shown.length ? <p className="nst-hint">Ничего не нашлось.</p> : null}
              {shown.map((note) => (
                <button key={note.id} type="button" className="nst-note-item" onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => { actions.setNote(node.id, note); setOpen(false); setQ(''); }}>
                  <b>{note.title}</b>
                  {note.snippet && <span>{note.snippet}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </NodeFrame>
  );
}

// ── Файл, задача, папка ────────────────────────────────────────────────────

export function FileNodeView({ node, selected, actions }: CommonNodeProps & { node: FileBoardNode }) {
  const navigate = useNavigate();
  const kind = kindOf(node.name, node.fileType, node.mime);
  return (
    <NodeFrame node={node} title={node.name} icon={<FileGlyph name={node.name} kind={kind} size="xs" />} selected={selected} actions={actions}>
      <div className="nst-node-body">
        <button type="button" className="nst-linkcard" onClick={() => navigate(links.file(node.fileId))} title="Открыть файл в «Файлах»">
          <FileGlyph name={node.name} kind={kind} size="lg" />
          <span><b>{kind.toUpperCase()}</b><small>открыть файл</small></span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </NodeFrame>
  );
}

const TASK_STATUS: Record<string, string> = {
  pending: 'в ожидании', 'in-progress': 'в работе', review: 'на проверке', approval: 'на согласовании',
  approved: 'согласовано', stuck: 'застряла', cancelled: 'отменена', todo: 'к выполнению',
};
const TASK_PRIORITY: Record<string, string> = { high: 'высокий', medium: 'обычный', low: 'низкий' };

export function TaskNodeView({ node, selected, actions }: CommonNodeProps & { node: TaskBoardNode }) {
  const navigate = useNavigate();
  return (
    <NodeFrame node={node} title={node.title} icon={<ListChecks size={15} />} selected={selected} actions={actions}>
      <div className="nst-node-body">
        <button type="button" className="nst-linkcard" onClick={() => navigate(links.task(node.taskId))} title="Открыть задачу">
          <span className="nst-linkicon"><ListChecks size={18} /></span>
          <span><b>{TASK_STATUS[node.status || ''] || node.status || 'задача'}</b><small>{[TASK_PRIORITY[node.priority || ''] || node.priority, 'открыть задачу'].filter(Boolean).join(' · ')}</small></span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </NodeFrame>
  );
}

export function FolderNodeView({ node, selected, actions }: CommonNodeProps & { node: FolderBoardNode }) {
  const navigate = useNavigate();
  const Icon = node.folderKind === 'tasks' ? FolderKanban : FolderOpen;
  return (
    <NodeFrame node={node} title={node.name} icon={<Icon size={15} />} selected={selected} actions={actions}>
      <div className="nst-node-body">
        <button type="button" className="nst-linkcard" onClick={() => navigate(node.folderKind === 'files' ? links.folder(node.folderId) : paths.tasks)} title="Открыть папку">
          <span className="nst-linkicon"><Icon size={20} /></span>
          <span><b>{node.folderKind === 'files' ? 'файлы' : 'задачи'}</b><small>{node.count ? `${node.count} · ` : ''}открыть папку</small></span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </NodeFrame>
  );
}

// ── Изображение ─────────────────────────────────────────────────────────────
export function ImageNodeView({ node, image, selected, actions }: CommonNodeProps & { node: ImageBoardNode; image?: StudioImage }) {
  return (
    <NodeFrame node={node} title={image?.name || node.label || 'Изображение'} icon={<ImageIcon size={15} />}
      selected={selected} actions={actions} outPort={{ y: 150, color: 'image', label: 'Изображение' }}
      footer={(<>
        <button type="button" className="nst-node-link" onClick={() => actions.replaceImage(node)}><Plus size={12} aria-hidden="true" /> Заменить</button>
        <span className="nst-node-foot-space" />
        <button type="button" className="nst-node-link" onClick={() => actions.pickImage(node)}>Из галереи</button>
      </>)}>
      <div className="nst-node-body">
        {image ? (
          <button type="button" className="nst-node-photo" onClick={() => actions.openImage(image.id)} aria-label="Открыть изображение">
            <img src={image.url} alt={image.prompt || image.name} draggable={false} />
          </button>
        ) : (
          <div className="nst-node-photo nst-node-photo-empty"><ImageIcon size={22} aria-hidden="true" /><span>Изображение не найдено</span></div>
        )}
      </div>
    </NodeFrame>
  );
}

// ── Модель / генерация ──────────────────────────────────────────────────────

export function ModelNodeView({ node, run, chainRuns, promptNode, inputs, selected, actions, agentOnline, models, starting, refCount }: CommonNodeProps & {
  node: ModelBoardNode;
  run?: StudioRunBlock;
  chainRuns: StudioRunBlock[];
  promptNode?: PromptBoardNode;
  inputs: Array<{ edge: BoardEdge; image?: StudioImage }>;
  agentOnline: boolean;
  models: Array<{ id: string; label: string }>;
  starting?: boolean;
  refCount?: number;
}) {
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [marking, setMarking] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const running = chainRuns.find((r) => r.status === 'working');
  const working = Boolean(running) && running?.id === run?.id;
  const failed = run?.status === 'failed';
  const effort = useMemo(() => effortOptions('codex'), []);
  const canRun = Boolean(promptNode?.text.trim()) && agentOnline;
  const connectedInputs = inputs.filter((i) => i.image);
  const versionNumber = run ? chainRuns.findIndex((r) => r.id === run.id) + 1 : 0;
  const title = modelLabel(node.model) || 'Генерация';
  const checkerId = useId().replace(/:/g, '');
  const chatId = `${checkerId}-chat`;
  const agent = run?.agentMessage;
  const stepCount = agent?.steps?.length || 0;
  const seconds = Math.round((agent?.work?.duration_ms || 0) / 1000);
  const traceMeta = [
    stepCount ? `${stepCount} ${plural(stepCount, ['шаг', 'шага', 'шагов'])}` : '',
    seconds ? (seconds >= 60 ? `${Math.floor(seconds / 60)} мин ${seconds % 60} с` : `${seconds} с`) : '',
  ].filter(Boolean).join(' · ');
  return (
    <NodeFrame node={node} title={title} icon={<CoreContour size={15} />} selected={selected} actions={actions}
      titleNode={models.length > 1 ? (
        <span className="nst-node-modelwrap" onPointerDown={(e) => e.stopPropagation()}>
          <Select className="nst-node-modelsel" label="Модель" value={node.model} onChange={(value) => actions.updateModel(node.id, { model: value })}
            groups={[{ options: models.map((m) => ({ value: m.id, label: m.label })) }]} compactMenu />
        </span>
      ) : <span className="nst-node-modelname">{modelLabel(node.model) || title}</span>}
      headerExtra={<Status run={run} />}
      outPort={{ y: 174, color: 'chain', label: 'Результат' }}
      inPorts={[
        { y: 58, port: 'prompt', color: 'prompt', label: 'Промпт', connected: Boolean(promptNode) },
        { y: 174, port: 'image', color: 'image', label: 'Изображение', connected: connectedInputs.length > 0 },
      ]}
      footer={marking ? undefined : commentOpen ? (
        <div className="nst-variant-comment">
          <input autoFocus value={commentText} maxLength={300} placeholder="Комментарий к варианту"
            aria-label="Комментарий к новому варианту" onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); actions.run(node, commentText.trim()); setCommentOpen(false); setCommentText(''); }
              if (e.key === 'Escape') { setCommentOpen(false); setCommentText(''); }
            }} />
          <button type="button" className="nst-node-run" disabled={!canRun || starting}
            onClick={() => { actions.run(node, commentText.trim()); setCommentOpen(false); setCommentText(''); }}>
            Запустить
          </button>
          <button type="button" className="nx-icon-btn" aria-label="Закрыть комментарий" onClick={() => { setCommentOpen(false); setCommentText(''); }}><X size={12} /></button>
        </div>
      ) : (
        <>
          <button type="button" className="nst-node-link" onClick={() => actions.addImage(node)} disabled={connectedInputs.length >= 6}>
            <Plus size={12} aria-hidden="true" /> Изображение
          </button>
          <button type="button" className="nst-node-link" onClick={() => actions.pickRefs(node)} title="Именованные референсы из библиотеки">
            <Bookmark size={12} aria-hidden="true" /> Референсы{refCount ? ` · ${refCount}` : ''}
          </button>
          <span className="nst-node-foot-space" />
          {running ? (
            <button type="button" className="nst-node-run" data-stop onClick={() => actions.stop(node)}><X size={13} aria-hidden="true" /> Остановить</button>
          ) : (
            <button type="button" className="nst-node-run" disabled={!canRun || starting}
              onClick={() => (chainRuns.length ? setCommentOpen(true) : actions.run(node))}
              title={!promptNode?.text.trim() ? 'Сначала подключите промпт' : !agentOnline ? 'Нода не на связи' : 'Добавить ещё одну версию в эту цепочку'}>
              {starting ? <span className="nst-node-spin" aria-hidden="true" /> : <CoreContour size={13} />} {starting ? 'Запускаю' : chainRuns.length ? 'Ещё вариант' : 'Запустить'}
            </button>
          )}
        </>
      )}>
      <div className="nst-node-body">
        {!marking && !promptNode && (
          <div className="nst-node-promptline">
            <button type="button" className="nst-node-emptyline" onClick={() => actions.addPrompt(node)}>
              <Plus size={13} aria-hidden="true" /> Подключите промпт
            </button>
          </div>
        )}

        {!marking && connectedInputs.length > 0 && (
          <div className="nst-node-inputs">
            {connectedInputs.map(({ edge, image }) => (
              <span key={edge.id} className="nst-node-input">
                <img src={image!.url} alt="" draggable={false} />
                <button type="button" aria-label="Убрать изображение из входа" title="Убрать из входа" onClick={() => actions.removeEdge(edge.id)}><X size={10} /></button>
              </span>
            ))}
          </div>
        )}

        {marking && run?.image ? (
          <InlineMarks image={run.image} onCancel={() => setMarking(false)}
            onSave={async (marks, refine) => {
              await actions.saveMarks(run.image!, marks);
              setMarking(false);
              if (refine) actions.refine(node);
            }} />
        ) : (
        <>
        <div className="nst-resultblock" data-status={run?.status || 'empty'}>
          {working && <GenDots label={run?.agentMessage?.phase || 'Агент рисует'} />}
          {!working && run?.image && (
            <>
              <div className="nst-result-toolbar">
                {chainRuns.length > 1 && <span className="nst-result-version">версия {versionNumber} из {chainRuns.length}</span>}
                <div className="nst-result-tools">
                  <button type="button" className="nst-result-edit" onClick={() => { setChatOpen(false); setViewerOpen(false); setMarking(true); }} title="Выделить правки на картинке">
                    <PencilRuler size={13} aria-hidden="true" /> Выделить правки
                  </button>
                  <button type="button" className="nst-result-icon" onClick={() => actions.refine(node)} title="Доработать: следующая версия будет правкой этой"><Wand2 size={14} /></button>
                  <button type="button" className="nst-result-icon" aria-pressed={run.image.rating > 0} onClick={() => actions.rate(run.image!, 1)} title="Нравится"><ThumbsUp size={14} /></button>
                  <button type="button" className="nst-result-icon" aria-pressed={run.image.favorite} onClick={() => actions.favorite(run.image!)} title="В избранное"><Star size={14} fill={run.image.favorite ? 'currentColor' : 'none'} /></button>
                  <button type="button" className="nst-result-icon" onClick={() => { setChatOpen(false); setViewerOpen(true); }} title="Открыть в просмотрщике"><ArrowUpRight size={14} /></button>
                </div>
              </div>
              <button type="button" className="nst-node-picture" onClick={() => { setChatOpen(false); setViewerOpen(true); }} aria-label="Открыть картинку в просмотрщике" title="Открыть в просмотрщике">
                <Checker id={checkerId} className="nst-node-picture-checker" />
                <img src={run.image.url} alt={run.prompt} draggable={false} />
                <MarkPins marks={run.image.marks} />
              </button>
              {chainRuns.length > 1 && (
                <div className="nst-result-versions" aria-label="История версий задачи">
                  {[...chainRuns].reverse().map((version) => {
                    const number = chainRuns.findIndex((r) => r.id === version.id) + 1;
                    const note = node.runComments?.[version.id];
                    return (
                      <button key={version.id} type="button" className="nst-node-version" data-active={version.id === run?.id || undefined}
                        onClick={() => actions.selectRun(node.id, version.id)} title={`Версия ${number}${note ? `: ${note}` : ''} · ${STATUS[version.status]}${version.createdAt ? ` · ${fmt(version.createdAt)}` : ''}`}>
                        {version.image ? <img src={version.image.url} alt={`Версия ${number}`} loading="lazy" /> : <span className="nst-node-version-empty" data-status={version.status} />}
                        <span className="nst-node-version-num">{number}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
          {failed && (
            <div className="nst-node-error">
              <b>Не получилось</b>
              <p>{run?.error || 'Агент не отдал картинку'}</p>
              <div className="nst-node-actions">
                <button type="button" className="nx-ghost" onClick={() => actions.run(node)}><RotateCcw size={13} /> Повторить</button>
                {run && <button type="button" className="nx-ghost" onClick={() => setChatOpen(true)}>Чат</button>}
              </div>
            </div>
          )}
          {!working && !run?.image && !failed && (
            <div className="nst-node-emptyart">
              <Checker id={`${checkerId}-empty`} className="nst-node-picture-checker" />
              <div className="nst-node-emptybadge">
                <span className="nst-node-emptyicon"><CoreContour size={21} /></span>
                <b>Здесь появится результат</b>
                <span>{node.aspect || 'Авто'} · {modelLabel(node.model) || 'модель'} · {node.effort || 'обычно'}</span>
              </div>
            </div>
          )}
        </div>

        {run && node.runComments?.[run.id] && <p className="nst-node-comment">{node.runComments[run.id]}</p>}

        {node.editParentId && (
          <div className="nst-node-editnote">
            <Wand2 size={13} aria-hidden="true" /> <span>Следующая генерация — правка выбранной версии</span>
            <button type="button" className="nx-icon-btn" aria-label="Отменить правку" onClick={() => actions.cancelEdit(node)}><X size={12} /></button>
          </div>
        )}

        {run?.agentMessage && (
          <button type="button" className="nst-trace-toggle" data-open={chatOpen || undefined}
            aria-expanded={chatOpen} aria-controls={chatId} onClick={() => setChatOpen((v) => !v)}>
            <ListTree size={14} aria-hidden="true" />
            <b>{run.status === 'working' ? 'Работает' : 'Ход работы'}</b>
            {traceMeta && <span>{traceMeta}</span>}
            <ChevronRight size={14} className="nst-trace-toggle-arrow" aria-hidden="true" />
          </button>
        )}

        <div className="nst-node-settings">
          <span title={effortTitle('codex')}>
            <Select className="nst-node-picker" label={effortTitle('codex')} value={node.effort} onChange={(value) => actions.updateModel(node.id, { effort: value })}
              leadingIcon={<EffortIcon size={12} />} placeholder={effort[0].label} groups={[{ options: effort }]} />
          </span>
          <Select className="nst-node-picker" label="Формат" value={node.aspect} onChange={(value) => actions.updateModel(node.id, { aspect: value })}
            leadingIcon={<Ratio size={12} aria-hidden="true" />}
            groups={[{ options: [...ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a] })), ...(node.aspect && !ASPECTS.includes(node.aspect) ? [{ value: node.aspect, label: node.aspect }] : [])] }]} />
          <AspectCustom value={node.aspect} onChange={(value) => actions.updateModel(node.id, { aspect: value })} />
        </div>

        {chatOpen && run && (
          <aside className="nst-sidechat" id={chatId} aria-label="Чат агента">
            <header className="nst-sidechat-head">
              <CoreContour size={14} aria-hidden="true" />
              <b>Чат агента</b>
              {run.model && <small>{modelLabel(run.model)}</small>}
              <button type="button" className="nx-icon-btn" onClick={() => setChatOpen(false)} aria-label="Свернуть чат" title="Свернуть"><ChevronLeft size={15} /></button>
            </header>
            <div className="nst-sidechat-body nx-scroll-y">
              <div className="nst-sidechat-msg" data-mine>
                <span className="nst-sidechat-label">Запрос</span>
                <p>{run.prompt || 'Без текста'}</p>
              </div>
              <div className="nst-sidechat-msg">
                <span className="nst-sidechat-label">{run.agentLabel || 'Агент'}{run.createdAt ? ` · ${fmt(run.createdAt)}` : ''}</span>
                {run.agentMessage ? <RunTrace run={run} /> : <p className="nst-sidechat-wait">Готовит ответ…</p>}
              </div>
            </div>
            <footer className="nst-sidechat-foot">
              <button type="button" className="nx-ghost" title="Откроется в боковой панели «Ядра»"
                onClick={() => { setChatOpen(false); actions.chat(run.threadId); }}>Открыть в «Ядре»</button>
              <button type="button" className="nx-ghost" onClick={() => setChatOpen(false)}>Свернуть</button>
            </footer>
          </aside>
        )}
        </>
        )}
      </div>

      {viewerOpen && run?.image && (
        <ImageViewer
          items={[{
            url: run.image.url,
            name: chainRuns.length > 1 ? `Версия ${versionNumber} из ${chainRuns.length}` : 'Картинка',
            author: run.model ? modelLabel(run.model) : undefined,
            date: run.createdAt ? fmt(run.createdAt) : undefined,
          }]}
          start={0}
          onClose={() => setViewerOpen(false)}
          comments={run.image.marks.map((m, i) => ({ ...m, n: i + 1 }))}
          onCommentsChange={(list) => {
            void actions.saveMarks(run.image!, list).catch((e) => showToast(e instanceof Error ? e.message : 'Комментарии не сохранились', 'error'));
          }}
          hideExternal
        />
      )}
    </NodeFrame>
  );
}

function AspectCustom({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const preset = !value || ASPECTS.includes(value);
  const [text, setText] = useState(preset ? '' : value);
  useEffect(() => { setText(preset ? '' : value); }, [value, preset]);
  const apply = () => {
    const clean = text.trim().replace(/[xх]/g, ':').replace(/[^\d:]/g, '');
    if (!clean) { if (!preset) onChange(''); return; }
    if (/^\d{1,2}:\d{1,2}$/.test(clean)) onChange(clean);
    else setText(preset ? '' : value);
  };
  return (
    <input className="nst-node-aspectinput" value={text} placeholder="5:7" maxLength={8} inputMode="text"
      aria-label="Своё соотношение сторон" title="Своё соотношение сторон, например 5:7"
      onChange={(e) => setText(e.target.value.replace(/[^\d:xх]/g, ''))}
      onBlur={apply}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } }} />
  );
}

function RunTrace({ run }: { run: StudioRunBlock }) {
  const agent = run.agentMessage;
  if (!agent) return null;
  const steps = agent.steps || [];
  const reasoning = agent.reasoning || [];
  if (!steps.length && !reasoning.length && !agent.body) return null;
  return (
    <div className="nst-trace" data-live={run.status === 'working' || undefined}>
      <Chain steps={steps} live={run.status === 'working' && agent.status === 'working'}
        durationMs={agent.work?.duration_ms} body={agent.body} />
      {agent.body && <div className="nst-trace-text"><MarkdownText text={agent.body} /></div>}
      {!!reasoning.length && (
        <details className="nst-reason">
          <summary><Brain size={12} aria-hidden="true" /> Ход мысли</summary>
          {reasoning.map((text, i) => <p key={i}>{text}</p>)}
        </details>
      )}
    </div>
  );
}

function Checker({ id, className }: { id: string; className?: string }) {
  return (
    <svg className={className} aria-hidden="true">
      <defs>
        <pattern id={id} width="14" height="14" patternUnits="userSpaceOnUse">
          <rect width="14" height="14" fill="var(--surface-hover)" />
          <rect width="7" height="7" fill="color-mix(in srgb, var(--text-main) 5%, transparent)" />
          <rect x="7" y="7" width="7" height="7" fill="color-mix(in srgb, var(--text-main) 5%, transparent)" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

function MarkPins({ marks }: { marks: StudioImage['marks'] }) {
  if (!marks.length) return null;
  return (
    <span className="nst-pins" aria-hidden="true">
      {marks.map((m) => (m.w && m.h ? (
        <span key={`a${m.n}`} className="nst-pin-area" style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%`, width: `${m.w * 100}%`, height: `${m.h * 100}%` }} />
      ) : null))}
      {marks.map((m) => <span key={m.n} className="nst-pin" style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%` }} title={m.note}>{m.n}</span>)}
    </span>
  );
}
