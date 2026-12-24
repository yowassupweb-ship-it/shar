import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Archive, ArchiveRestore, ArrowDown, ArrowUpRight, ChevronDown, ChevronLeft, Hourglass, Lock, Maximize2, MessageSquarePlus, MoreHorizontal, Pencil, X } from 'lucide-react';
import { SearchIcon } from '@/shared/ui/SearchIcon';
import { CoreContour } from '@/shared/ui/CoreIcon';
import { ForwardSheet, insertIntoOpenChat, useChatStore } from '@/features/chat';
import { attachToAgent, isHiddenFromAgent, useAgentBridge } from '@/shared/core/agentBridge';
import { realtime } from '@/shared/realtime/realtime';
import { links, paths } from '@/shared/navigation/routes';
import { useCompactLayout } from '@/shared/layout/policy';
import { reduced } from '@/shared/motion/sharMotion';
import { Menu, MenuItem, type MenuAnchor } from '@/shared/ui/overlay';
import { Spinner } from '@/shared/ui/Spinner';
import { showToast } from '@/shared/ui/Toast';
import { dayKey, formatDay, formatListTime, plural } from '@/shared/ui/format';
import { coreApi, type CoreLimit, type CoreMessage, type CoreThread, type CoreUsageRow, type ProviderId } from './api';
import { ChatStats, ContextBarrel, LimitBadges, limitsForModel } from './ChatStats';
import { contextUsage } from './contextUsage';
import { LIMIT_PROVIDERS } from './effort';
import { Composer, COMMANDS, type ComposerHandle, type SendOptions } from './Composer';
import { MessageItem, type MessageHandlers } from './MessageItem';
import { BrandMark } from './brands';
import { formatTokens, modelLabel } from './parts';
import { closeCorePanel, finishPanelJump, setCorePanelThread, useCorePanel, type PanelTarget } from './panel';
import {
  createThread, loadAll, loadArchived, loadMessages, loadOlder, patchThread, retryMessage, sendMessage, upsertMessage, upsertThread, useCore,
} from './store';
import './core.css';

const EMPTY: CoreMessage[] = [];
/** Сколько последних сообщений на экране сразу и на сколько окно растёт при прокрутке вверх. */
const WINDOW = 60;
const WINDOW_STEP = 40;
const CLOUD_DRAG_TYPE = 'application/x-shar-cloud-item';
const OFFICE_DRAG_TYPE = 'application/x-shar-office-agent-item';

function useNarrow() {
  return useCompactLayout();
}

/**
 * «Ядро» — чат с личными агентами человека (Gemini, Claude, GPT — Настройки → Ядро), работающими на ноде компании:
 * треды, сообщения, вложения, ответы, команды, цепочка шагов и ход работы на глазах. Агент видит, что у человека
 * открыто (плашки «где я» над полем ввода). Включено админам; остальным — когда админ выдаст инструмент.
 *
 * Два места: страница /core и выдвижная панель справа (embedded, CorePanel). В панели всегда узкая раскладка
 * (список или переписка), а открытый чат хранится в панели, а не в адресе — иначе он менял бы адрес раздела слева.
 */
/** Когда последний раз спрашивали лимиты агента — между заходами в Ядро и вкладками. */
const limitsAskedAt = new Map<string, number>();
const LIMITS_EVERY_MS = 5 * 60_000;

