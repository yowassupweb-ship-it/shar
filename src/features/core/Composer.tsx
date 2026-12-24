import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, CalendarDays, Check, MoreHorizontal, Plus, CheckSquare, CornerDownRight, FileSpreadsheet, FileText, Folder, Forward, LayoutGrid, Mail, MessageCircle, Eye,
  ListChecks, Paperclip, Plug, Presentation, Slash, StickyNote, User, X } from 'lucide-react';
import { KindIcon, KINDS } from '@/features/workspace';
import { SectionGlyph } from '@/shared/ui/SectionGlyphs';
import { McpIcon } from '@/shared/ui/McpIcon';
import { useCompactLayout } from '@/shared/layout/policy';
import { clearAgentAttached, clearAgentForward, detachFromAgent, useAgentBridge, type AgentAttach, type AgentForward } from '@/shared/core/agentBridge';
import { navigate } from '@/shared/navigation/navigate';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { paths } from '@/shared/navigation/routes';
import { Select, type SelectGroup } from '@/shared/ui/Select';
import { Sheet } from '@/shared/ui/overlay';
import { effortOptions, effortTitle } from './effort';
import { EffortIcon, PermissionsIcon } from './composerIcons';
import { coreApi, type CoreAttachment, type CoreCatalog, type CoreContextItem, type CoreMessage } from './api';
import { formatBytes } from './parts';
import { BrandMark } from './brands';
import { useCore } from './store';
import { useWhere, type WhereItem } from './whereAmI';

interface ComposerCommand { cmd: string; hint: string }

const CUSTOM_MODELS_KEY = 'nx:core:custom-models';
/** Агент (и модель) по умолчанию для новых чатов: «claude» или «claude:claude-opus-4-5». Правый клик по кнопке агента. */
const DEFAULT_AGENT_KEY = 'nx:core:default-agent';
const CUSTOM = '__custom';
/** Допустимое имя модели — то же правило, что у сервера (MessageBody.model). */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,58}$/;

/**
 * Модели агента для выбора. Каталог провайдера — одним списком, если он один; у GPT и Claude с несколькими поколениями —
 * группами по поколению (новые сверху: у GPT это модели режима «Работа» вроде 6.1 Sol и 6 Astra, ниже — прежние из «Чата»).
 * В конце — свои имена и «Другая модель…».
 */
function modelGroups(agent: { id: string; how?: string; models: Array<{ id: string; label: string }> }, own: string[]): SelectGroup[] {
  const option = (id: string, label: string) => ({ value: `${agent.id}:${id}`, label });
  const known = new Set(agent.models.map((m) => m.id));
  const generation = (id: string) => {
    const found = id.match(/(?:^|-)(?:gpt-)?(\d+)(?:[.-]\d+)?/i);
    return found ? Number(found[1]) : 0;
  };
  const gens = Array.from(new Set(agent.models.map((m) => generation(m.id))));
  const groups: SelectGroup[] = [];
  if (agent.id === 'codex' && gens.length > 1 && gens.every((g) => g > 0)) {
    for (const g of gens.sort((a, b) => b - a)) {
      groups.push({ label: `GPT-${g}${g === gens[0] ? ' · режим «Работа»' : ' · режим «Чат»'}`, options: agent.models.filter((m) => generation(m.id) === g).map((m) => option(m.id, m.label)) });
    }
  } else groups.push({ options: agent.models.map((m) => option(m.id, m.label)) });
  const mine = own.filter((id) => !known.has(id));
  if (mine.length) groups.push({ label: 'Свои', options: mine.map((id) => option(id, id)) });
  if (agent.how === 'login') groups.push({ options: [{ value: `${agent.id}:${CUSTOM}`, label: 'Другая модель…' }] });
  return groups;
}

export const COMMANDS: ComposerCommand[] = [
  { cmd: '/new', hint: 'Новый чат' },
  { cmd: '/rename', hint: 'Переименовать чат: /rename Название' },
  { cmd: '/archive', hint: 'Убрать чат в архив' },
  { cmd: '/compact', hint: 'Сжать контекст чата: /compact что важно сохранить' },
  { cmd: '/help', hint: 'Что умеет «Ядро»' },
];

