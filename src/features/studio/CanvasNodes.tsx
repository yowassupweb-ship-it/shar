import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import {
  ArrowRight, ArrowUpRight, Bookmark, Columns2, ChevronLeft, ChevronRight, FolderKanban, FolderOpen, Image as ImageIcon, ListChecks, ListTree, MoreHorizontal, PencilRuler, Plus, Ratio, RotateCcw, Star, Type, Wand2, X, ThumbsUp,
} from 'lucide-react';
import { BrandMark, EffortIcon, effortOptions, effortTitle, modelLabel } from '@/features/core';
import { plural } from '@/shared/ui/format';
import type { RecentNote } from '@/features/workspace';
import { links, paths } from '@/shared/navigation/routes';
import { CoreContour } from '@/shared/ui/CoreIcon';
import { lazyComponent } from '@/shared/ui/lazy';
import { Select } from '@/shared/ui/Select';
import { showToast } from '@/shared/ui/Toast';
import { GenDots } from './GenDots';
import { resolvePrompt } from './promptTemplates';
import { IN_Y, OUT_Y } from './boardGeometry';
import type { ModelBoardNode, PromptBoardNode, ImageBoardNode, TaskBoardNode, FolderBoardNode, BoardNode, BoardEdge } from './board';
import type { StudioImage, StudioMark, StudioRunBlock } from './api';

const ASPECT_LABEL: Record<string, string> = { '': 'Авто', '1:1': '1:1', '4:5': '4:5', '3:4': '3:4', '4:3': '4:3', '16:9': '16:9', '9:16': '9:16' };

/** Семейство выбранной модели — для фирменного знака в шапке блока. */
function modelBrand(model: string): '' | 'gemini' | 'claude' | 'codex' | 'kimi' | 'deepseek' | 'ideogram' {
  const id = model.toLowerCase();
  if (id.includes('claude')) return 'claude';
  if (id.includes('gemini')) return 'gemini';
  if (id.includes('kimi') || id.includes('moonshot')) return 'kimi';
  if (id.includes('deepseek')) return 'deepseek';
  if (id.includes('ideogram')) return 'ideogram';
  if (/(^|[:/\s])(gpt|codex|o[134])([-.:/\s]|$)/.test(id)) return 'codex';
  return '';
}
const ASPECTS = Object.keys(ASPECT_LABEL);
export const NoteNodeView = lazyComponent(() => import('./NoteNodeView'));
export const FileNodeView = lazyComponent(() => import('./FileNodeView'));

const CompareVersions = lazyComponent(() => import('./CompareVersions'));
const ImageViewer = lazyComponent(() => import('@/shared/ui/ImageViewer'));
const InlineMarks = lazyComponent(() => import('./InlineMarks').then(({ InlineMarks }) => ({ default: InlineMarks })));
const RunTrace = lazyComponent(() => import('./RunTrace'));
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS: Record<StudioRunBlock['status'], string> = { working: 'Рисую', done: 'Готово', failed: 'Ошибка' };

export interface NodeActions {
  focus: (id: string) => void;
  templates: () => void;
  select: (id: string) => void;
  reveal: (id: string, target: HTMLElement) => void;
  dragStart: (event: React.PointerEvent, node: BoardNode) => void;
  connectStart: (event: React.PointerEvent, node: BoardNode) => void;
  connectPick: (node: BoardNode) => void;
  connectTo: (id: string, port: 'prompt' | 'image') => void;
  menu: (event: React.MouseEvent, node: BoardNode, addVariable?: () => void) => void;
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
  chat: (run: StudioRunBlock) => void;
  replaceImage: (node: ImageBoardNode) => void;
  pickImage: (node: ImageBoardNode) => void;
}

export interface CommonNodeProps {
  selected: boolean;
  actions: NodeActions;
}

function Status({ run }: { run?: StudioRunBlock }) {
  if (!run) return null;
  return <span className="nst-node-status" data-status={run.status}>{STATUS[run.status]}</span>;
}

