import { openReminderFromText } from '@/features/calendar';
import { plainFromMarkdown } from '@/features/chat/store';
import { Component, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { lazyComponent } from '@/shared/ui/lazy';
import {
  AlertCircle, ArrowDown, ExternalLink, RotateCw,
} from 'lucide-react';
import {
  CopyIcon, DeleteIcon, EditIcon, ForwardIcon, PinIcon, PinOffIcon, ReminderIcon, ReplyIcon, SelectIcon,
} from '../messageIcons';
import { CoreContour } from '@/shared/ui/CoreIcon';
import type { Message, User } from '@/shared/types/chat';
import { Avatar } from '@/shared/ui/Avatar';
import { showToast } from '@/shared/ui/Toast';
import { attachmentUrl, formatDay, formatTime, dayKey } from '@/shared/ui/format';
import type { ViewerItem } from '@/shared/ui/ImageViewer';
import { askConfirm, Menu, MenuItem, Sheet } from '@/shared/ui/overlay';
import { isEdgeSwipeStart } from '@/shared/platform/viewport';
import { LAYOUT_QUERY } from '@/shared/layout/policy';
import {
  attachHistory, discardSend, isNotifications, loadHistorySide, loadLatest, loadOlder, locateMessage, markActiveRead, retrySend, setCompose, setSelection, toggleSelected,
  useChatStore, type ChatRow, type Msg, type Thread,
} from '../store';
import { HttpError } from '../api';
import {
  copyImage, copySelectionOr, deleteMessage, editPoll, forwardToAgentFrom, markVoiceListened, togglePin, toggleReaction, votePoll,
} from '../messageActions';
import { useAgentBridge } from '@/shared/core/agentBridge';
import ForwardSheet from '../ForwardSheet';
import { readerName } from './content';
import { MessageRow, sameSender, SenderAvatar, type RowCtx } from './MessageRow';
import { Spinner } from '@/shared/ui/Spinner';
import { ReactionPicker } from './ReactionPicker';
import { QuickReactions } from './QuickReactions';
import { motion, prepareReaction } from '../motion/chatMotion';
import { usePinnedReactions } from '../reactionPrefs';
import { BubbleFocus, focusShot, type FocusShot } from './BubbleFocus';
import { SectionGlyph } from '@/shared/ui/SectionGlyphs';

const ImageViewer = lazyComponent(() => import('@/shared/ui/ImageViewer'));
const PollCreatorModal = lazyComponent(() => import('@/features/chat/polls/PollCreatorModal'));

/**
 * Лента переписки — перенос ChatTimelineV3.
 *
 * Прокрутка: открываемся внизу (или там, где остановились в прошлый раз),
 * подгрузка истории сверху не сдвигает взгляд, новые сообщения прилипают к
 * низу, только если человек и так был внизу.
 *
 * Жесты ловятся на контейнере по data-msg-id: долгое нажатие и правый клик —
 * меню, свайп влево — время у всех сообщений, свайп вправо по сообщению — ответ.
 * Во время жеста правим CSS-переменные напрямую, без перерисовки React.
 */

const EMPTY: Thread = { ids: [], byId: {}, hasMore: false, phase: 'idle', olderLoading: false };
const NEAR_BOTTOM = 96;
const LOAD_OLDER_AT = 320;
/** Окно отрисовки. В DOM — не больше MAX сообщений вокруг того, что на экране: при входе в чат последние
 *  WINDOW (или окрестность запомненного места), у края окна дорисовываем по STEP из памяти, с другого края
 *  столько же убираем; за историей на сервер идём, только дойдя до начала загруженного. Раньше лента держала
 *  в DOM всё загруженное — в большом чате вход в него и каждый кадр прокрутки дорожали с каждой страницей. */
const WINDOW = 30;
const STEP = 50;
const MAX = 200;
/** Окно сдвигаем заранее, за столько пикселей до его края, — чтобы дорисовка успевала до того, как край виден. */
const EDGE = 1200;
type Win = { start: string | null; end: string | null };
/** Окно по индексам; null — край загруженного (у нижнего края в окно попадают и новые сообщения). */
const span = (ids: string[], from: number, to: number): Win => ({
  start: from > 0 ? ids[from] : null,
  end: to < ids.length - 1 ? ids[Math.max(0, to)] : null,
});
const LONG_PRESS_MS = 450;
const SWIPE_TIME_MAX = 56;
const SWIPE_REPLY_MAX = 64;
const SWIPE_REPLY_AT = 48;
const scrollKey = (chatId: string) => `nx:scroll:${chatId}`;

/** Где остановились в каждом чате: в памяти — для мгновенного возврата, и в
 *  sessionStorage — на случай перезагрузки вкладки. Нет записи — открываемся внизу. */
const positions = new Map<string, { id: string; offset: number }>();
function savePosition(chatId: string, pos: { id: string; offset: number } | null) {
  if (pos) positions.set(chatId, pos); else positions.delete(chatId);
  try {
    if (pos) sessionStorage.setItem(scrollKey(chatId), JSON.stringify(pos));
    else sessionStorage.removeItem(scrollKey(chatId));
  } catch { /* ignore */ }
}
function readPosition(chatId: string): { id: string; offset: number } | null {
  const mem = positions.get(chatId);
  if (mem) return mem;
  try { return JSON.parse(sessionStorage.getItem(scrollKey(chatId)) || 'null'); } catch { return null; }
}

const INTERACTIVE = 'button, a, audio, video, input, textarea, select, [role="slider"], [data-interactive]';

/** Адрес ссылки для контекстного меню: внешние — как есть, относительные — абсолютным адресом. */
function linkUrlOf(anchor: HTMLAnchorElement): string {
  const raw = (anchor.getAttribute('href') || '').trim();
  if (!raw || raw.startsWith('#')) return '';
  if (/^(https?:|mailto:|tel:)/i.test(raw)) return raw;
  if (/^www\./i.test(raw)) return `https://${raw}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
  try { return new URL(raw, window.location.origin).href; } catch { return ''; }
}

async function copyLink(url: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url);
    showToast('Ссылка скопирована', 'success');
  } catch {
    showToast('Не удалось скопировать ссылку', 'error');
  }
}

type ReadInfo = { ts: number; label: string | null };

/** Верх строки в координатах содержимого ленты (offsetTop считается от ближайшей
 *  позиционированной обёртки — дня, — а не от ленты). */
function topIn(scroller: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}

/** Первое сообщение, видимое вверху ленты, и его отступ от верха. Строки идут сверху вниз, поэтому
 *  ищем делением пополам: десяток замеров вместо замера каждой строки (в длинной переписке — сотни,
 *  и каждый заставлял браузер раскладывать скрытые дни). */
function firstVisibleRow(scroller: HTMLElement): { id: string; offset: number } | null {
  const rows = scroller.querySelectorAll<HTMLElement>('.cxm-row[data-msg-id]');
  if (!rows.length) return null;
  const top = scroller.getBoundingClientRect().top;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].getBoundingClientRect().bottom > top) hi = mid; else lo = mid + 1;
  }
  const row = rows[lo];
  return { id: row.dataset.msgId || '', offset: row.getBoundingClientRect().top - top };
}

type ScrollPosition = NonNullable<ReturnType<typeof firstVisibleRow>>;
type StableRowsProps = {
  first?: string; last?: string; start: boolean; children: ReactNode;
  scroller: () => HTMLDivElement | null; capture: () => boolean;
  restore: (position: ScrollPosition) => void;
};

/** Снимок перед коммитом React: за время подготовки нового окна пользователь мог прокрутить ленту дальше. */
class StableRows extends Component<StableRowsProps, object, ScrollPosition | null> {
  getSnapshotBeforeUpdate(previous: StableRowsProps): ScrollPosition | null {
    const { first, last, start, scroller, capture } = this.props;
    if ((first === previous.first && last === previous.last && start === previous.start) || !capture()) return null;
    const el = scroller();
    return el ? firstVisibleRow(el) : null;
  }
  componentDidUpdate(_previous: StableRowsProps, _state: object, position: ScrollPosition | null) {
    if (position) this.props.restore(position);
  }
  render() { return this.props.children; }
}

/** Отметить плашку даты, прилипшую к верху ленты (data-stuck): её прячет CSS, пока ленту не крутят.
 *  Прилипшая — та, что сдвинута со своего места в начале дня. */
function markStuckDay(scroller: HTMLElement) {
  let stuck: HTMLElement | null = null;
  for (const day of scroller.querySelectorAll<HTMLElement>('.cxm-day')) {
    const group = day.parentElement;
    if (!group) continue;
    // Плашка — первая в своём дне: на месте её верх = верх дня + её верхнее поле.
    const natural = group.getBoundingClientRect().top + (parseFloat(getComputedStyle(day).marginTop) || 0);
    const at = day.getBoundingClientRect().top;
    if (at - natural > 1) stuck = day;
    day.removeAttribute('data-stuck');
  }
  stuck?.setAttribute('data-stuck', '');
}

/** Для каждого собеседника — докуда он прочитал (время) и когда. */
function readMap(chat: ChatRow | undefined, thread: Thread, myId: string): Record<string, ReadInfo> {
  const out: Record<string, ReadInfo> = {};
  const markers = chat?.readMessagesByUser || {};
  const readAt = chat?.readAtByUser || {};
  for (const pid of (chat?.participantIds || []).map(String)) {
    if (pid === myId) continue;
    const marker = markers[pid];
    if (!marker) continue;
    const byMsg = thread.byId[marker];
    const ts = byMsg ? new Date(byMsg.createdAt).getTime() : new Date(marker).getTime();
    if (Number.isNaN(ts)) continue;
    const at = readAt[pid] ? new Date(readAt[pid]) : byMsg ? new Date(byMsg.createdAt) : new Date(ts);
    out[pid] = { ts, label: Number.isNaN(at.getTime()) ? null : formatTime(at.toISOString()) };
  }
  return out;
}

export default function Timeline({ chatId, chat, query = '', currentMatch, jumpTo: jumpRequest, onAvatar, compact = false }: {
  currentMatch?: string;
  chatId: string; compact?: boolean; chat?: ChatRow; query?: string; jumpTo?: { id: string; n: number; createdAt?: string } | null; onAvatar?: (userId: string) => void;
}) {
  const recent = useChatStore((s) => s.threads[chatId]) || EMPTY;
  const [historyView, setHistoryView] = useState(false);
  const history = historyView ? recent.history : undefined;
  const thread = useMemo(() => history ? { ...recent, ids: history.ids, hasMore: history.hasOlder,
    phase: 'ready' as const, olderLoading: history.loading?.direction === 'before' } : recent, [recent, history]);
  const me = useChatStore((s) => s.me);
  const users = useChatStore((s) => s.users);
  const agentOn = useAgentBridge((s) => s.available);
  const myId = String(me?.id ?? '');
  const isGroup = Boolean(chat?.isGroup) || (chat?.participantIds?.length ?? 0) > 2;
  const notificationsChat = Boolean(chat && isNotifications(chat));

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const opened = useRef(false);
  const prevLast = useRef<string | undefined>(undefined);
  const prevLastAt = useRef(0);
  const lastScroll = useRef(0);
  /** Ключи, уже показанные на экране; для новых — момент, до которого идёт анимация появления. */
  const seen = useRef<Set<string> | null>(null);
  const freshUntil = useRef(new Map<string, number>());
  const [jump, setJump] = useState(false);
  const [missed, setMissed] = useState(0);
  const [mobileMq, setMobile] = useState(false);
  // Раскладка телефона: узкое окно или тесно рядом со списком (ChatsScreen → compact).
  const mobile = mobileMq || compact;
  const [width, setWidth] = useState(0);
  type MessageMenu = {
    msg: Msg;
    at: { x: number; y: number };
    image: string | null;
    shot?: FocusShot | null;
    palette?: boolean;
    closing?: boolean;
  };
  const [menu, updateMenu] = useState<MessageMenu | null>(null);
  const [linkMenu, setLinkMenu] = useState<{ url: string; at: { x: number; y: number } } | null>(null);
  const setMenu = useCallback((next: MessageMenu | null) => {
    if (next) setLinkMenu(null);
    if (next || !motion.canMove()) updateMenu(next);
    else updateMenu((cur) => cur && !cur.closing ? { ...cur, closing: true } : cur);
  }, []);
  const closing = menu?.closing;
  const shot = menu?.shot;
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => updateMenu((cur) => cur?.closing ? null : cur), shot ? 210 : 185);
    return () => window.clearTimeout(timer);
  }, [closing, shot]);
  const [forwarding, setForwarding] = useState<Message[] | null>(null);
  const [pollEdit, setPollEdit] = useState<Msg | null>(null);
  const selection = useChatStore((s) => (s.selection?.chatId === chatId ? s.selection.ids : null));
  const selectedSet = useMemo(() => (selection ? new Set(selection) : null), [selection]);
  const [viewer, setViewer] = useState<{ items: ViewerItem[]; start: number } | null>(null);
  const [readersOf, setReadersOf] = useState<string | null>(null);

  const [win, setWin] = useState<Win>(() => {
    const ids = thread.ids;
    let at = -1;
    try { const saved = readPosition(chatId); at = saved ? ids.indexOf(saved.id) : -1; } catch { /* нет сохранённого места */ }
    return at >= 0 ? span(ids, at - 30, at + WINDOW) : span(ids, ids.length - WINDOW, ids.length - 1);
  });
  const range = useMemo(() => {
    const n = thread.ids.length;
    // Край окна пропал из загруженного (ленту перечитали) — встаём на последние сообщения.
    let a = win.start ? thread.ids.indexOf(win.start) : 0;
    let b = win.end ? thread.ids.indexOf(win.end) : n - 1;
    if (a < 0 || b < 0 || b < a) { a = Math.max(0, n - WINDOW); b = n - 1; }
    return { a, b, atEnd: b >= n - 1 };
  }, [thread.ids, win]);
  const shownIds = useMemo(() => (range.a === 0 && range.atEnd ? thread.ids : thread.ids.slice(range.a, range.b + 1)), [thread.ids, range]);
  const rangeRef = useRef(range);
  rangeRef.current = range;
  // Сдвиг окна уже заказан (переход ещё не отрисован) — второй не заказываем.
  const shifting = useRef(false);
  useLayoutEffect(() => { shifting.current = false; }, [win]);
  const pendingJump = useRef<{ id: string; offset?: number } | null>(null);
  const centeredJump = useRef<{ id: string; offset?: number } | null>(null);
  const jumpController = useRef<AbortController | null>(null);
  const flash = useRef<{ row: HTMLElement; id: number } | null>(null);
  /** После перерисовки окна — к низу (кнопка «вниз», своё новое сообщение при окне в истории). */
  const bottomAfter = useRef(false);

  const lastId = recent.ids.at(-1);
  const latestEnd = !history && range.atEnd;

  // Ширина колонки: размеры фото считаются от неё, а не от окна. Меряем до
  // первого кадра (layout-эффект): иначе первый кадр шёл с шириной по
  // умолчанию, затем настоящая меняла размер превью — адрес /api/thumbs
  // переключался, и фото при каждом входе в чат грузились и рисовались заново.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const mq = window.matchMedia(LAYOUT_QUERY.compact);
    const onMq = () => setMobile(mq.matches);
    onMq();
    // Та же мера, что у ResizeObserver (contentRect — без внутренних отступов).
    const cs = getComputedStyle(el);
    setWidth(Math.round((el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) / 16) * 16);
    mq.addEventListener('change', onMq);
    // Ширина входит в общие настройки строк — её смена перерисовывает все сообщения ленты. Пока тянут край
    // окна или панели, раскладку ведёт CSS, а новую ширину строки получают, когда движение остановилось:
    // иначе каждые 16px шёл полный рендер ленты, и окно не поспевало за рамкой.
    let timer = 0;
    const ro = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width / 16) * 16;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setWidth(next), 150);
    });
    ro.observe(el);
    return () => { mq.removeEventListener('change', onMq); ro.disconnect(); window.clearTimeout(timer); };
  }, []);

  const toBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Прямое присваивание scrollTop (без scrollTo behavior: instant) — Safari
    // надёжнее докручивает ленту до низа сразу после смены окна сообщений.
    el.scrollTop = el.scrollHeight;
    lastScroll.current = el.scrollTop;
  }, []);

  const placeRow = useCallback(({ id, offset }: { id: string; offset?: number }) => {
    const el = scrollRef.current;
    const row = el?.querySelector<HTMLElement>(`.cxm-row[data-msg-id="${CSS.escape(id)}"]`);
    if (!el || !row) return null;
    const css = offset === undefined ? getComputedStyle(el) : null;
    const above = css ? parseFloat(css.getPropertyValue('--header-h')) || 0 : 0;
    const below = css ? parseFloat(css.getPropertyValue('--composer-h')) || 0 : 0;
    const inset = offset ?? Math.max(above, (el.clientHeight + above - below - row.offsetHeight) / 2);
    const top = topIn(el, row) - inset;
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTo({ top, behavior: 'instant' });
    lastScroll.current = el.scrollTop;
    return row;
  }, []);

  const toLatest = useCallback(() => {
    jumpController.current?.abort();
    pendingJump.current = null;
    centeredJump.current = null;
    const ids = useChatStore.getState().threads[chatId]?.ids || [];
    bottomAfter.current = true;
    setHistoryView(false);
    setWin(span(ids, ids.length - WINDOW, ids.length - 1));
  }, [chatId]);

  // ── Позиция прокрутки — до отрисовки кадра, чтобы не было прыжка ─────────
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingJump.current) {
      const request = pendingJump.current;
      const row = placeRow(request);
      if (!row) return;
      pendingJump.current = null;
      centeredJump.current = request;
      opened.current = true;
      seen.current ??= new Set(recent.ids.map((id) => recent.byId[id]._key));
      if (flash.current) {
        window.clearTimeout(flash.current.id);
        delete flash.current.row.dataset.flash;
      }
      if (request.offset === undefined) {
        row.dataset.flash = 'true';
        flash.current = { row, id: window.setTimeout(() => { delete row.dataset.flash; flash.current = null; }, 1400) };
      }
      atBottom.current = latestEnd && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
      setJump(!atBottom.current);
      const position = firstVisibleRow(el);
      if (position) savePosition(chatId, atBottom.current ? null : position);
    } else if (bottomAfter.current) {
      bottomAfter.current = false;
      atBottom.current = true;
      setJump(false);
      setMissed(0);
      toBottom();
      // Safari после подмены окна истории может отыграть якорение прокрутки
      // обратно на старую позицию — докручиваем ещё раз после раскладки кадра.
      requestAnimationFrame(() => { if (atBottom.current) toBottom(); });
      markActiveRead();
      savePosition(chatId, null);
    } else if (!opened.current && thread.ids.length) {
      opened.current = true;
      let restored = false;
      try {
        const saved = readPosition(chatId);
        const anchor = saved && el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(saved.id)}"]`);
        if (saved && anchor) {
          el.scrollTop = topIn(el, anchor) - saved.offset;
          lastScroll.current = el.scrollTop;
          restored = true;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
          setJump(!atBottom.current);
        }
      } catch { /* нет сохранённого места — открываемся внизу */ }
      if (!restored) toBottom();
      seen.current = new Set(thread.ids.map((id) => thread.byId[id]._key));
    } else if (lastId && lastId !== prevLast.current && prevLast.current) {
      const last = recent.byId[lastId];
      const mineNew = last && String(last.authorId) === myId;
      const ids = recent.ids;
      const prevAt = prevLast.current ? ids.indexOf(prevLast.current) : -1;
      const lastAt = last ? Date.parse(last.createdAt) || 0 : 0;
      // Если прошлого последнего сообщения уже нет в ленте и новое не новее его — это удаление, а не приход.
      const removed = prevAt < 0 && prevLastAt.current > 0 && lastAt > 0 && lastAt <= prevLastAt.current;
      const added = removed ? 0 : prevAt >= 0 ? ids.length - 1 - prevAt : 1;
      if (added > 0) {
        if (!latestEnd || centeredJump.current) {
          // Окно в истории: своё сообщение — переносимся к низу, чужое — только счётчик на кнопке «вниз».
          if (mineNew) { setJump(false); setMissed(0); toLatest(); }
          else { setJump(true); setMissed((n) => n + added); }
        } else if (atBottom.current || mineNew) {
          // Смотрим последние сообщения — остаёмся внизу; своё сообщение тоже показываем.
          setJump(false);
          setMissed(0);
          toBottom();
        } else {
          // Читаем выше: входящее сообщение не двигает ленту, только стрелка с числом новых.
          setJump(true);
          setMissed((n) => n + added);
        }
      } else if (latestEnd && atBottom.current) {
        // Последнее сообщение удалили, новых нет — просто держимся низа.
        toBottom();
      }
    }
    prevLast.current = lastId;
    prevLastAt.current = lastId && recent.byId[lastId] ? Date.parse(recent.byId[lastId].createdAt) || 0 : 0;
  }, [lastId, thread, recent, myId, chatId, toBottom, toLatest, placeRow, shownIds, latestEnd]);

  // Фото догружаются и меняют высоту — если были внизу, остаёмся внизу.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const ro = new ResizeObserver(() => {
      if (centeredJump.current) placeRow(centeredJump.current);
      else if (atBottom.current) toBottom();
    });
    // border-box: место под композер — это нижний отступ ленты, его рост
    // тоже должен докручивать ленту вниз.
    ro.observe(list, { box: 'border-box' });
    return () => ro.disconnect();
  }, [toBottom, placeRow]);

  // Клавиатура (и поворот, и панель эмодзи) меняют высоту самого окна ленты, а
  // не её содержимого — наблюдатель выше этого не видит. Лента становилась ниже
  // при том же scrollTop, и низ последнего сообщения уходил под поле ввода.
  // Были внизу — остаёмся внизу; читали выше — то, что было у нижнего края,
  // остаётся у нижнего края (как в iMessage).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    let prev = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight;
      const delta = prev - h;
      prev = h;
      if (!delta) return;
      if (centeredJump.current) placeRow(centeredJump.current);
      else if (atBottom.current) toBottom();
      else { el.scrollTop += delta; lastScroll.current = el.scrollTop; }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [toBottom, placeRow]);

  // Уйти «с низа» может только сам человек. Сдвиги прокрутки от догрузки фото,
  // истории и якорения браузера не должны снимать прилипание к последнему
  // сообщению — иначе лента переставала держаться внизу, а при подгрузке
  // истории «кидала» вверх.
  const userScrollAt = useRef(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const mark = () => {
      userScrollAt.current = Date.now();
      centeredJump.current = null;
      jumpController.current?.abort();
    };
    const onKey = (e: KeyboardEvent) => {
      if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key)) mark();
    };
    el.addEventListener('wheel', mark, { passive: true });
    el.addEventListener('touchstart', mark, { passive: true });
    el.addEventListener('touchmove', mark, { passive: true });
    // Клик/перетаскивание в том числе по полосе прокрутки — это действие человека,
    // а не программный сдвиг ленты; без этого «прилипание» к низу не отпускало.
    el.addEventListener('pointerdown', mark);
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('wheel', mark);
      el.removeEventListener('touchstart', mark);
      el.removeEventListener('touchmove', mark);
      el.removeEventListener('pointerdown', mark);
      el.removeEventListener('keydown', onKey);
    };
  }, []);

  // Позиция запоминается после каждой остановки прокрутки: при размонтировании
  // ленты сохранять уже поздно — React к тому времени отцепил ссылку на неё.
  const saveTimer = useRef(0);
  const scrollingTimer = useRef(0);
  const rememberPosition = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (atBottom.current) { savePosition(chatId, null); return; }
    const first = firstVisibleRow(el);
    if (first) savePosition(chatId, first);
  }, [chatId]);

  useEffect(() => () => {
    window.clearTimeout(saveTimer.current);
    window.clearTimeout(scrollingTimer.current);
    if (flash.current) window.clearTimeout(flash.current.id);
    jumpController.current?.abort();
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Пока ленту крутят, прилипшая дата видна (CSS по data-scrolling); через секунду покоя гаснет.
    // Атрибут ставим один раз за прокрутку, а не на каждое событие.
    if (!('scrolling' in el.dataset)) el.dataset.scrolling = '';
    window.clearTimeout(scrollingTimer.current);
    scrollingTimer.current = window.setTimeout(() => { markStuckDay(el); delete el.dataset.scrolling; }, 1000);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(rememberPosition, 150);
    const r = rangeRef.current;
    const delta = el.scrollTop - lastScroll.current;
    lastScroll.current = el.scrollTop;
    if (Math.abs(delta) < 1 || pendingJump.current || bottomAfter.current || centeredJump.current) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const byUser = Date.now() - userScrollAt.current < 600;
    // Прокрутил вверх хотя бы на пиксель — уже не «внизу»: новые сообщения не должны
    // дёргать ленту вниз, даже пока до конца меньше NEAR_BOTTOM.
    const detachedUp = byUser && delta < 0 && distance > 1;
    const bottom = !history && r.atEnd && distance < NEAR_BOTTOM && !detachedUp;
    if (bottom !== atBottom.current && (bottom || byUser)) {
      atBottom.current = bottom;
      setJump(!bottom);
      if (bottom) { setMissed(0); markActiveRead(); }
    }
    const ids = thread.ids;
    // У края окна сначала дорисовываем уже загруженное из памяти. Снимок видимой строки делается перед коммитом.
    // Дорисовка — переходом React: рендер режется на куски и не держит прокрутку одной длинной задачей.
    if (delta < 0 && el.scrollTop < EDGE && r.a > 0 && !shifting.current) {
      shifting.current = true;
      const from = r.a - STEP;
      startTransition(() => setWin(span(ids, from, Math.min(r.b, Math.max(from, 0) + MAX - 1))));
      return;
    }
    const nearEnd = el.scrollHeight - el.scrollTop - el.clientHeight < EDGE;
    if (delta > 0 && !r.atEnd && nearEnd && !shifting.current) {
      shifting.current = true;
      const to = r.b + STEP;
      startTransition(() => setWin(span(ids, Math.max(r.a, to - MAX + 1), to)));
      return;
    }
    if (delta < 0 && r.a === 0 && el.scrollTop < LOAD_OLDER_AT && thread.hasMore && thread.phase === 'ready') {
      if (history) void loadHistorySide(chatId, 'before');
      else void loadOlder(chatId);
    }
    if (delta > 0 && history?.hasNewer && r.atEnd && nearEnd) void loadHistorySide(chatId, 'after');
    if (delta > 0 && history && !history.hasNewer && r.atEnd && !history.loading && el.scrollHeight - el.scrollTop - el.clientHeight < 2) toLatest();
  }, [chatId, rememberPosition, history, thread, toLatest]);

  const jumpTo = useCallback((messageId: string, offset?: number, createdAt?: string) => {
    jumpController.current?.abort();
    const controller = new AbortController();
    jumpController.current = controller;
    centeredJump.current = null;
    const slow = offset === undefined ? window.setTimeout(() => {
      if (!controller.signal.aborted) showToast('Ищу сообщение в истории…', 'info');
    }, 750) : 0;
    void locateMessage(chatId, messageId, controller.signal, createdAt).then(({ view, ids, page }) => {
      if (controller.signal.aborted) return;
      const at = ids.indexOf(messageId);
      if (at < 0) return;
      pendingJump.current = { id: messageId, offset };
      bottomAfter.current = false;
      atBottom.current = false;
      setHistoryView(view === 'history');
      setWin(span(ids, at - WINDOW, at + WINDOW));
      if (page) attachHistory(chatId, ids, page);
    }).catch((error: unknown) => {
      if (controller.signal.aborted || offset !== undefined) return;
      const missing = error instanceof HttpError && error.status === 404;
      showToast(missing ? 'Сообщение не найдено' : 'Не удалось открыть сообщение. Проверьте связь и попробуйте ещё раз.', 'error');
    }).finally(() => window.clearTimeout(slow));
  }, [chatId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || pendingJump.current || shownIds.length <= MAX + STEP) return;
    const first = firstVisibleRow(el);
    const at = first ? thread.ids.indexOf(first.id) : -1;
    if (at < 0) return;
    const from = Math.max(0, at - Math.floor(MAX / 2));
    setWin(span(thread.ids, from, from + MAX - 1));
  }, [shownIds, thread.ids]);

  const attemptedRestore = useRef(false);
  useEffect(() => {
    if (attemptedRestore.current || !recent.ids.length) return;
    attemptedRestore.current = true;
    const saved = readPosition(chatId);
    if (!jumpRequest && saved && !recent.ids.includes(saved.id)) jumpTo(saved.id, saved.offset);
  }, [chatId, jumpRequest, jumpTo, recent.ids]);

  // Переход по запросу снаружи: поиск, закреплённое сообщение.
  useEffect(() => { if (jumpRequest) jumpTo(jumpRequest.id, undefined, jumpRequest.createdAt); }, [jumpRequest, jumpTo]);

  // ── Действия, стабильные для memo строк ─────────────────────────────────
  const ctxRef = useRef<RowCtx | null>(null);
  const usersMap = useMemo(() => new Map(Object.entries(users)), [users]);
  const pickReaction = useCallback((messageId: string, emoji: string, source: HTMLElement | null) => {
    const row = scrollRef.current?.querySelector<HTMLElement>(`.cxm-row[data-msg-id="${CSS.escape(messageId)}"]`);
    if (row) prepareReaction(row, emoji, source);
    void toggleReaction(chatId, messageId, emoji);
  }, [chatId]);
  const ctx = useMemo<RowCtx>(() => ({
    myId,
    users,
    usersMap,
    isGroup,
    notificationsChat,
    mobile,
    columnWidth: width,
    query,
    onReply: (m) => setCompose(chatId, { replyToId: String(m.id) }),
    onReact: (m, emoji) => { void toggleReaction(chatId, String(m.id), emoji); },
    onVote: (id, opt) => { void votePoll(chatId, id, opt); },
    onVoiceListened: (id) => markVoiceListened(chatId, id),
    onOpenImage: (url) => {
      // Долгое нажатие уже могло открыть меню действий — просмотр фото открывается
      // поверх всего, меню под ним оставаться не должно.
      setMenu(null);
      // Листаем все фото загруженной ленты, начиная с нажатого.
      const t = useChatStore.getState().threads[chatId];
      const items: ViewerItem[] = [];
      for (const id of (historyView ? t?.history?.ids : t?.ids) || []) {
        const m = t!.byId[id];
        for (const a of (m.attachments || []) as { url?: string; type?: string; name?: string; mimeType?: string }[]) {
          const u = attachmentUrl(a?.url);
          const image = a?.type === 'image' || String(a?.mimeType || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|heic)(\?|$)/i.test(String(a?.name || u));
          if (!u || !image) continue;
          items.push({
            url: u,
            name: a?.name,
            messageId: String(m.id),
            author: readerName(users[String(m.authorId)], m.authorName),
            date: `${formatDay(m.createdAt)}, ${formatTime(m.createdAt)}`,
          });
        }
      }
      const start = items.findIndex((it) => it.url === url);
      // Общая картинка из «Файлов» не лежит во вложениях ленты. Показываем именно её,
      // иначе просмотр перескакивал на первое фото чата и копировал его вместо выбранного.
      setViewer(start >= 0 ? { items, start } : { items: [{ url }], start: 0 });
    },
    onJump: jumpTo,
    onAvatar,
    selected: selectedSet,
  }), [chatId, myId, users, usersMap, isGroup, notificationsChat, mobile, width, query, jumpTo, onAvatar, selectedSet, historyView, setMenu]);
  ctxRef.current = ctx;

  // ── Жесты (делегирование на контейнер) ──────────────────────────────────
  const gesture = useRef({
    x: 0, y: 0, row: null as HTMLElement | null, msgId: '', mode: 'idle' as 'idle' | 'deciding' | 'time' | 'reply' | 'none',
    timer: 0, fired: false, dir: 1, ox: 0,
  });

  const msgFrom = (el: EventTarget | null): Msg | null => {
    const row = (el as HTMLElement | null)?.closest?.<HTMLElement>('[data-msg-id]');
    const id = row?.dataset.msgId;
    return id ? useChatStore.getState().threads[chatId]?.byId[id] ?? null : null;
  };

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const g = gesture.current;
    const target = e.target as HTMLElement;
    g.x = t.clientX; g.y = t.clientY; g.fired = false;
    g.row = target.closest<HTMLElement>('[data-msg-id]');
    g.msgId = g.row?.dataset.msgId || '';
    window.clearTimeout(g.timer);
    // У левого края палец ведёт жест «назад» (useEdgeBack), а не ответ.
    if (isEdgeSwipeStart(t.clientX)) { g.mode = 'none'; return; }
    g.mode = 'deciding';
    if (g.row && target.closest('.cxm-bubble') && !target.closest(INTERACTIVE)) {
      g.timer = window.setTimeout(() => {
        const msg = msgFrom(g.row);
        if (!msg) return;
        g.fired = true;
        g.mode = 'none';
        navigator.vibrate?.(8);
        const img = target.closest<HTMLImageElement>('img.cxm-photo');
        const bubble = target.closest<HTMLElement>('.cxm-bubble');
        const shot = g.row && bubble ? focusShot(g.row, bubble) : null;
        setMenu({ msg, shot, at: { x: t.clientX, y: t.clientY }, image: img?.src ?? null });
      }, LONG_PRESS_MS);
    }
  };

  const onTouchMove = (e: TouchEvent) => {
    const g = gesture.current;
    const t = e.touches[0];
    const dx = t.clientX - g.x;
    const dy = t.clientY - g.y;
    if (Math.hypot(dx, dy) > 10) window.clearTimeout(g.timer);
    if (g.mode === 'deciding') {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      const horizontal = Math.abs(dx) > Math.abs(dy) * 1.3;
      // Ответ — свайпом в любую сторону: влево, как в Telegram, или вправо,
      // как в WhatsApp. Раньше работал только вправо, и привычный жест «не работал».
      g.mode = horizontal && g.row && !notificationsChat ? 'reply' : 'none';
      g.dir = dx > 0 ? 1 : -1;
      // Отсчёт — от точки, где жест распознан: иначе пузырь сразу прыгал на «мёртвую зону» в 10px.
      g.ox = t.clientX;
      if (g.mode === 'reply' && g.row) { g.row.dataset.dir = g.dir > 0 ? 'right' : 'left'; g.row.dataset.replying = 'true'; }
    }
    // Решили, что это ответ, — ленту больше не прокручиваем: иначе iOS
    // забирает жест себе, и пузырь дёргается по вертикали.
    if (g.mode === 'reply' && e.cancelable) e.preventDefault();
    if (g.mode === 'time') {
      listRef.current?.style.setProperty('--swipe', `${Math.max(-SWIPE_TIME_MAX, Math.min(0, dx))}px`);
    } else if (g.mode === 'reply' && g.row) {
      const pulled = Math.max(0, (t.clientX - g.ox) * g.dir);
      // За порогом — с сопротивлением, как резинка, а не упором в стену.
      const d = pulled <= SWIPE_REPLY_AT ? pulled : Math.min(SWIPE_REPLY_MAX, SWIPE_REPLY_AT + (pulled - SWIPE_REPLY_AT) * 0.35);
      g.row.style.setProperty('--reply', `${d * g.dir}px`);
      if (d >= SWIPE_REPLY_AT && g.row.dataset.replying !== 'armed') navigator.vibrate?.(6);
      g.row.dataset.replying = d >= SWIPE_REPLY_AT ? 'armed' : 'true';
    }
  };

  const onTouchEnd = (e: TouchEvent) => {
    const g = gesture.current;
    window.clearTimeout(g.timer);
    if (g.fired) { e.preventDefault(); g.fired = false; }
    if (g.mode === 'time') listRef.current?.style.setProperty('--swipe', '0px');
    if (g.mode === 'reply' && g.row) {
      const armed = g.row.dataset.replying === 'armed';
      g.row.style.setProperty('--reply', '0px');
      delete g.row.dataset.replying;
      delete g.row.dataset.dir;
      const msg = msgFrom(g.row);
      if (armed && msg) {
        setCompose(chatId, { replyToId: String(msg.id) });
        // Как в Telegram: после свайпа сразу печатаем ответ.
        document.querySelector<HTMLTextAreaElement>('.cxn-composer textarea')?.focus();
      }
    }
    listRef.current?.removeAttribute('data-gesture');
    g.mode = 'idle';
  };

  // Слушатели нативные: у React touchmove пассивный, а жесту ответа нужно
  // отменять прокрутку. Обработчики берём свежие из ref.
  const touch = useRef({ onTouchStart, onTouchMove, onTouchEnd });
  useEffect(() => { touch.current = { onTouchStart, onTouchMove, onTouchEnd }; });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const start = (e: TouchEvent) => touch.current.onTouchStart(e);
    const move = (e: TouchEvent) => touch.current.onTouchMove(e);
    const end = (e: TouchEvent) => touch.current.onTouchEnd(e);
    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    return () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
    };
  }, []);

  const onContextMenu = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    // ПКМ по ссылке (в тексте сообщения или на карточке превью) — меню ссылки, а не сообщения:
    // можно скопировать адрес или открыть его, не заходя в браузерное меню.
    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (link && scrollRef.current?.contains(link)) {
      const url = linkUrlOf(link);
      if (url) {
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
        setLinkMenu({ url, at: { x: e.clientX, y: e.clientY } });
        return;
      }
    }
    if (!target.closest('.cxm-bubble') || target.closest('a')) return;
    const msg = msgFrom(target);
    if (!msg || msg._status || selection) return;
    e.preventDefault();
    if (gesture.current.fired && menu?.shot) return;
    const touch = (e.nativeEvent as PointerEvent).pointerType === 'touch';
    const row = target.closest<HTMLElement>('.cxm-row');
    const bubble = target.closest<HTMLElement>('.cxm-bubble');
    if (touch) window.clearTimeout(gesture.current.timer);
    setMenu({ msg, at: { x: e.clientX, y: e.clientY }, image: target.closest<HTMLImageElement>('img.cxm-photo')?.src ?? null,
      shot: touch && row && bubble ? focusShot(row, bubble) : null });
  };

  // Esc — выйти из режима выделения.
  useEffect(() => {
    if (!selection) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelection(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection]);

  // Выделение сообщений: режим включается из меню «Выбрать», дальше клики отмечают нужные.
  const onClick = (e: React.MouseEvent) => {
    if (!selection) return;
    const target = e.target as HTMLElement;
    if (target.closest('a, audio, video, input')) return;
    const msg = msgFrom(target);
    if (!msg || msg._status) return;
    e.preventDefault();
    toggleSelected(chatId, String(msg.id));
  };


  // ── Строки ────────────────────────────────────────────────────────────────
  const reads = useMemo(() => readMap(chat, thread, myId), [chat, thread, myId]);

  const rows = useMemo(() => {
    const msgs = shownIds.map((id) => thread.byId[id]).filter(Boolean);
    const isOwn = (m: Msg) => String(m.authorId) === myId && !notificationsChat && !m.isSystemMessage && !m.isDeleted;
    let lastOwn: Msg | undefined;
    let lastReadOwn: Msg | undefined;
    const readUntil = Math.max(-Infinity, ...Object.values(reads).map((read) => read.ts));
    // Отметки «доставлено / прочитано» — по всей загруженной ленте, а рисуются, только если попали в окно.
    for (let i = thread.ids.length - 1; i >= 0; i--) {
      const m = thread.byId[thread.ids[i]];
      if (!m) continue;
      if (!isOwn(m)) continue;
      if (!lastOwn) lastOwn = m;
      if (readUntil === -Infinity) break;
      if (!m._status && readUntil >= new Date(m.createdAt).getTime()) { lastReadOwn = m; break; }
    }
    // Сообщения одного дня — в своей группе: плашка даты прилипает к верху
    // только в пределах своего дня и вытесняется следующей, а не ложится
    // поверх неё.
    const days: ReactNode[] = [];
    let out: ReactNode[] = [];
    let senderRows: ReactNode[] = [];
    let dayStart = '';
    const closeDay = () => {
      if (out.length) days.push(<section key={`g${dayStart}`} className="cxm-daygroup">{out}</section>);
      out = [];
    };
    const seenKeys = seen.current;
    const before = range.a > 0 ? thread.byId[thread.ids[range.a - 1]] : undefined;
    const after = thread.byId[thread.ids[range.b + 1]];
    msgs.forEach((m, i) => {
      const prev = i ? msgs[i - 1] : before;
      const next = i < msgs.length - 1 ? msgs[i + 1] : after;
      if (i === 0 || !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt)) {
        closeDay();
        dayStart = String(dayKey(m.createdAt));
        out.push(<div key={`d${dayKey(m.createdAt)}`} className="cxm-day"><span>{formatDay(m.createdAt)}</span></div>);
      }
      // Служебную строку «закрепил сообщение» в ленте не рисуем: она мешала читать переписку.
      // Кто закрепил — видно в шапке чата и в самом закреплённом сообщении, а действие подтверждается всплывашкой.
      // Анимация появления — только у сообщений, пришедших при открытом чате,
      // и держится, пока не доиграет, даже если лента перерисуется раньше.
      const localSend = m._status === 'sending' && isOwn(m) && Date.now() - Date.parse(m.createdAt) < 2000;
      if (!seenKeys?.has(m._key) && (seenKeys || localSend)) {
        seenKeys?.add(m._key);
        // Локальная отправка может быть первой в чате или вернуть нас из истории.
        // Подтверждение меняет id, но сохраняет _key и начатую анимацию.
        if (!history && range.atEnd && (localSend || prevLast.current === prev?.id)) {
          freshUntil.current.set(m._key, Date.now() + 600);
        }
      }
      const fresh = (freshUntil.current.get(m._key) || 0) > Date.now();
      // Один аватар у всей серии, даже если первое фото выше экрана.
      // Границы берём внутри окна: его последнее сообщение тоже должно иметь аватар.
      const continues = !notificationsChat && String(m.authorId) !== myId
        && (isGroup || String(m.authorId).startsWith('integration:')) && sameSender(m, msgs[i + 1]);
      const row = (
        <MessageRow
          key={m._key}
          m={m}
          sharedAvatar={continues || senderRows.length > 0}
          searchCurrent={String(m.id) === currentMatch}
          prev={prev}
          next={next}
          reply={m.replyToId ? thread.byId[m.replyToId] : undefined}
          enter={fresh}
          ctx={ctx}
        />
      );
      if (continues) senderRows.push(row);
      else if (senderRows.length) {
        out.push(
          <div className="cxm-sender" key={msgs[i - senderRows.length]._key}>
            {senderRows}
            {row}
            <div className="cxm-sender-rail">
              <span className="cxm-avatar-col"><SenderAvatar m={m} ctx={ctx} /></span>
            </div>
          </div>,
        );
        senderRows = [];
      } else out.push(row);
      if (lastReadOwn && m === lastReadOwn) {
        out.push(<ReadStatus key={`r${m._key}`} m={m} reads={reads} users={users} onOpen={() => setReadersOf(String(m.id))} />);
      }
      // Неудавшееся сообщение показывает повтор всегда, а не только когда оно последнее:
      // после частичной отправки вслед за ним уже стоит доставленное сообщение.
      if (m._status === 'failed' || (lastOwn && m === lastOwn && m !== lastReadOwn)) {
        out.push(<SendStatus key={`s${m._key}`} m={m} />);
      }
    });
    closeDay();
    return days;
  }, [thread, shownIds, range, history, myId, notificationsChat, isGroup, reads, users, ctx, currentMatch]);

  let content: ReactNode;
  if (!thread.ids.length && (thread.phase === 'loading' || thread.phase === 'idle')) {
    content = <div className="nx-state" aria-busy="true"><Spinner size={24} /><p>Загружаю сообщения</p></div>;
  } else if (!thread.ids.length && thread.phase === 'error') {
    content = (
      <div className="nx-state" data-tone="danger" role="alert">
        <AlertCircle size={28} aria-hidden="true" />
        <h2>Не загрузил переписку</h2>
        <p>Сервер не ответил. Проверьте связь и повторите.</p>
        <button type="button" className="nx-ghost" onClick={() => void loadLatest(chatId)}><RotateCw size={14} aria-hidden="true" /> Повторить</button>
      </div>
    );
  } else if (!thread.ids.length) {
    content = <div className="nx-state"><SectionGlyph id="chats" size={56} /><h2>Сообщений пока нет</h2><p>Напишите первое — оно появится здесь.</p></div>;
  } else {
    content = (
      <>
        {!thread.hasMore && range.a === 0 && thread.phase === 'ready' && <div className="cxm-start">Начало переписки</div>}
        {rows}
        {history?.hasNewer && range.atEnd && (
          <div className="cxm-older"><button type="button" className="nx-ghost" disabled={Boolean(history.loading)}
            onClick={() => void loadHistorySide(chatId, 'after')}>
            {history.loading?.direction === 'after' ? 'Загружаю сообщения…' : 'Загрузить следующие сообщения'}
          </button></div>
        )}
      </>
    );
  }

  const pinnedReactions = usePinnedReactions();
  const menuMsg = menu?.msg;
  const menuMine = menuMsg && String(menuMsg.authorId) === myId && !notificationsChat;
  const menuPoll = menuMsg?.metadata?.poll as { question?: string; options?: { text: string; voters?: string[] }[]; multipleChoice?: boolean; isAnonymous?: boolean; allowRevote?: boolean } | undefined;
  const pollHasVotes = Boolean(menuPoll?.options?.some((o) => (o.voters || []).length));
  const myReactions = new Set(Object.entries(menuMsg?.metadata?.reactions || {}).filter(([, ids]) => (ids as string[]).map(String).includes(myId)).map(([e]) => e));

  const reactions = menu && menuMsg && !notificationsChat ? (
    <QuickReactions
      emojis={pinnedReactions}
      mine={myReactions}
      expanded={menu.palette}
      origin={menuMine ? 'right bottom' : 'left bottom'}
      onPick={(emoji, source) => { pickReaction(String(menuMsg.id), emoji, source); setMenu(null); }}
      onMore={() => setMenu({ ...menu, palette: !menu.palette })}
    />
  ) : null;
  const actions = menu && menuMsg ? (
    <>
      {!notificationsChat && (
        <MenuItem icon={<ReplyIcon size={16} />} onSelect={() => { setCompose(chatId, { replyToId: String(menuMsg.id) }); setMenu(null); }}>Ответить</MenuItem>
      )}
      {!menuPoll && (
        <MenuItem icon={<SelectIcon size={16} />} onSelect={() => { setSelection({ chatId, ids: [String(menuMsg.id)] }); setMenu(null); }}>Выбрать</MenuItem>
      )}
      {!menuPoll && (
        <MenuItem icon={<ForwardIcon size={16} />} onSelect={() => { setForwarding([menuMsg]); setMenu(null); }}>Переслать</MenuItem>
      )}
      {!menuPoll && agentOn && (
        <MenuItem icon={<CoreContour size={16} />} onSelect={() => { forwardToAgentFrom([menuMsg], (m) => readerName(users[String(m.authorId)])); setMenu(null); }}>Переслать агенту</MenuItem>
      )}
      {!menuPoll && menuMsg.content && (
        <MenuItem icon={<CopyIcon size={16} />} onSelect={() => { void copySelectionOr(menuMsg); setMenu(null); }}>Копировать</MenuItem>
      )}
      {!menuPoll && menuMsg.content && (
        <MenuItem icon={<ReminderIcon size={16} />} onSelect={() => { openReminderFromText(plainFromMarkdown(String(menuMsg.content || ''))); setMenu(null); }}>Напоминание…</MenuItem>
      )}
      {menu.image && (
        <MenuItem icon={<CopyIcon size={16} />} onSelect={() => { void copyImage(menu.image!); setMenu(null); }}>Копировать картинку</MenuItem>
      )}
      {menuMine && ((menuMsg.content && !menuPoll) || (menuPoll && !pollHasVotes)) && (
        <MenuItem
          icon={<EditIcon size={16} />}
          onSelect={() => {
            if (menuPoll) setPollEdit(menuMsg);
            else setCompose(chatId, { editingId: String(menuMsg.id) });
            setMenu(null);
          }}
        >
          Изменить
        </MenuItem>
      )}
      {!notificationsChat && (
        <MenuItem
          icon={menuMsg.metadata?.isPinned ? <PinOffIcon size={16} /> : <PinIcon size={16} />}
          onSelect={() => { void togglePin(chatId, String(menuMsg.id)); setMenu(null); }}
        >
          {menuMsg.metadata?.isPinned ? 'Открепить' : 'Закрепить'}
        </MenuItem>
      )}
      {(menuMine || notificationsChat) && (
        <>
          <div className="nx-menu-sep" />
          <MenuItem
            icon={<DeleteIcon size={16} />}
            tone="danger"
            onSelect={() => {
              setMenu(null);
              void askConfirm({ title: 'Удалить сообщение?', text: 'Оно пропадёт у всех участников чата.', confirm: 'Удалить', tone: 'danger' })
                .then((ok) => { if (ok) void deleteMessage(chatId, String(menuMsg.id)); });
            }}
          >
            Удалить
          </MenuItem>
        </>
      )}
    </>
  ) : null;

  const panel = menu && (
    <div key={menu.palette ? 'palette' : 'actions'} className="nx-menu cxm-actions"
      data-palette={menu.palette || undefined} role={menu.palette ? 'dialog' : 'menu'}
      aria-label={menu.palette ? 'Выбор реакции' : 'Действия с сообщением'}>
      {menu.palette
        ? <ReactionPicker autoFocus={!shot} onReact={(emoji, source) => { pickReaction(String(menu.msg.id), emoji, source ?? null); setMenu(null); }} />
        : actions}
    </div>
  );

  return (
    <div className="cxn-scroll-wrap">
      <div
        ref={scrollRef}
        className="cxn-scroll cxm-scroll"
        onScroll={onScroll}
        onContextMenu={onContextMenu}
        onClick={onClick}
        role="log"
        aria-live="polite"
        aria-label="Сообщения"
      >
        <div ref={listRef} className="cxn-timeline cxm-list" data-group={isGroup ? 'true' : undefined} data-selecting={selection ? 'true' : undefined}>
          <StableRows first={shownIds[0]} last={shownIds.at(-1)} start={!thread.hasMore && range.a === 0}
            scroller={() => scrollRef.current} capture={() => opened.current && !atBottom.current && !pendingJump.current && !bottomAfter.current}
            restore={placeRow}>{content}</StableRows>
        </div>
      </div>
      {thread.olderLoading && <div className="cxm-history-loading" aria-busy="true"><Spinner size={16} label="Загружаю историю" /></div>}
      {jump && (
        <button
          type="button"
          className="nx-icon-btn cxn-jump"
          onClick={() => {
            toLatest();
          }}
          aria-label={missed ? `К новым сообщениям: ${missed}` : 'К последним сообщениям'}
        >
          <ArrowDown size={18} aria-hidden="true" />
          {missed > 0 && <span className="nx-count">{missed}</span>}
        </button>
      )}

      {menu && (shot ? (
        <BubbleFocus shot={shot} closing={Boolean(closing)} onClose={() => setMenu(null)} reactions={reactions}>
          {panel}
        </BubbleFocus>
      ) : (
        <Menu anchor={menu.at} label="Меню сообщения" onClose={() => setMenu(null)}
          panelClass={menu.palette ? 'cxm-panels cxm-panels-wide' : 'cxm-panels'} closing={closing}>
          {reactions}
          {panel}
        </Menu>
      ))}
      {linkMenu && (
        <Menu anchor={linkMenu.at} label="Меню ссылки" onClose={() => setLinkMenu(null)}>
          <div
            title={linkMenu.url}
            style={{
              maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              padding: '6px 12px 8px', marginBottom: 4, borderBottom: '1px solid var(--border-color)',
              color: 'var(--text-muted)', fontSize: 'var(--text-2xs)', lineHeight: 1.3,
            }}
          >
            {linkMenu.url}
          </div>
          {/^https?:\/\//i.test(linkMenu.url) && (
            <MenuItem
              icon={<ExternalLink size={16} />}
              onSelect={() => {
                window.open(linkMenu.url, '_blank', 'noopener,noreferrer');
                setLinkMenu(null);
              }}
            >
              Открыть ссылку
            </MenuItem>
          )}
          <MenuItem
            icon={<CopyIcon size={16} />}
            onSelect={() => {
              void copyLink(linkMenu.url);
              setLinkMenu(null);
            }}
          >
            Копировать ссылку
          </MenuItem>
        </Menu>
      )}
      {viewer && (
        <ImageViewer
          items={viewer.items}
          start={viewer.start}
          onClose={() => setViewer(null)}
          onJump={jumpTo}
          onCopy={(u) => copyImage(u, true)}
        />
      )}

      {forwarding && <ForwardSheet messages={forwarding} onClose={() => setForwarding(null)} />}

      {pollEdit && (() => {
        const p = pollEdit.metadata?.poll as { question?: string; options?: { text: string }[]; multipleChoice?: boolean; isAnonymous?: boolean; allowRevote?: boolean };
        return (
          <PollCreatorModal
            isOpen
            onClose={() => setPollEdit(null)}
            editingPoll={{
              messageId: String(pollEdit.id),
              question: p?.question || '',
              options: (p?.options || []).map((o) => o.text),
              multipleChoice: Boolean(p?.multipleChoice),
              isAnonymous: Boolean(p?.isAnonymous),
              allowRevote: Boolean(p?.allowRevote),
            }}
            onCreate={(q, opts, multi, anon, revote) => {
              void editPoll(chatId, String(pollEdit.id), q, opts, multi, anon, revote);
              setPollEdit(null);
            }}
          />
        );
      })()}

      {readersOf && (
        <ReadersSheet
          m={thread.byId[readersOf]}
          reads={reads}
          users={users}
          onClose={() => setReadersOf(null)}
        />
      )}
    </div>
  );
}