export default function CoreScreen({ embedded = false, onClose }: { embedded?: boolean; onClose?: () => void } = {}) {
  const [params, setParams] = useSearchParams();
  const panelThread = useCorePanel((s) => s.thread);
  const threadId = embedded ? panelThread : params.get('thread');
  const denied = useCore((s) => s.denied);
  const error = useCore((s) => s.error);
  const threads = useCore((s) => s.threads);
  const narrowScreen = useNarrow();
  const narrow = embedded || narrowScreen;
  const navigate = useNavigate();
  const leave = embedded && onClose ? onClose : () => navigate(paths.more);

  useEffect(() => { void loadAll(); }, []);
  // Агентов подключили не здесь (другое окно, другое устройство, администратор) — вернулись в окно или сокет
  // переподключился, перечитываем список: событие core_account могло пройти мимо.
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void coreApi.catalog().then((catalog) => useCore.setState({ catalog })).catch(() => undefined); };
    window.addEventListener('focus', refresh);
    const off = realtime.subscribe((event) => { if (event.type === 'resync') refresh(); });
    return () => { window.removeEventListener('focus', refresh); off(); };
  }, []);
  // Живые события: ответы агентов, свои сообщения с других устройств, переименования и архив.
  useEffect(() => realtime.subscribe((event) => {
    const e = event as { type?: string; message?: CoreMessage; thread?: CoreThread };
    if (e.type === 'core_message' && e.message) upsertMessage(e.message);
    if (e.type === 'core_thread' && e.thread) upsertThread(e.thread);
    // Подключение изменилось (модели, лимиты подписки) — каталог агентов обновляется на месте.
    const acc = (event as { type?: string; account?: { provider: string; state: string; limits?: CoreLimit[]; models?: Array<{ id: string; label: string }>; model?: string } }).account;
    if (event.type === 'core_account' && acc) {
      useCore.setState((s) => {
        if (!s.catalog) return s;
        const known = s.catalog.agents.some((a) => a.id === acc.provider);
        if (!known || acc.state !== 'ready') { void loadAll(); return s; }
        return { catalog: { ...s.catalog, agents: s.catalog.agents.map((a) => (a.id === acc.provider
          ? { ...a, limits: acc.limits ?? a.limits, models: acc.models?.length ? acc.models : a.models, model: acc.model || a.model } : a)) } };
      });
    }
  }), []);

  // Узко (панель, телефон) — одно из двух: список чатов или разговор. Открыли «Ядро» — сразу разговор (последний
  // чат или новый с подсказками), список — по «назад»: начать спрашивать не должно стоить лишнего щелчка.
  const [listOpen, setListOpen] = useState(false);
  const target = useCorePanel((s) => embedded && s.open ? s.target : null);
  useLayoutEffect(() => { if (target) setListOpen(false); }, [target]);
  const select = useCallback((id: string | null) => {
    if (embedded) setCorePanelThread(id);
    else setParams(id ? { thread: id } : {}, { replace: false });
    setListOpen(false);
  }, [embedded, setParams]);
  const expand = useCallback((id: string | null) => {
    closeCorePanel();
    navigate(id ? `${paths.core}?thread=${encodeURIComponent(id)}` : paths.core);
  }, [navigate]);

  if (denied) {
    return (
      <div className="ncore ncore-locked">
        <Lock size={36} strokeWidth={1.5} aria-hidden="true" />
        <h2>«Ядро» вам пока не включено</h2>
        <p>Это чат с агентами Шара. Сейчас он доступен администраторам — включить его вам может администратор.</p>
        <button type="button" className="nx-ghost" onClick={leave}>{embedded ? 'Закрыть' : 'Вернуться в «Ещё»'}</button>
      </div>
    );
  }
  if (!threads) {
    return <div className="ncore ncore-loading">{error ? <p className="ncore-error" role="alert">{error}</p> : <Spinner size={24} label="Загружаю" />}</div>;
  }
  const showList = !narrow || listOpen;
  const showChat = !narrow || !listOpen;
  return (
    <div className="ncore" data-narrow={narrow || undefined}>
      {showList && <ThreadList activeId={threadId} onSelect={select} onBack={leave} embedded={embedded} onExpand={embedded ? () => expand(threadId) : undefined} />}
      {showChat && <Conversation key={threadId || 'new'} threadId={threadId} target={target} onSelect={select} narrow={narrow} onList={() => setListOpen(true)} onExpand={embedded ? () => expand(threadId) : undefined} />}
    </div>
  );
}

// ── Список чатов ─────────────────────────────────────────────────────────────