interface Draft { id: string; file: File; name: string; size: number; type: string; loaded: number; key?: string; error?: string }

export interface ComposerHandle {
  addFiles: (files: File[]) => void;
  focus: () => void;
  /** Отправить готовый текст (подсказка на пустом экране) — с тем же агентом и «где я», что выбраны в поле. */
  sendText: (text: string) => void;
}


export interface SendOptions { effort: string; plan?: boolean; model: string; context: CoreContextItem[]; forwarded: AgentForward[] }

const WHERE_ICON: Record<string, typeof FileText> = {
  document: FileText, note: StickyNote, table: FileSpreadsheet, presentation: Presentation, task: CheckSquare, chat: MessageCircle,
  person: User, file: Folder, mail: Mail, event: CalendarDays, section: LayoutGrid,
};

/** Пересланное из чатов: агент увидит только это — авторы, время, текст. Убрать — крестик. */
function ForwardCard({ items }: { items: AgentForward[] }) {
  const authors = [...new Set(items.map((i) => i.author))];
  return (
    <div className="ncore-forward" role="group" aria-label="Пересланные сообщения">
      <span className="ncore-forward-icon" aria-hidden="true"><Forward size={14} /></span>
      <span className="ncore-forward-body">
        <b>{items.length > 1 ? `Переслано сообщений: ${items.length}` : 'Пересланное сообщение'}</b>
        <span>{authors.slice(0, 3).join(', ')}{authors.length > 3 ? ` и ещё ${authors.length - 3}` : ''} — {items[items.length - 1].text || items[items.length - 1].files.join(', ')}</span>
      </span>
      <button type="button" className="nx-icon-btn" onClick={clearAgentForward} aria-label="Не пересылать" title="Не пересылать"><X size={14} /></button>
    </div>
  );
}

/** Плашки «где я»: что открыто у человека. Щелчок — зачеркнуть (агенту не уйдёт), ещё раз — вернуть. */
function WhereChips({ items, attached, struck, onToggle }: { items: WhereItem[]; attached: AgentAttach[]; struck: Set<string>; onToggle: (key: string) => void }) {
  if (!items.length && !attached.length) return null;
  return (
    <div className="ncore-where" aria-label="Что агент увидит">
      <span className="ncore-where-label" role="img" aria-label="Агент видит" title="Приложенное можно убрать крестиком. Открытое можно скрыть щелчком."><Eye size={14} aria-hidden="true" /></span>
      {attached.map((item) => <span key={item.url} className="ncore-where-chip" data-pinned="" title={`Приложено: ${item.title}`}>
        {item.kind === 'folder' ? <Folder size={12} aria-hidden="true" /> : <FileText size={12} aria-hidden="true" />}
        <span>{item.title}</span>
        <button type="button" onClick={() => detachFromAgent(item.url)} aria-label={`Убрать «${item.title}» из сообщения`}><X size={11} /></button>
      </span>)}
      {items.map((item) => {
        const Icon = WHERE_ICON[item.kind] || LayoutGrid;
        const off = struck.has(item.key);
        return (
          <button key={item.key} type="button" className="ncore-where-chip" aria-pressed={!off} data-off={off || undefined} data-here={item.here || undefined}
            onClick={() => onToggle(item.key)} title={off ? 'Не уйдёт агенту — щёлкните, чтобы вернуть' : `${item.here ? 'Это окно. ' : ''}Щёлкните, чтобы агент этого не видел`}>
            {item.kind in KINDS ? <KindIcon kind={item.kind} size={16} /> : <Icon size={12} aria-hidden="true" />}<span>{item.title}</span>
          </button>
        );
      })}
    </div>
  );
}

const draftKey = (threadId: string | null) => `nx:core:draft:${threadId || 'new'}`;
const readDraft = (threadId: string | null) => { try { return localStorage.getItem(draftKey(threadId)) || ''; } catch { return ''; } };
const writeDraft = (threadId: string | null, text: string) => {
  try { if (text) localStorage.setItem(draftKey(threadId), text); else localStorage.removeItem(draftKey(threadId)); } catch { /* приватный режим */ }
};