export function NodeFrame({ node, title, icon, titleNode, selected, actions, headerExtra, children, footer, outPort, inPorts, addVariable }: {
  node: BoardNode;
  title: string;
  icon: ReactNode;
  titleNode?: ReactNode;
  selected: boolean;
  actions: NodeActions;
  headerExtra?: ReactNode;
  addVariable?: () => void;
  children: ReactNode;
  footer?: ReactNode;
  outPort?: { y: number; color: 'prompt' | 'image' | 'chain'; label: string };
  inPorts?: Array<{ y: number; port: 'prompt' | 'image'; color: 'prompt' | 'image'; label: string; connected: boolean }>;
}) {
  return (
    <div className={`nst-node nst-node-${node.kind}`} data-studio-node={node.id} data-selected={selected || undefined} style={{ left: node.x, top: node.y }}
      role="group" aria-label={title} onPointerDown={() => actions.select(node.id)} onFocus={(event) => {
        if (event.target.matches(':focus-visible')) actions.reveal(node.id, event.target as HTMLElement);
      }}>
      <div className="nst-node-content">
        <header className="nst-node-head" onPointerDown={(e) => actions.dragStart(e, node)}>
          <span className="nst-node-icon" data-kind={node.kind}>{icon}</span>
          <span className="nst-node-title">{titleNode ?? title}</span>
          {headerExtra}
          <button type="button" className="nst-node-menu" aria-label={`Действия: ${title}`}
            onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); actions.menu(e, node, addVariable); }}>
            <MoreHorizontal size={15} />
          </button>
        </header>
        {children}
        {footer && <footer className="nst-node-foot">{footer}</footer>}
      </div>
      {outPort && (
        <button type="button" className={`nst-port nst-port-out nst-port-${outPort.color}`} style={{ top: outPort.y - 7 }}
          aria-label={`Выход: ${outPort.label}`} title={outPort.label} onPointerDown={(e) => actions.connectStart(e, node)}
          onClick={() => actions.connectPick(node)}>
          <span className="nst-port-dot" /><span className="nst-port-label">{outPort.label}</span>
        </button>
      )}
      {inPorts?.map((port) => (
        <button key={port.port} type="button" className={`nst-port nst-port-in nst-port-${port.color}`} style={{ top: port.y - 7 }}
          data-input-node={node.id} data-input-port={port.port} data-connected={port.connected || undefined}
          aria-label={`Вход: ${port.label}${port.connected ? ', подключён' : ''}`}
          onPointerDown={(e) => e.stopPropagation()} onClick={() => actions.connectTo(node.id, port.port)}>
          <span className="nst-port-dot" /><span className="nst-port-label">{port.label}</span>
        </button>
      ))}
    </div>
  );
}

// ── Промпт ──────────────────────────────────────────────────────────────────

export const PromptNodeView = memo(function PromptNodeView({ node, selected, actions, focus, modelId }: CommonNodeProps & { node: PromptBoardNode; focus: boolean; modelId?: string }) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focus) area.current?.focus({ preventScroll: true }); }, [focus]);
  const preview = useMemo(() => resolvePrompt(node.text, node.values), [node.text, node.values]);
  const vars = preview.variables.slice(0, 20);
  const addVariable = () => {
    const el = area.current;
    let name = 'переменная';
    for (let i = 2; vars.includes(name); i++) name = 'переменная ' + i;
    const token = '{{' + name + '}}';
    if (!el) { actions.updatePrompt(node.id, `${node.text}${token}`); return; }
    const start = el.selectionStart ?? node.text.length;
    const end = el.selectionEnd ?? start;
    if (node.text.length + token.length - (end - start) > 4000) { showToast('Не хватает места для переменной', 'info'); return; }
    actions.updatePrompt(node.id, `${node.text.slice(0, start)}${token}${node.text.slice(end)}`);
    window.requestAnimationFrame(() => { el.focus({ preventScroll: true }); el.setSelectionRange(start + 2, start + token.length - 2); });
  };
  return (
    <NodeFrame node={node} title={node.title || 'Промпт'} icon={<Type size={15} />} selected={selected} actions={actions}
      outPort={{ y: OUT_Y.prompt, color: 'prompt', label: 'Промпт' }}
      addVariable={vars.length < 20 ? addVariable : undefined}
      headerExtra={<>
        {Math.max(preview.text.length, node.text.length) >= 3600 && (
          <span className="nst-node-count" title="Символов в запросе">{Math.max(preview.text.length, node.text.length)} / 4000</span>
        )}
        {modelId && <button type="button" className="nst-node-menu nst-jump" aria-label="К модели" title="К модели"
          onPointerDown={(event) => event.stopPropagation()} onClick={() => actions.focus(modelId)}><ArrowRight size={16} aria-hidden="true" /></button>}
      </>}>
      <div className="nst-node-body">
        <textarea ref={area} className="nst-node-textarea" value={node.text} rows={7} maxLength={4000}
          placeholder="Опишите, что нужно создать"
          aria-label="Промпт" onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => actions.updatePrompt(node.id, e.target.value)} />
        {node.text.trim() && preview.error && <span className="nst-variable-error" role="status">{preview.error}</span>}
        {vars.length > 0 && (
          <div className="nst-node-vars">
            {vars.map((name) => (
              <label key={name} className="nst-node-var">
                <span title={name}>{name}</span>
                <input aria-invalid={preview.missing.includes(name) || undefined} value={Object.hasOwn(node.values ?? {}, name) ? node.values?.[name] ?? '' : ''} maxLength={500} placeholder="значение"
                  onChange={(e) => actions.updatePromptValue(node.id, name, e.target.value)} />
              </label>
            ))}
          </div>
        )}
      </div>
    </NodeFrame>
  );
});