function ThreadList({ activeId, onSelect, onBack, embedded, onExpand }: { activeId: string | null; onSelect: (id: string | null) => void; onBack: () => void; embedded: boolean; onExpand?: () => void }) {
  const threads = useCore((s) => s.threads) ?? [];
  const agents = useCore((s) => s.catalog?.agents) ?? [];
  const archived = useCore((s) => s.archived);
  const [usage, setUsage] = useState<CoreUsageRow[] | null>(null);
  const refreshUsageAt = threads.reduce((last, t) => t.updatedAt > last ? t.updatedAt : last, '');
  useEffect(() => {
    let active = true;
    void coreApi.usage(0).then((result) => { if (active) setUsage(result.usage); }).catch(() => { if (active) setUsage(null); });
    return () => { active = false; };
  }, [refreshUsageAt]);
  const connectedUsage = agents.map((agent) => ({ agent, row: usage?.find((row) => row.provider === agent.id) }));
  const allTokens = connectedUsage.reduce((sum, { row }) => sum + (row?.inputTokens || 0) + (row?.outputTokens || 0), 0);
  const [showArchive, setShowArchive] = useState(false);
  const [query, setQuery] = useState('');
  // Расход — сводка, а не рабочий блок: по умолчанию свёрнут, чтобы список чатов начинался выше.
  // Открыл один раз — запомнили на этом устройстве: кто следит за расходом, не должен раскрывать его каждый раз.
  const [usageOpen, setUsageOpen] = useState(() => { try { return localStorage.getItem('nx:core:usage-open') === '1'; } catch { return false; } });
  const toggleUsage = () => setUsageOpen((open) => {
    const next = !open;
    try { localStorage.setItem('nx:core:usage-open', next ? '1' : '0'); } catch { /* приватное окно — не запомним */ }
    return next;
  });
  useEffect(() => { if (showArchive && !archived) void loadArchived(); }, [showArchive, archived]);
  const list = (showArchive ? archived ?? [] : threads).filter((t) => !query.trim() || t.title.toLowerCase().includes(query.trim().toLowerCase()));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const groups = new Map<string, CoreThread[]>();
  for (const thread of list) {
    const age = Math.floor((today.getTime() - new Date(thread.updatedAt).setHours(0, 0, 0, 0)) / 86_400_000);
    const label = age <= 0 ? 'Сегодня' : age === 1 ? 'Вчера' : age < 7 ? 'За 7 дней' : age < 30 ? 'За 30 дней' : 'Раньше';
    groups.set(label, [...(groups.get(label) ?? []), thread]);
  }

  // Пока человек не отправил сообщение, новая тема — только экран ввода: пустые чаты не захламляют историю.
  function newChat() { onSelect(null); }

  return (
    <aside className="ncore-list" aria-label="Чаты Ядра">
      <header className="ncore-list-head">
        {!embedded && <button type="button" className="nx-icon-btn ncore-back" onClick={onBack} aria-label="Назад в «Ещё»"><ChevronLeft size={20} /></button>}
        <span className="ncore-brand"><CoreContour size={20} /> Ядро</span>
        {onExpand && <button type="button" className="nx-icon-btn" onClick={onExpand} aria-label="Открыть Ядро на весь экран" title="Открыть на весь экран"><Maximize2 size={17} /></button>}
        {embedded && <button type="button" className="nx-icon-btn" onClick={onBack} aria-label="Закрыть Ядро" title="Закрыть"><X size={18} /></button>}
      </header>
      <button type="button" className="ncore-new" onClick={newChat}><MessageSquarePlus size={17} aria-hidden="true" /><span>Новый чат</span></button>
      {!!agents.length && (
        <section className="ncore-usage" data-open={usageOpen || undefined}>
          <button type="button" className="ncore-usage-toggle" aria-expanded={usageOpen} aria-controls="ncore-usage-body"
            onClick={toggleUsage} title={usageOpen ? 'Свернуть расход агентов' : 'Показать расход агентов'}>
            <b>Расход агентов</b>
            <span className="ncore-usage-period">За всё время</span>
            <ChevronDown size={14} className="ncore-usage-chevron" aria-hidden="true" />
          </button>
          {usageOpen && (
            <div className="ncore-usage-body" id="ncore-usage-body">
              <div className="ncore-usage-overview-total"><strong>{usage ? formatTokens(allTokens) : '—'} <small>токенов</small></strong></div>
              <div className="ncore-usage-overview-agents">
                {connectedUsage.map(({ agent, row }) => <div key={agent.id} className="ncore-usage-overview-agent">
                  <span><BrandMark id={agent.id} size={14} />{agent.name}</span>
                  <strong>{usage ? formatTokens((row?.inputTokens || 0) + (row?.outputTokens || 0)) : '—'}</strong>
                  {agent.how === 'login' ? <small>Подписка</small> : !!row?.costUsd && <small>≈ ${row.costUsd.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}</small>}
                </div>)}
              </div>
            </div>
          )}
        </section>
      )}
      <label className="nx-field ncore-search" data-variant="filter">
        <SearchIcon size={14} aria-hidden="true" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Найти чат" aria-label="Найти чат по названию" />
      </label>
      <nav className="nx-segment ncore-tabs" aria-label="Какие чаты">
        <button type="button" aria-pressed={!showArchive} onClick={() => setShowArchive(false)}>Чаты</button>
        <button type="button" aria-pressed={showArchive} onClick={() => setShowArchive(true)}>Архив</button>
      </nav>
      <div className="ncore-threads nx-scroll-y">
        {showArchive && !archived && <div className="ncore-loading"><Spinner size={18} label="Загружаю" /></div>}
        {[...groups].map(([label, items]) => (
          <div className="ncore-thread-group" key={label}>
            <div className="ncore-thread-group-label">{label}</div>
            {items.map((t) => (
              <button key={t.id} type="button" className="ncore-thread" aria-current={t.id === activeId || undefined} onClick={() => onSelect(t.id)}>
                <span className="ncore-thread-top">
                  <b>{t.title}</b>
                  {t.working ? <img className="ncore-thread-spinner" src="/shar-agent-pulse.svg" alt="Агент отвечает" title="Агент отвечает" draggable={false} /> : <time>{formatListTime(t.updatedAt)}</time>}
                </span>
                <span className="ncore-thread-sub">
                  {t.lastText ? `${t.lastRole === 'user' ? 'Вы: ' : ''}${t.lastText}` : 'Пока без сообщений'}
                </span>
              </button>
            ))}
          </div>
        ))}
        {!list.length && (showArchive ? archived : true) && (
          <p className="ncore-list-empty">{query ? 'Ничего не нашлось' : showArchive ? 'В архиве пусто' : 'Чатов пока нет — начните новый'}</p>
        )}
      </div>
    </aside>
  );
}

// ── Переписка ────────────────────────────────────────────────────────────────

/** С чего начать — на пустом экране чата. Щелчок отправляет сразу. */
const STARTERS = [
  'Что у меня сегодня — встречи и задачи?',
  'Какие задачи горят на этой неделе?',
  'Разбери документ, который у меня открыт, и предложи правки',
  'Найди в «Файлах» последний прайс и перескажи коротко',
];