/**
 * Поле ввода «Ядра» — как в MBOX, но в стиле Шара: пилюля с кнопкой отправки внутри. Enter — отправить,
 * Shift+Enter — новая строка, ↑ в пустом поле — прошлое сообщение, «/» — команды. Файлы: скрепка,
 * вставка из буфера, перетаскивание (на всю переписку — через addFiles). Черновик помнится по чату.
 */
export const Composer = forwardRef<ComposerHandle, {
  threadId: string | null;
  catalog: CoreCatalog | null;
  replyTo: CoreMessage | null;
  onCancelReply: () => void;
  history: string[];
  /** Агент этого чата (кто отвечал раньше): его и предлагаем, пока человек не выберет другого. */
  peer: string;
  onSend: (text: string, attachments: Array<Pick<CoreAttachment, 'name' | 'key' | 'size' | 'type'>>, options: SendOptions) => Promise<boolean>;
  onCommand: (cmd: string, arg: string) => boolean;
  /** Выбранные агент и модель («claude:claude-opus-4-5») — шапка чата показывает использование именно этой модели. */
  onSelect?: (value: string) => void;
}>(function Composer({ threadId, catalog, replyTo, onCancelReply, history, peer, onSend, onCommand, onSelect }, ref) {
  const [text, setText] = useState(() => readDraft(threadId));
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [effort, setEffort] = useState('');
  const [plan, setPlan] = useState(false);
  const [picked, setPicked] = useState('');
  // Модели, которых нет в каталоге аккаунта (например, из режима «Работа» ChatGPT, если Codex их не отдал): имя вводит человек,
  // список помнится на этом устройстве. Недоступную аккаунту модель провайдер отклонит — ошибка придёт в ответ.
  const [customOpen, setCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customs, setCustoms] = useState<Record<string, string[]>>(() => {
    try { return JSON.parse(localStorage.getItem(CUSTOM_MODELS_KEY) || '{}') as Record<string, string[]>; } catch { return {}; }
  });
  const [defaultAgent, setDefaultAgent] = useState(() => { try { return localStorage.getItem(DEFAULT_AGENT_KEY) || ''; } catch { return ''; } });
  const [agentMenu, setAgentMenu] = useState<{ anchor: MenuAnchor; id: string } | null>(null);
  const where = useWhere();
  const attached = useAgentBridge((s) => s.attached);
  const compact = useCompactLayout();
  const [more, setMore] = useState<MenuAnchor | null>(null);
  const setMode = (mode: string) => {
    useCore.setState((st) => (st.catalog ? { catalog: { ...st.catalog, mode } } : st));
    void coreApi.setMode(mode).catch(() => undefined);
  };
  const forwarded = useAgentBridge((s) => s.pending);
  const [struck, setStruck] = useState<Set<string>>(() => new Set());
  const agents = catalog?.agents ?? [];
  // Выбор человека → агент чата → первый подключённый. «claude:opus» — агент и модель.
  const optionOf = (a: (typeof agents)[number]) => (a.models.length > 1 ? `${a.id}:${a.model || a.models[0].id}` : a.id);
  // Агент чата (кто отвечал) → агент по умолчанию (правый клик по кнопке агента) → первый подключённый.
  const peerAgent = agents.find((a) => a.id === peer);
  const def = defaultAgent && agents.some((a) => a.id === defaultAgent.split(':')[0]) ? defaultAgent : '';
  const base = peerAgent ?? agents.find((a) => a.id === def.split(':')[0]) ?? agents[0];
  const agentValue = picked || (peerAgent ? optionOf(peerAgent) : def || (base ? optionOf(base) : ''));
  // Нагрузка — словами отвечающего агента (у Kimi — его Low / High / Max), как в Senate (effort.ts).
  const effortAgent = agentValue.split(':')[0];
  const effortChoices = effortOptions(effortAgent);
  const toggleDefault = (id: string) => {
    const a = agents.find((x) => x.id === id);
    if (!a) return;
    const isDefault = def.split(':')[0] === id;
    // Выбрана модель этого агента — запоминаем её вместе с агентом, иначе — модель агента по умолчанию.
    const next = isDefault ? '' : (agentValue.split(':')[0] === id ? agentValue : optionOf(a));
    setDefaultAgent(next);
    try { if (next) localStorage.setItem(DEFAULT_AGENT_KEY, next); else localStorage.removeItem(DEFAULT_AGENT_KEY); } catch { /* приватное окно — не запомним */ }
  };
  const agent = agents.find((a) => a.id === agentValue.split(':')[0]);
  // На телефоне все агенты и модели — одной пилюлей в поле ввода (как выбор режима в ChatGPT).
  const mobileGroups: SelectGroup[] = agents.map((a) => {
    const models = a.models.length ? a.models : [{ id: '', label: a.model || a.name }];
    return {
      label: a.name,
      options: models.map((m) => ({
        value: a.models.length > 1 ? `${a.id}:${m.id}` : optionOf(a),
        label: m.label || m.id || a.name,
      })),
    };
  });
  const mobileAgentValue = agentValue && mobileGroups.some((g) => g.options.some((o) => o.value === agentValue)) ? agentValue : '';
  const agentSwitch = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const group = agentSwitch.current;
    const selected = group?.querySelector<HTMLButtonElement>('[aria-checked="true"]');
    if (!group || !selected) {
      group?.style.removeProperty('--ncore-agent-width');
      return;
    }
    const place = () => {
      group.style.setProperty('--ncore-agent-x', `${selected.offsetLeft}px`);
      group.style.setProperty('--ncore-agent-width', `${selected.offsetWidth}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(group);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [agent?.id, catalog?.agents]);
  useEffect(() => { onSelect?.(agentValue); }, [agentValue]); // eslint-disable-line react-hooks/exhaustive-deps
  const [historyPos, setHistoryPos] = useState(-1);
  const commandListId = useId();
  const commandList = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState(0);
  // Черновик со слешем не должен перекрывать переписку, пока поле не в фокусе.
  const [showCommands, setShowCommands] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Другой чат — свой черновик.
  useEffect(() => { setText(readDraft(threadId)); setHistoryPos(-1); setDrafts([]); }, [threadId]);
  useEffect(() => { writeDraft(threadId, text); }, [threadId, text]);
  // Высота по содержимому (до 200px — дальше прокрутка внутри поля). Пересчитываем и при
  // смене ширины: панель Ядра на телефоне сначала может быть нулевой ширины, и замер давал 200px.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return undefined;
    const fit = () => {
      el.style.height = 'auto';
      const height = el.scrollHeight;
      el.style.height = `${Math.min(200, height)}px`;
      el.style.overflowY = height > 200 ? 'auto' : 'hidden';
    };
    fit();
    const host = el.parentElement;
    let width = host?.clientWidth ?? 0;
    const observer = host ? new ResizeObserver(() => {
      if (host.clientWidth === width) return;
      width = host.clientWidth;
      fit();
    }) : null;
    if (host && observer) observer.observe(host);
    return () => observer?.disconnect();
  }, [text, threadId]);
  useEffect(() => { if (replyTo) area.current?.focus(); }, [replyTo]);

  async function upload(draft: Draft) {
    const { uploadFileWithProgress } = await import('@/shared/api/uploadFile');
    try {
      const result = await uploadFileWithProgress(draft.file, (pct) => setDrafts((cur) => cur.map((d) => (d.id === draft.id ? { ...d, loaded: pct } : d))));
      setDrafts((cur) => cur.map((d) => (d.id === draft.id ? { ...d, loaded: 100, key: result.key } : d)));
    } catch (cause) {
      setDrafts((cur) => cur.map((d) => (d.id === draft.id ? { ...d, error: cause instanceof Error ? cause.message : 'не загрузилось' } : d)));
    }
  }

  function addFiles(files: File[]) {
    const room = Math.max(0, 10 - drafts.length);
    const next = files.slice(0, room).map((file): Draft => ({ id: crypto.randomUUID(), file, name: file.name, size: file.size, type: file.type, loaded: 0 }));
    if (!next.length) return;
    setDrafts((cur) => [...cur, ...next]);
    next.forEach((d) => void upload(d));
  }

  useImperativeHandle(ref, () => ({ addFiles, focus: () => area.current?.focus(), sendText: (value: string) => { void submit(value); } }));

  const slash = text.startsWith('/') && !text.includes('\n') ? text.toLowerCase() : '';
  // Набранную целиком команду Enter выполняет сразу.
  const exact = COMMANDS.some((c) => c.cmd === slash.trim());
  const suggestions = useMemo(
    () => (slash && showCommands ? COMMANDS.filter((c) => c.cmd.startsWith(slash.split(' ')[0]) && c.cmd !== slash.trim()) : []),
    [slash, showCommands],
  );
  // В коротком окне прокручиваем только команды, не затрагивая переписку.
  const current = suggestions[highlight] ?? suggestions[0];
  useLayoutEffect(() => {
    const list = commandList.current;
    const item = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !item) return;
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }, [current]);

  const uploading = drafts.some((d) => !d.key && !d.error);
  const ready = drafts.filter((d) => d.key);
  const canSend = (text.trim() || ready.length || forwarded.length || attached.length) && !uploading;
  const idle = !text && !drafts.length && !replyTo && !forwarded.length && !more && !customOpen;

  async function submit(override?: string) {
    const body = (override ?? text).trim() || (attached.length ? 'Посмотри приложенные материалы.' : '');
    if (override === undefined ? !canSend : !body) return;
    // Команды чата выполняет интерфейс; остальные отправляются вместе с сообщением.
    if (body.startsWith('/')) {
      const [cmd, ...rest] = body.split(' ');
      if (onCommand(cmd.toLowerCase(), rest.join(' ').trim())) { setText(''); return; }
    }
    const files = ready.map((d) => ({ name: d.name, key: d.key!, size: d.size, type: d.type }));
    if (override === undefined) setText('');
    setDrafts((cur) => cur.filter((d) => !d.key));
    setHistoryPos(-1);
    const context = [
      ...attached.map(({ kind, title, id, url }) => ({ kind, title, id, url })),
      ...where.filter((w) => !struck.has(w.key) && !attached.some((a) => a.url === w.url)).map(({ kind, title, id, url }) => ({ kind, title, id, url })),
    ];
    clearAgentAttached();
    const sentForward = forwarded;
    clearAgentForward();
    // Не ушло — пузырь сам покажет «не отправлено — повторить».
    const planned = plan && agent?.id === 'kimi';
    setPlan(false); // план-режим — на один ответ: после плана человек сам решает, выполнять ли
    await onSend(body, files, { effort, plan: planned, model: agentValue, context, forwarded: sentForward });
  }

  function accept(cmd: string) {
    setText(cmd.endsWith('rename') ? `${cmd} ` : cmd);
    setHighlight(0);
    area.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (current) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((i) => (i + 1) % suggestions.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((i) => (i - 1 + suggestions.length) % suggestions.length); return; }
      if (e.key === 'Escape') { e.preventDefault(); setShowCommands(false); return; }
      if (!e.shiftKey && (e.key === 'Tab' || (e.key === 'Enter' && !exact))) {
        e.preventDefault();
        accept(current.cmd);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submit(); return; }
    if (e.key === 'Escape' && replyTo) { e.preventDefault(); onCancelReply(); return; }
    // ↑ в пустом поле (или листая историю) — прошлые сообщения этого чата, ↓ — обратно.
    if (e.key === 'ArrowUp' && history.length && (!text || historyPos >= 0)) {
      e.preventDefault();
      const next = Math.min(history.length - 1, historyPos + 1);
      setHistoryPos(next);
      setText(history[next]);
      return;
    }
    if (e.key === 'ArrowDown' && historyPos >= 0) {
      e.preventDefault();
      const next = historyPos - 1;
      setHistoryPos(next);
      setText(next >= 0 ? history[next] : '');
    }
  }

  const noAgents = !agents.length;
  const toggleWhere = (key: string) => setStruck((cur) => { const next = new Set(cur); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  return (
    <div className="ncore-composer" data-idle={idle || undefined}>
      <WhereChips items={where} attached={attached} struck={struck} onToggle={toggleWhere} />
      {forwarded.length > 0 && <ForwardCard items={forwarded} />}
      {suggestions.length > 0 && (
        <div ref={commandList} id={commandListId} className="ncore-suggest nx-scroll-y" role="listbox" aria-label="Команды">
          {suggestions.map((s, i) => (
            <button key={s.cmd} id={`${commandListId}-${s.cmd.slice(1)}`} type="button" role="option" tabIndex={-1}
              aria-selected={s === current} data-active={s === current || undefined}
              onPointerMove={(e) => { if (e.pointerType === 'mouse' && s !== current) setHighlight(i); }}
              onMouseDown={(e) => e.preventDefault()} onClick={() => accept(s.cmd)}>
              <Slash size={12} aria-hidden="true" /><b>{s.cmd.slice(1)}</b><em>{s.hint}</em>
              <kbd aria-hidden="true">Tab</kbd>
            </button>
          ))}
        </div>
      )}
      {/* Одна рамка: что прикладываем, текст и панель — скрепка, кто отвечает, модель, усилие, отправка. */}
      <form className="ncore-box" data-ready={Boolean(canSend) || undefined} data-idle={idle || undefined} aria-busy={uploading}
        onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {replyTo && (
          <div className="ncore-reply-bar">
            <CornerDownRight size={13} aria-hidden="true" />
            <span>Ответ <b>{replyTo.role === 'agent' ? replyTo.actor || 'агенту' : 'себе'}</b>: {replyTo.body.slice(0, 180)}</span>
            <button type="button" className="nx-icon-btn" onClick={onCancelReply} aria-label="Отменить ответ" title="Отменить ответ (Esc)"><X size={14} /></button>
          </div>
        )}
        {drafts.length > 0 && (
          <div className="ncore-drafts">
            {drafts.map((d) => (
              <span key={d.id} className="ncore-draft" data-error={d.error ? '' : undefined} data-done={d.key ? '' : undefined} title={d.error || d.name}>
                <i style={{ width: `${d.key ? 100 : d.loaded}%` }} aria-hidden="true" />
                <Paperclip size={12} aria-hidden="true" />
                <span className="ncore-draft-name">{d.name}</span>
                <em>{d.error ? 'не загрузилось' : d.key ? formatBytes(d.size) : `${d.loaded}%`}</em>
                <button type="button" onClick={() => setDrafts((cur) => cur.filter((x) => x.id !== d.id))} aria-label={`Убрать ${d.name}`}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          className="ncore-input"
          value={text}
          rows={1}
          placeholder={noAgents ? 'Сообщение сохранится в чате — агент ещё не подключён' : compact ? 'Спросите что угодно' : `Спросите ${agent?.name || 'агента'}…`}
          aria-label="Сообщение"
          aria-autocomplete="list"
          aria-controls={current ? commandListId : undefined}
          aria-activedescendant={current ? `${commandListId}-${current.cmd.slice(1)}` : undefined}
          spellCheck
          onFocus={() => setShowCommands(true)}
          onBlur={() => setShowCommands(false)}
          onChange={(e) => {
            setText(e.target.value);
            setHighlight(0);
            setShowCommands(true);
            if (historyPos >= 0) setHistoryPos(-1);
          }}
          onKeyDown={onKeyDown}
          onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); addFiles(files); } }}
        />
        <div className="ncore-bar">
          <button type="button" className="ncore-plus" onClick={() => fileInput.current?.click()} aria-label="Приложить файл" title="Приложить файл — или вставьте из буфера, перетащите в переписку">
            <Plus size={19} />
          </button>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
          {!!agents.length && (
            <span className="ncore-mobile-agent">
              <Select className="ncore-picker ncore-mobile-picker" leadingIcon={agent ? <BrandMark id={agent.id} size={15} /> : undefined}
                label="Кто отвечает" value={mobileAgentValue} compactMenu onChange={(v) => setPicked(v)} groups={mobileGroups} />
            </span>
          )}
          {agent?.id === 'kimi' && (
            <button type="button" className="ncore-tool ncore-plan" aria-pressed={plan} onClick={() => setPlan((v) => !v)}
              title="План-режим: Kimi только изучит задачу и предложит план — выполнять или нет, решаете вы">
              <ListChecks size={14} aria-hidden="true" /><span>План</span>
            </button>
          )}
          <span className="ncore-bar-space" />
          {/* Широко — нагрузка и режим разрешений на панели; узко — в «⋯» (контейнерный запрос в core.css). */}
          {!!catalog?.efforts.length && (
            <span className="ncore-effort ncore-wide" title={`${effortTitle(effortAgent)}: ${effortChoices.find((o) => o.value === effort)?.hint || 'как долго агент думает перед ответом'}`}>
              <Select className="ncore-picker" leadingIcon={<EffortIcon />} label={effortTitle(effortAgent)} value={effort} onChange={setEffort} placeholder={effortChoices[0].label}
                groups={[{ options: effortChoices }]} />
            </span>
          )}
          {!noAgents && !!catalog?.modes?.length && (
            <span className="ncore-effort ncore-wide" title="Режим разрешений: что агент делает сам, а что — только с вашего «Разрешить»">
              <Select className="ncore-picker" leadingIcon={<PermissionsIcon />} label="Режим разрешений" value={catalog.mode || 'careful'} onChange={setMode}
                groups={[{ options: catalog.modes.map((m) => ({ value: m.id, label: m.label })) }]} />
            </span>
          )}
          {agent && (agent.models.length > 1 || agent.how === 'login') && (
            <Select className="ncore-picker ncore-model-picker" label={`Модель ${agent.name}`} value={agentValue} compactMenu
              onChange={(v) => { if (v === `${agent.id}:${CUSTOM}`) { setCustomName(''); setCustomOpen(true); } else setPicked(v); }}
              groups={modelGroups(agent, customs[agent.id] ?? [])} />
          )}
          {agent && agent.models.length === 1 && <span className="ncore-model-static">{agent.models[0].label}</span>}
          {noAgents && (
            <a className="ncore-connect" href={`${paths.settings}?section=core`} title="Gemini — по ключу Google, Claude и GPT — вашей подпиской">
              <Plug size={13} aria-hidden="true" /> Подключить агента
            </a>
          )}
          <button type="button" className="ncore-tool ncore-more" aria-label="Ещё настройки ответа" title="Нагрузка, разрешения, подключить агента"
            onClick={(e) => setMore(more ? null : { element: e.currentTarget, align: 'end', side: 'above' })}>
            <MoreHorizontal size={16} />
          </button>
          {more && (
            <Menu anchor={more} label="Настройки ответа" onClose={() => setMore(null)} compact>
              <div className="nx-menu-label ncore-menu-label" role="presentation"><EffortIcon size={12} />{effortTitle(effortAgent)}</div>
              {effortChoices.map((o) => (
                <MenuItem key={o.value || 'normal'} icon={effort === o.value ? <Check size={15} /> : <span className="ncore-menu-gap" />} onSelect={() => { setEffort(o.value); setMore(null); }}>{o.label}</MenuItem>
              ))}
              {!noAgents && !!catalog?.modes?.length && (<>
                <div className="nx-menu-label ncore-menu-label" role="presentation"><PermissionsIcon size={12} />Разрешения</div>
                {catalog.modes.map((m) => (
                  <MenuItem key={m.id} icon={(catalog.mode || 'careful') === m.id ? <Check size={15} /> : <span className="ncore-menu-gap" />} onSelect={() => { setMode(m.id); setMore(null); }}>{m.label}</MenuItem>
                ))}
              </>)}
              <div className="nx-menu-sep" />
              <MenuItem icon={<Plug size={15} />} onSelect={() => { setMore(null); navigate(`${paths.settings}?section=core`); }}>Подключить агента</MenuItem>
              <div className="nx-menu-sep" />
              <MenuItem icon={<SectionGlyph id="files" size={15} />} onSelect={() => { setMore(null); navigate(paths.files); }}>Файлы</MenuItem>
              <MenuItem icon={<McpIcon size={15} />} onSelect={() => { setMore(null); navigate(`${paths.settings}?section=mcp`); }}>Плагины</MenuItem>
            </Menu>
          )}
          <button type="submit" className="ncore-send" disabled={!canSend} onMouseDown={(e) => e.preventDefault()}
            aria-label="Отправить" title={uploading ? 'Дождитесь загрузки файлов' : 'Отправить (Enter) · Shift+Enter — новая строка · / — команды'}>
            <ArrowUp size={17} strokeWidth={2.4} />
          </button>
        </div>
      </form>
      {/* Нижняя панель — что у чата «в руках»: кто отвечает, файлы и подключения. Верх панели спрятан за
          карточкой, наружу торчит только полоса с кнопками: редкие настройки не теснят текст. */}
      <div className="ncore-under" role="group" aria-label="Инструменты чата">
        {!!agents.length && (
          <span ref={agentSwitch} className="ncore-agents" role="radiogroup" aria-label="Кто отвечает"
            onKeyDown={(e) => {
              const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
                : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
              if (!step) return;
              const buttons = Array.from(e.currentTarget.querySelectorAll('button'));
              const index = buttons.indexOf(e.target as HTMLButtonElement);
              if (index < 0) return;
              e.preventDefault();
              const next = buttons[(index + step + buttons.length) % buttons.length];
              next.focus();
              next.click();
            }}>
            <span className="ncore-agent-thumb" aria-hidden="true" />
            {agents.map((a, index) => (
              <button key={a.id} type="button" role="radio" aria-checked={a.id === agent?.id} className="ncore-agent" data-offline={!a.online || undefined}
                data-no-press=""
                aria-label={a.name} tabIndex={a.id === agent?.id || (!agent && index === 0) ? 0 : -1}
                onContextMenu={(e) => { e.preventDefault(); setAgentMenu({ anchor: { x: e.clientX, y: e.clientY }, id: a.id }); }}
                onClick={() => setPicked(optionOf(a))} title={a.online ? `Ответит ${a.name}` : `${a.name}: нода не на связи — ответ не придёт`}>
                <BrandMark id={a.id} size={14} className="ncore-agent-logo" />
                <span className="ncore-agent-name">{a.name}</span>
              </button>
            ))}
          </span>
        )}
        <span className="ncore-under-space" />
        <button type="button" className="ncore-under-btn" onClick={() => navigate(paths.files)} title="Открыть «Файлы»">
          <SectionGlyph id="files" size={14} className="ncore-under-svg" /><span>Файлы</span>
        </button>
        <button type="button" className="ncore-under-btn" onClick={() => navigate(`${paths.settings}?section=mcp`)} title="Плагины: MCP-серверы и подключения агента">
          <McpIcon size={14} /><span>Плагины</span>
        </button>
      </div>
      {agentMenu && (
        <Menu anchor={agentMenu.anchor} label="Агент" onClose={() => setAgentMenu(null)} compact>
          <MenuItem icon={def.split(':')[0] === agentMenu.id ? <Check size={15} /> : <span className="ncore-menu-gap" />}
            onSelect={() => { toggleDefault(agentMenu.id); setAgentMenu(null); }}>По умолчанию</MenuItem>
        </Menu>
      )}
      {customOpen && agent && (
        <Sheet title={`Другая модель ${agent.name}`} onClose={() => setCustomOpen(false)}
          footer={(<>
            <button type="button" className="nx-ghost" onClick={() => setCustomOpen(false)}>Отмена</button>
            <button type="button" className="nx-primary" disabled={!MODEL_NAME.test(customName.trim())} onClick={() => {
              const name = customName.trim();
              const next = { ...customs, [agent.id]: [name, ...(customs[agent.id] ?? []).filter((x) => x !== name)].slice(0, 6) };
              setCustoms(next);
              try { localStorage.setItem(CUSTOM_MODELS_KEY, JSON.stringify(next)); } catch { /* приватное окно — не запомним */ }
              setPicked(`${agent.id}:${name}`);
              setCustomOpen(false);
            }}>Выбрать</button>
          </>)}>
          <form className="ncore-custom" onSubmit={(e) => { e.preventDefault(); (e.currentTarget.querySelector('.nx-primary') as HTMLButtonElement | null)?.click(); }}>
            <p className="nx-note">
              Если нужной модели нет в списке — например, из режима «Работа» ChatGPT (GPT-6.1 Sol, GPT-6 Astra) — впишите её имя так, как его знает
              {agent.id === 'codex' ? ' Codex (`codex debug models`)' : ' провайдер'}. Недоступную вашему аккаунту модель провайдер отклонит, и ответ придёт с ошибкой.
            </p>
            <input className="nx-field" value={customName} autoFocus maxLength={58} placeholder="например, gpt-6.1-sol" aria-label="Имя модели"
              onChange={(e) => setCustomName(e.target.value)} />
          </form>
        </Sheet>
      )}
    </div>
  );
});