// ── Заметка ────────────────────────────────────────────────────────────────

// ── Файл, задача, папка ────────────────────────────────────────────────────

const TASK_STATUS: Record<string, string> = {
  pending: 'в ожидании', 'in-progress': 'в работе', review: 'на проверке', approval: 'на согласовании',
  approved: 'согласовано', stuck: 'застряла', cancelled: 'отменена', todo: 'к выполнению',
};
const TASK_PRIORITY: Record<string, string> = { high: 'высокий', medium: 'обычный', low: 'низкий' };

export const TaskNodeView = memo(function TaskNodeView({ node, selected, actions }: CommonNodeProps & { node: TaskBoardNode }) {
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
});

export const FolderNodeView = memo(function FolderNodeView({ node, selected, actions }: CommonNodeProps & { node: FolderBoardNode }) {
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
});

// ── Изображение ─────────────────────────────────────────────────────────────
export const ImageNodeView = memo(function ImageNodeView({ node, image, selected, actions }: CommonNodeProps & { node: ImageBoardNode; image?: StudioImage }) {
  return (
    <NodeFrame node={node} title={image?.name || node.label || 'Изображение'} icon={<ImageIcon size={15} />}
      selected={selected} actions={actions} outPort={{ y: OUT_Y.image, color: 'image', label: 'Изображение' }}
      footer={(<>
        <button type="button" className="nst-node-link" onClick={() => actions.replaceImage(node)}><Plus size={12} aria-hidden="true" /> Заменить</button>
        <span className="nst-node-foot-space" />
        <button type="button" className="nst-node-link" onClick={() => actions.pickImage(node)}>Из галереи</button>
      </>)}>
      <div className="nst-node-body">
        {image ? (
          <button type="button" className="nst-node-photo" onClick={() => actions.openImage(image.id)} aria-label="Открыть изображение">
            <img src={image.url} alt={image.prompt || image.name} draggable={false} loading="lazy" decoding="async" />
          </button>
        ) : (
          <div className="nst-node-photo nst-node-photo-empty"><ImageIcon size={22} aria-hidden="true" /><span>Изображение не найдено</span></div>
        )}
      </div>
    </NodeFrame>
  );
});

// ── Модель / генерация ──────────────────────────────────────────────────────