const HELP = [
  '«Ядро» — ваш агент в Шаре: документы, таблицы, задачи, календарь, файлы. Агента подключают в Настройки → Ядро.',
  'Агент видит, что у вас открыто, — плашки над полем ввода; лишнее зачеркните щелчком. Он запоминает, как вы работаете, и пишет себе навыки.',
  'Команды: /new — новый чат, /rename Название — переименовать, /archive — в архив, /compact — сжать длинный разговор, /help — эта подсказка.',
  'Ответ агента — правой кнопкой: переслать в чат, скопировать, ответить.',
  'Enter — отправить, Shift+Enter — новая строка, ↑ в пустом поле — прошлое сообщение. Файл можно перетащить в переписку или вставить из буфера.',
].join('\n');

function Conversation({ threadId, target, onSelect, narrow, onList, onExpand }: { threadId: string | null; target: PanelTarget | null; onSelect: (id: string | null) => void; narrow: boolean; onList: () => void; onExpand?: () => void }) {
  const catalog = useCore((s) => s.catalog);
  const meName = useChatStore((s) => (s.me?.name || s.me?.username || '').trim());
  const firstName = meName.split(/\s+/)[0] || '';
  const hour = new Date().getHours();
  const hello = hour < 5 ? 'Доброй ночи' : hour < 12 ? 'Доброе утро' : hour < 18 ? 'Добрый день' : 'Добрый вечер';
  const greeting = firstName ? `${hello}, ${firstName}` : hello;
  // Лимиты подписок обновляются сами, пока Ядро открыто: раз в 5 минут спрашиваем Claude, GPT и Kimi их же запросом
  // /usage (нода, без траты лимита). Ответ приходит событием core_account — шапка перерисуется сама.
  const limitAgentsKey = (catalog?.agents ?? []).filter((a) => a.online && LIMIT_PROVIDERS.includes(a.id as ProviderId)).map((a) => a.id).join(',');
  useEffect(() => {
    if (!limitAgentsKey) return undefined;
    const ask = () => {
      if (document.visibilityState !== 'visible') return;
      for (const id of limitAgentsKey.split(',')) {
        if (Date.now() - (limitsAskedAt.get(id) ?? 0) < LIMITS_EVERY_MS) continue;
        limitsAskedAt.set(id, Date.now());
        void coreApi.checkLimits(id as ProviderId).catch(() => undefined);
      }
    };
    ask();
    const timer = window.setInterval(ask, 60_000);
    return () => window.clearInterval(timer);
  }, [limitAgentsKey]);
  const thread = useCore((s) => [...(s.threads ?? []), ...(s.archived ?? [])].find((t) => t.id === threadId) ?? null);
  const log = useCore((s) => (threadId ? s.logs[threadId] : undefined));
  const messages = log?.messages ?? EMPTY;
  const [replyTo, setReplyTo] = useState<CoreMessage | null>(null);
  const [forwarding, setForwarding] = useState<CoreMessage | null>(null);
  const [headMenu, setHeadMenu] = useState<MenuAnchor | null>(null);
  const [showStats, setShowStats] = useState(false);
  const statsId = useId();
  const statsButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!showStats) return undefined;
    const dismissOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!statsButton.current?.contains(event.target) && !document.getElementById(statsId)?.contains(event.target)) setShowStats(false);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.getElementById(statsId)?.contains(document.activeElement)) statsButton.current?.focus({ preventScroll: true });
      setShowStats(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [showStats, statsId]);
  const [renaming, setRenaming] = useState(false);
  const [dropping, setDropping] = useState<'cloud' | 'office' | 'device' | null>(null);
  const [farFromBottom, setFarFromBottom] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  /** Выбранные в поле ввода агент и модель («claude:claude-opus-4-5») — по ним шапка показывает использование. */
  const [selected, setSelected] = useState('');
  const atBottom = useRef(true);

  useEffect(() => { if (threadId) void loadMessages(threadId); }, [threadId]);
  // Неизвестный чат в адресе (удалён, чужой) — назад к списку.
  useEffect(() => {
    if (threadId && !thread && useCore.getState().threads && !useCore.getState().archived) void loadArchived();
  }, [threadId, thread]);

  // Окно ленты: на экране — последние сообщения, выше — дорисовываются по мере прокрутки (длинный разговор не тормозит).
  const [windowSize, setWindowSize] = useState(WINDOW);
  // При смене чата Conversation монтируется с новым key, повторно сбрасывать окно не нужно.
  const shown = messages.length > windowSize ? messages.slice(messages.length - windowSize) : messages;

  // Якорь прокрутки — как в чатах Шара. Внизу — держимся низа (ответ печатается, панель меняет ширину, догрузилась
  // картинка). Читаем выше — то сообщение, что было у верха окна, остаётся на том же месте при любой перестройке.
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const toBottom = useCallback(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; }, []);
  const updateJump = useCallback((el: HTMLElement) => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFarFromBottom(gap > Math.max(80, Math.min(300, el.clientHeight * .65)));
  }, []);
  const restore = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    if (atBottom.current) { toBottom(); return; }
    const saved = anchor.current;
    const row = saved && el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(saved.id)}"]`);
    if (saved && row) el.scrollTop = row.offsetTop - saved.offset;
  }, [toBottom]);
  const remember = () => {
    const el = scroller.current;
    if (!el) return;
    const rows = el.querySelectorAll<HTMLElement>('[data-msg-id]');
    for (const row of rows) {
      if (row.offsetTop + row.offsetHeight > el.scrollTop) { anchor.current = { id: row.dataset.msgId!, offset: row.offsetTop - el.scrollTop }; return; }
    }
  };

  useLayoutEffect(() => { restore(); }, [shown, restore]);
  // Высота содержимого (печать ответа, картинки, ширина панели) и самого окна ленты (поле ввода растёт) — без рывков.
  useEffect(() => {
    const el = scroller.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return undefined;
    // Ответ может вырасти на целый экран, пока человек читает выше и не прокручивает ленту.
    const ro = new ResizeObserver(() => { restore(); updateJump(el); });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [restore, threadId, updateJump]);

  const search = useRef<{ target: PanelTarget; cursor?: string; refreshed?: boolean } | null>(null);
  const highlight = useRef<{ row: HTMLElement; timer: number } | null>(null);
  useEffect(() => () => { if (highlight.current) window.clearTimeout(highlight.current.timer); }, []);

  useLayoutEffect(() => {
    if (!target || !threadId) return;
    if (search.current?.target !== target) search.current = { target, refreshed: !log?.loaded };
    if (!log?.loaded || log.loadingOlder) return;
    const request = search.current;
    let index = messages.findIndex((message) => message.id === target.messageId);
    if (index < 0 && target.fallbackId) index = messages.findIndex((message) => message.id === target.fallbackId);
    if (index < 0) {
      // После повторного открытия панели в кеше может не быть последнего ответа.
      if (!request.refreshed) {
        request.refreshed = true;
        void loadMessages(threadId, true).then(() => {
          if (useCorePanel.getState().target === target && useCore.getState().logs[threadId] === log) {
            finishPanelJump(target);
            showToast('Не удалось загрузить сообщение', 'error');
          }
        });
        return;
      }
      const cursor = messages[0]?.createdAt;
      if (log.hasMore && cursor && request.cursor !== cursor) {
        request.cursor = cursor;
        void loadOlder(threadId);
        return;
      }
      finishPanelJump(target);
      showToast('Не удалось найти сообщение этой версии', 'info');
      return;
    }
    const needed = messages.length - index;
    if (needed > windowSize) {
      setWindowSize(needed + WINDOW_STEP);
      return;
    }
    const el = scroller.current;
    const row = el?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messages[index].id)}"]`);
    if (!el || !row) return;
    const offset = Math.max(12, Math.round((el.clientHeight - row.offsetHeight) / 2));
    atBottom.current = false;
    anchor.current = { id: messages[index].id, offset };
    el.scrollTop = row.offsetTop - offset;
    if (highlight.current) {
      window.clearTimeout(highlight.current.timer);
      delete highlight.current.row.dataset.flash;
    }
    row.dataset.flash = '';
    highlight.current = { row, timer: window.setTimeout(() => { delete row.dataset.flash; }, 2200) };
    finishPanelJump(target);
  }, [target, threadId, log, messages, windowSize]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    atBottom.current = gap < 80;
    updateJump(el);
    remember();
    if (el.scrollTop < 200) {
      if (shown.length < messages.length) setWindowSize((n) => n + WINDOW_STEP);
      else if (threadId && log?.hasMore && !log.loadingOlder) void loadOlder(threadId);
    }
  };

  const history = useMemo(() => messages.filter((m) => m.role === 'user' && m.body).map((m) => m.body).reverse().slice(0, 30), [messages]);

  async function ensureThread(): Promise<string | null> {
    if (threadId) return threadId;
    try {
      const created = await createThread();
      onSelect(created.id);
      return created.id;
    } catch (cause) {
      showToast(cause instanceof Error ? cause.message : 'Не удалось создать чат', 'error');
      return null;
    }
  }

  async function send(text: string, attachments: Array<{ name: string; key: string; size: number; type: string }>, options: SendOptions) {
    const id = await ensureThread();
    if (!id) return false;
    atBottom.current = true;
    const quoted = replyTo;
    setReplyTo(null);
    return sendMessage(id, {
      id: crypto.randomUUID().replace(/-/g, ''), body: text, replyTo: quoted?.id, attachments,
      effort: options.effort || undefined, plan: options.plan || undefined, model: options.model || undefined, context: options.context,
      forwarded: options.forwarded.length ? options.forwarded : undefined,
    }, {
      forwarded: options.forwarded.length ? options.forwarded : undefined,
      attachments: attachments.map((a) => ({ ...a, url: '' })),
      replyTo: quoted ? { id: quoted.id, actor: quoted.role === 'agent' ? quoted.actor : '', text: quoted.body.slice(0, 300) } : undefined,
    });
  }

  function systemNote(text: string) {
    if (!threadId) return;
    upsertMessage({ id: `local-${Date.now()}`, threadId, role: 'system', actor: '', body: text, props: {}, status: 'done', createdAt: new Date().toISOString() });
  }

  function onCommand(cmd: string, arg: string): boolean {
    const known = COMMANDS.some((c) => c.cmd === cmd);
    if (!known) return false;
    if (cmd === '/new') { onSelect(null); return true; }
    if (cmd === '/help') { if (threadId) systemNote(HELP); else showToast(HELP, 'info'); return true; }
    if (cmd === '/rename') {
      if (!threadId) return true;
      if (arg) void patchThread(threadId, { title: arg }); else setRenaming(true);
      return true;
    }
    if (cmd === '/archive') { if (threadId) void patchThread(threadId, { archived: true }).then(() => onSelect(null)); return true; }
    return false; // /compact обрабатывает сервер
  }

  const handlers = useMemo<MessageHandlers>(() => ({
    reply: (m) => { setReplyTo(m); composer.current?.focus(); },
    answer: (m, value) => { atBottom.current = true; coreApi.answer(m.id, value).then(upsertMessage).catch((cause) => showToast(cause instanceof Error ? cause.message : 'Не получилось', 'error')); },
    cancel: async (m) => {
      try { upsertMessage(await coreApi.cancel(m.id)); }
      catch (cause) { showToast(cause instanceof Error ? cause.message : 'Не удалось остановить ответ', 'error'); }
    },
    retry: (m) => retryMessage(m.id),
    forward: (m) => { if (!insertIntoOpenChat(m.body)) setForwarding(m); },
    jump: (id) => {
      const row = scroller.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
      if (!row) { showToast('Это сообщение выше — прокрутите историю', 'info'); return; }
      row.scrollIntoView({ block: 'center', behavior: reduced() ? 'instant' : 'smooth' });
      row.dataset.flash = '';
      window.setTimeout(() => { delete row.dataset.flash; }, 1400);
    },
  }), []);

  const selectedAgent = catalog?.agents.find((a) => a.id === selected.split(':')[0]);
  const shownAgent = selectedAgent ?? catalog?.agents.find((a) => a.id === thread?.peer) ?? (thread ? undefined : catalog?.agents[0]);
  const selectedModel = selected.includes(':') ? selected.slice(selected.indexOf(':') + 1) : selectedAgent?.model || '';
  const shownModel = selectedAgent ? selectedModel : [...messages].reverse().find((m) => m.role === 'agent' && m.props.model)?.props.model || shownAgent?.model;
  const shownLimits = limitsForModel(shownAgent?.limits, shownModel);
  const shownUsage = thread?.usage;
  const limitTarget = shownAgent && LIMIT_PROVIDERS.includes(shownAgent.id as ProviderId) ? shownAgent : null;
  // Контекст — по последнему ответу выбранного агента, а не по последнему ответу чата вообще: иначе при
  // переключении на DeepSeek панель показывала окно GPT (258k) и его токены.
  const contextAgent = shownAgent?.id;
  const workMessages = messages.filter((m) => m.role === 'agent' && !!m.props.work);
  const lastWorkMessage = contextAgent
    ? workMessages.findLast((m) => (m.props.provider || '') === contextAgent)
    : workMessages.at(-1);
  // Запасной thread.lastWork — только когда в загруженной истории вообще нет работ: иначе в нём может лежать
  // ответ другого агента, и DeepSeek снова покажет чужое окно.
  const fallbackWork = workMessages.length === 0 && thread?.peer === contextAgent ? thread?.lastWork : undefined;
  const context = contextUsage(lastWorkMessage?.props.work ?? fallbackWork,
    contextAgent === 'deepseek' ? shownModel : undefined);
  const { share, percent: contextPercent } = context;
  const contextLabel = contextPercent === null ? 'Контекст: пока нет данных. Статистика чата' : `Контекст: ${contextPercent}. Статистика чата`;

  function dropCloud(raw: string) {
    try {
      const payload = JSON.parse(raw) as { kind?: string; id?: string; name?: string; items?: Array<{ kind?: string; id?: string; name?: string }> };
      const list = Array.isArray(payload.items) ? payload.items : [payload];
      const valid = list.filter((item) => (item.kind === 'file' || item.kind === 'folder') && typeof item.id === 'string' && item.id.length > 0 && item.id.length < 128);
      const allowed = valid.filter((item) => !isHiddenFromAgent(item.kind === 'folder' ? 'cloud_folder' : 'file', item.id!));
      if (!allowed.length) { showToast('Эти материалы скрыты от агента или недоступны', 'info'); return; }
      const existing = new Set(useAgentBridge.getState().attached.map((item) => item.url));
      const seen = new Set(existing);
      const unique = allowed.filter((item) => {
        const url = item.kind === 'folder' ? links.folder(item.id!) : links.file(item.id!);
        if (seen.has(url)) return false;
        seen.add(url);
        return true;
      });
      const room = Math.max(0, 10 - existing.size);
      if (!room) { showToast('В сообщении уже 10 материалов — уберите один, чтобы добавить новый', 'info'); return; }
      attachToAgent(unique.slice(0, room).map((item) => ({ kind: item.kind!, id: item.id!, title: typeof item.name === 'string' && item.name ? item.name.slice(0, 255) : (item.kind === 'folder' ? 'Папка' : 'Файл'),
        url: item.kind === 'folder' ? links.folder(item.id!) : links.file(item.id!) })));
      if (unique.length > room) showToast(`Добавлены первые ${room} материалов`, 'info');
      else if (allowed.length < valid.length) showToast('Скрытые от агента материалы пропущены', 'info');
      composer.current?.focus();
    } catch { showToast('Не удалось добавить материалы из Облака', 'error'); }
  }

  function dropOffice(raw: string) {
    try {
      const item = JSON.parse(raw) as { kind?: string; id?: string; title?: string };
      if (!['folder', 'note', 'document', 'table', 'presentation'].includes(item.kind || '') || typeof item.id !== 'string' || !item.id || item.id.length >= 128) throw new Error('invalid office item');
      if (isHiddenFromAgent(item.kind === 'folder' ? 'office_folder' : 'office_item', item.id)) { showToast('Этот материал скрыт от агента', 'info'); return; }
      const url = item.kind === 'folder' ? `${links.office()}?folder=${encodeURIComponent(item.id)}` : links.office(item.kind, item.id);
      const existing = useAgentBridge.getState().attached;
      if (existing.length >= 10 && !existing.some((a) => a.url === url)) { showToast('В сообщении уже 10 материалов — уберите один, чтобы добавить новый', 'info'); return; }
      attachToAgent([{ kind: item.kind!, id: item.id, title: typeof item.title === 'string' && item.title ? item.title.slice(0, 255) : 'Материал Офиса', url }]);
      composer.current?.focus();
    } catch { showToast('Не удалось добавить материал из Офиса', 'error'); }
  }

  let lastDay = 0;
  return (
    <section
      className="ncore-chat"
      data-dropping={dropping || undefined}
      onDragOver={(e) => {
        const cloud = e.dataTransfer.types.includes(CLOUD_DRAG_TYPE);
        const office = e.dataTransfer.types.includes(OFFICE_DRAG_TYPE);
        if (!cloud && !office && !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDropping(cloud ? 'cloud' : office ? 'office' : 'device');
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(null); }}
      onDrop={(e) => {
        const cloud = e.dataTransfer.getData(CLOUD_DRAG_TYPE);
        const office = e.dataTransfer.getData(OFFICE_DRAG_TYPE);
        if (!cloud && !office && !e.dataTransfer.files.length) return;
        e.preventDefault();
        setDropping(null);
        if (cloud) dropCloud(cloud);
        else if (office) dropOffice(office);
        else composer.current?.addFiles([...e.dataTransfer.files]);
      }}
    >
      <header className="ncore-chat-head">
        {narrow && <button type="button" className="nx-icon-btn" onClick={onList} aria-label="Все чаты" title="Все чаты"><ChevronLeft size={20} /></button>}
        {shownAgent && <span className="ncore-chat-mark" aria-hidden="true"><BrandMark id={shownAgent.id} size={20} /></span>}
        {renaming && thread ? (
          <input className="ncore-rename" autoFocus defaultValue={thread.title} maxLength={120} aria-label="Название чата"
            onBlur={(e) => { const v = e.currentTarget.value.trim(); setRenaming(false); if (v && v !== thread.title) void patchThread(thread.id, { title: v }); }}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { e.currentTarget.value = thread.title; e.currentTarget.blur(); } }} />
        ) : (
          <button type="button" className="ncore-chat-title" onDoubleClick={() => thread && setRenaming(true)} title={thread ? 'Двойной щелчок — переименовать' : undefined}>
            <b>{thread?.title || 'Новый чат'}</b>
            <span>
              {shownAgent ? <>{shownAgent.name}{shownModel ? ` ${modelLabel(shownModel)}` : ''}</> : null}
              {thread ? <>{shownAgent ? ' · ' : ''}{thread.messages} {plural(thread.messages, ['сообщение', 'сообщения', 'сообщений'])}{thread.archived ? ' · в архиве' : ''}</> : null}
            </span>
          </button>
        )}
        {onExpand && !thread && <button type="button" className="nx-icon-btn ncore-expand" onClick={onExpand} aria-label="Открыть Ядро на весь экран" title="Открыть на весь экран"><Maximize2 size={17} /></button>}
        {thread && (
          <div className="ncore-chat-tools">
            <button ref={statsButton} type="button" className="ncore-meter" data-no-press="" data-heavy={share !== null && share >= 0.6 || undefined}
              aria-expanded={showStats} aria-controls={showStats ? statsId : undefined} onClick={() => setShowStats((v) => !v)}
              aria-label={contextLabel} title={contextLabel}>
              <ContextBarrel share={share} />
              <span>{contextPercent ?? '—'}</span>
            </button>
            {showStats && <ChatStats id={statsId} context={context} messages={messages} limits={shownLimits} agent={shownAgent?.name} usage={shownUsage} />}
            {shownAgent?.how === 'login' && <LimitBadges limits={shownLimits} agent={shownAgent.name} model={modelLabel(shownModel || '')} />}
            {onExpand && <button type="button" className="nx-icon-btn ncore-expand" onClick={onExpand} aria-label="Открыть Ядро на весь экран" title="Открыть на весь экран"><Maximize2 size={17} /></button>}
            <button type="button" className="nx-icon-btn ncore-head-more" aria-label="Действия с чатом" title="Переименовать, архив"
              onClick={(e) => setHeadMenu(headMenu ? null : { element: e.currentTarget, align: 'end' })}>
              <MoreHorizontal size={16} />
            </button>
            {headMenu && (
              <Menu anchor={headMenu} label="Действия с чатом" onClose={() => setHeadMenu(null)} compact>
                <MenuItem icon={<Pencil size={15} />} onSelect={() => { setHeadMenu(null); setRenaming(true); }}>Переименовать</MenuItem>
                {limitTarget && (
                  <MenuItem icon={<Hourglass size={15} />} onSelect={() => {
                    setHeadMenu(null);
                    coreApi.checkLimits(limitTarget.id as ProviderId, shownModel || '')
                      .then(() => showToast(`Спрашиваю у ${limitTarget.name}, сколько осталось, — лимиты в шапке обновятся через несколько секунд`, 'info'))
                      .catch((cause) => showToast(cause instanceof Error ? cause.message : 'Не получилось', 'error'));
                  }}>Проверить лимиты {limitTarget.name}</MenuItem>
                )}
                <MenuItem icon={thread.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                  onSelect={() => { setHeadMenu(null); void patchThread(thread.id, { archived: !thread.archived }).then(() => { if (!thread.archived) onSelect(null); }); }}>
                  {thread.archived ? 'Вернуть из архива' : 'В архив'}
                </MenuItem>
              </Menu>
            )}
          </div>
        )}
      </header>
      <div className="ncore-log nx-scroll-y" ref={scroller} onScroll={onScroll} role="log" aria-label="Сообщения">
        <div className="ncore-log-inner">
          {log?.loadingOlder && <div className="ncore-older"><Spinner size={16} label="Загружаю историю" /></div>}
          {threadId && !log?.loaded && <div className="ncore-loading"><Spinner size={22} label="Загружаю" /></div>}
          {(!threadId || (log?.loaded && !messages.length)) && (
            <div className="ncore-empty">
              <span className="ncore-empty-mark" aria-hidden="true"><CoreContour size={34} /></span>
              <h2 className="ncore-empty-title">{threadId ? 'Начните разговор' : 'С чего начнём?'}</h2>
              <h2 className="ncore-mobile-greeting">
                <span>{threadId ? 'Начните разговор' : greeting}</span>
                {!threadId && <span>Чем я могу помочь?</span>}
              </h2>
              {catalog?.agents.length ? (
                <>
                  <p className="ncore-empty-hint">Агенты могут работать с вашими документами, таблицами, задачами и файлами. Выберите тему или напишите свой запрос.</p>
                  <div className="ncore-starters">
                    {STARTERS.map((s) => <button key={s} type="button" className="ncore-starter" onClick={() => composer.current?.sendText(s)}><span>{s}</span><ArrowUpRight size={16} aria-hidden="true" /></button>)}
                  </div>
                </>
              ) : (
                <p className="ncore-empty-connect">Подключите своего агента — Gemini по ключу Google или Claude и GPT вашей подпиской — в <a href={`${paths.settings}?section=core`}>Настройки → Ядро</a>. Пока сообщения сохраняются здесь.</p>
              )}
            </div>
          )}
          {shown.map((m, i) => {
            const day = dayKey(m.createdAt);
            const sep = day !== lastDay;
            lastDay = day;
            const quote = Boolean(m.props.replyTo && shown[i - 1]?.id !== m.props.replyTo.id);
            return (
              <div key={m.id}>
                {sep && <div className="ncore-day"><span>{formatDay(m.createdAt)}</span></div>}
                <MessageItem message={m} quote={quote} h={handlers} />
              </div>
            );
          })}
        </div>
      </div>
      {farFromBottom && (
        <div className="ncore-jump-anchor">
          <button type="button" className="ncore-to-bottom" aria-label="К последним сообщениям" title="К последним сообщениям"
            onClick={() => {
              const el = scroller.current;
              atBottom.current = true;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: reduced() ? 'instant' : 'smooth' });
            }}>
            <ArrowDown size={18} />
          </button>
        </div>
      )}
      {dropping && <div className="ncore-drop" aria-hidden="true">{dropping === 'device' ? 'Отпустите, чтобы приложить файлы' : 'Отпустите, чтобы добавить в сообщение'}</div>}
      <Composer ref={composer} threadId={threadId} catalog={catalog} replyTo={replyTo} onCancelReply={() => setReplyTo(null)}
        history={history} peer={thread?.peer || ''} onSend={send} onCommand={onCommand} onSelect={setSelected} />
      {forwarding && <ForwardSheet text={forwarding.body} onClose={() => setForwarding(null)} />}
    </section>
  );
}