// ── Статусы под последним своим сообщением (как в iMessage) ────────────────

function ReadStatus({ m, reads, users, onOpen }: { m: Msg; reads: Record<string, ReadInfo>; users: Record<string, User>; onOpen: () => void }) {
  const t = new Date(m.createdAt).getTime();
  const readers = Object.entries(reads).filter(([, r]) => r.ts >= t);
  const voice = (m.attachments || []).some((a: { type?: string }) => a?.type === 'voice') && m.metadata?.voiceListened;
  const verb = voice ? 'Прослушано' : 'Прочитано';
  const single = readers.length === 1 ? readers[0][1].label : null;
  return (
    <button type="button" className="cxm-status" onClick={onOpen}>
      <span className="cxm-status-people">
        {readers.slice(0, 3).map(([uid]) => (
          <Avatar key={uid} name={readerName(users[uid])} seed={uid} src={users[uid]?.avatar} person size={16} />
        ))}
      </span>
      <span key={single || 'many'}>{single ? `${verb} в ${single}` : verb}</span>
    </button>
  );
}

function SendStatus({ m }: { m: Msg }) {
  if (m._status === 'failed') {
    return (
      <div className="cxm-status" data-tone="danger" role="alert">
        <button type="button" className="cxm-status-link" onClick={() => retrySend(m.chatId, m.id)}>Не доставлено · отправить ещё раз</button>
        <button type="button" className="cxm-status-link" onClick={() => discardSend(m.chatId, m.id)}>Удалить</button>
      </div>
    );
  }
  const label = m._status === 'sending' ? 'Отправляется…' : m._pushDelivered ? 'Отправлено уведомление' : 'Отправлено';
  return (
    <div className="cxm-status" data-tone={m._status === 'sending' ? 'pending' : undefined}>
      <span key={label}>{label}</span>
    </div>
  );
}

function ReadersSheet({ m, reads, users, onClose }: {
  m?: Msg; reads: Record<string, ReadInfo>; users: Record<string, User>; onClose: () => void;
}) {
  if (!m) return null;
  const t = new Date(m.createdAt).getTime();
  const readers = Object.entries(reads).filter(([, r]) => r.ts >= t);
  return (
    <Sheet title="Прочитали" onClose={onClose}>
      {readers.length === 0 && <p className="nx-hint">Пока никто не прочитал.</p>}
      {readers.map(([uid, r]) => (
        <div key={uid} className="nx-pick" role="listitem">
          <Avatar name={readerName(users[uid])} seed={uid} src={users[uid]?.avatar} person size={36} />
          <span className="nx-pick-text">
            <span>{readerName(users[uid], 'Участник')}</span>
            {r.label && <span>в {r.label}</span>}
          </span>
        </div>
      ))}
    </Sheet>
  );
}