export const ModelNodeView = memo(function ModelNodeView({ node, run, chainRuns, promptNode, inputs, selected, actions, agentOnline, models, modelValue, starting, refCount }: CommonNodeProps & {
  node: ModelBoardNode;
  run?: StudioRunBlock;
  chainRuns: StudioRunBlock[];
  promptNode?: PromptBoardNode;
  inputs: Array<{ edge: BoardEdge; image?: StudioImage }>;
  agentOnline: boolean;
  models: Array<{ id: string; label: string; agent?: string; model?: string }>;
  modelValue?: string;
  starting?: boolean;
  refCount?: number;
}) {
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [marking, setMarking] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const trace = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (chatOpen && trace.current) actions.reveal(node.id, trace.current);
  }, [actions, chatOpen, node.id]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const running = chainRuns.find((r) => r.status === 'working');
  const working = Boolean(running) && running?.id === run?.id;
  const failed = run?.status === 'failed';
  const effort = useMemo(() => effortOptions(node.agent || 'codex'), [node.agent]);
  const issue = promptNode ? resolvePrompt(promptNode.text, promptNode.values).error : 'Сначала подключите промпт';
  const canRun = !issue && agentOnline && inputs.every((input) => input.image);
  const connectedInputs = inputs.filter((input) => input.image);
  const versions = [...chainRuns].reverse();
  const canCompare = chainRuns.filter((version) => version.image?.url).length > 1;
  const versionNumber = run ? chainRuns.findIndex((r) => r.id === run.id) + 1 : 0;
  const title = modelLabel(node.model) || 'Генерация';
  const brand = modelBrand(node.model);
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
    <NodeFrame node={node} title={title} icon={brand ? <BrandMark id={brand} size={15} /> : <CoreContour size={15} />} selected={selected} actions={actions}
      titleNode={models.length > 1 ? (
        <span className="nst-node-modelwrap" onPointerDown={(e) => e.stopPropagation()}>
          <Select className="nst-node-modelsel" label="Модель" value={modelValue ?? node.model}
            onChange={(value) => {
              const picked = models.find((m) => m.id === value);
              actions.updateModel(node.id, picked?.agent && picked.model ? { model: picked.model, agent: picked.agent } : { model: value });
            }}
            groups={[{ options: models.map((m) => ({ value: m.id, label: m.label })) }]} compactMenu />
        </span>
      ) : <span className="nst-node-modelname">{modelLabel(node.model) || title}</span>}
      headerExtra={<Status run={run} />}
      outPort={{ y: OUT_Y.model, color: 'chain', label: 'Результат' }}
      inPorts={[
        { y: IN_Y.prompt, port: 'prompt', color: 'prompt', label: 'Промпт', connected: Boolean(promptNode) },
        { y: IN_Y.image, port: 'image', color: 'image', label: 'Изображение', connected: connectedInputs.length > 0 },
      ]}
      footer={marking ? undefined : commentOpen ? (
        <div className="nst-variant-comment">
          <input autoFocus value={commentText} maxLength={300} placeholder="Комментарий к варианту"
            aria-label="Комментарий к новому варианту" onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canRun && !starting && !running && !e.nativeEvent.isComposing) { e.preventDefault(); actions.run(node, commentText.trim()); setCommentOpen(false); setCommentText(''); }
              if (e.key === 'Escape') { setCommentOpen(false); setCommentText(''); }
            }} />
          <button type="button" className="nst-node-run" disabled={!canRun || starting || Boolean(running)}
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
              title={issue || (!agentOnline ? 'Агент не на связи' : !canRun ? 'Нет входного изображения' : 'Запустить генерацию')}>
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

        {!marking && inputs.length !== connectedInputs.length && <div className="nst-variable-error">
          {inputs.filter(({ image }) => !image).map(({ edge }) => <button key={edge.id} type="button" className="nst-node-link"
            onClick={() => actions.removeEdge(edge.id)}>Отключить недоступное изображение <X size={14} /></button>)}
        </div>}
        {!marking && connectedInputs.length > 0 && (
          <div className="nst-node-inputs">
            {connectedInputs.map(({ edge, image }) => (
              <span key={edge.id} className="nst-node-input">
                <img src={image!.url} alt="" draggable={false} loading="lazy" decoding="async" />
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
                  {canCompare && <button type="button" className="nst-result-edit" onClick={() => setCompareOpen(true)}
                    title="Сравнить версии" aria-label="Сравнить версии"><Columns2 size={14} /> Сравнить</button>}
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
                <img src={run.image.url} alt={run.prompt} draggable={false} loading="lazy" decoding="async" />
                <MarkPins marks={run.image.marks} />
              </button>
              {chainRuns.length > 1 && (
                <div className="nst-result-versions" aria-label="История версий задачи">
                  {versions.map((version, index) => {
                    const number = chainRuns.length - index;
                    const note = node.runComments?.[version.id];
                    return (
                      <button key={version.id} type="button" className="nst-node-version" data-active={version.id === run?.id || undefined}
                        aria-pressed={version.id === run?.id} onClick={() => actions.selectRun(node.id, version.id)} title={`Версия ${number}${note ? `: ${note}` : ''} · ${STATUS[version.status]}${version.createdAt ? ` · ${fmt(version.createdAt)}` : ''}`}>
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
              <p className="nst-error-message">{run?.error || 'Агент не отдал картинку'}</p>
              <div className="nst-node-actions">
                <button type="button" disabled={!canRun || starting || Boolean(running)} className="nx-ghost" onClick={() => actions.run(node)}><RotateCcw size={13} /> Повторить</button>
                {run && <button type="button" className="nx-ghost" onClick={() => setChatOpen(true)}>Чат</button>}
              </div>
            </div>
          )}
          {!working && !run?.image && !failed && (
            <div className="nst-node-emptyart">
              <div className="nst-node-emptybadge">
                <span className="nst-node-emptyicon"><CoreContour size={21} /></span>
                <b>{issue || 'Здесь появится результат'}</b>
                {issue && promptNode && <button type="button" className="nst-node-link nst-jump" onClick={() => actions.focus(promptNode.id)}>К промпту <ArrowRight size={13} /></button>}
                {!promptNode?.text.trim() && <button type="button" className="nst-node-link nst-jump" onClick={actions.templates}>Выбрать шаблон</button>}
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
          <span title={effortTitle(node.agent || 'codex')}>
            <Select className="nst-node-picker" label={effortTitle(node.agent || 'codex')} value={node.effort} onChange={(value) => actions.updateModel(node.id, { effort: value })}
              leadingIcon={<EffortIcon size={12} />} placeholder={effort[0].label} groups={[{ options: effort }]} />
          </span>
          <Select className="nst-node-picker" label="Формат" value={node.aspect} onChange={(value) => actions.updateModel(node.id, { aspect: value })}
            leadingIcon={<Ratio size={12} aria-hidden="true" />}
            groups={[{ options: [...ASPECTS.map((a) => ({ value: a, label: ASPECT_LABEL[a] })), ...(node.aspect && !ASPECTS.includes(node.aspect) ? [{ value: node.aspect, label: node.aspect }] : [])] }]} />
          <AspectCustom value={node.aspect} onChange={(value) => actions.updateModel(node.id, { aspect: value })} />
        </div>

        {chatOpen && run && (
          <aside ref={trace} className="nst-sidechat" id={chatId} aria-label="Чат агента">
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
                onClick={() => { setChatOpen(false); actions.chat(run); }}>Открыть в «Ядре»</button>
              <button type="button" className="nx-ghost" onClick={() => setChatOpen(false)}>Свернуть</button>
            </footer>
          </aside>
        )}
        </>
        )}
      </div>

      {compareOpen && canCompare && run && (
        <CompareVersions runs={chainRuns} activeId={run.id} onClose={() => setCompareOpen(false)}
          onPick={(id) => { actions.selectRun(node.id, id); setCompareOpen(false); }} />
      )}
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
}, (prev, next) => prev.node === next.node && prev.run === next.run && prev.selected === next.selected
  && prev.actions === next.actions && prev.promptNode === next.promptNode && prev.models === next.models
  && prev.modelValue === next.modelValue
  && prev.agentOnline === next.agentOnline && prev.starting === next.starting && prev.refCount === next.refCount
  && prev.chainRuns.length === next.chainRuns.length && prev.chainRuns.every((run, i) => run === next.chainRuns[i])
  && prev.inputs.length === next.inputs.length && prev.inputs.every((input, i) => input.edge === next.inputs[i].edge && input.image === next.inputs[i].image));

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
